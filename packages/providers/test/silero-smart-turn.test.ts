import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  createFakeDelegator,
  createVoiceSession,
  defaultConfig,
  isBackchannel as coreIsBackchannel,
  normalizedSpeech,
  openVoiceStore,
  type AudioPeer,
  type PeerEvent,
  type ServerMessage,
  type VoiceProviderEvent,
} from "@pa-voice/core";
import { WebSocket } from "ws";
import { resolveModelPath } from "../src/models.ts";
import { createPipelineVoiceProvider, isBackchannel as pipelineIsBackchannel } from "../src/pipeline.ts";
import { createQwenElevenLabsProvider } from "../src/qwen-elevenlabs.ts";
import {
  createSileroOnnxScorer,
  SILERO_FRAME_SAMPLES,
  SileroVad,
  type SileroFrameScorer,
  type SileroVadEvent,
} from "../src/silero-vad.ts";
import {
  createSmartTurnAnalyzer,
  extractWhisperLogMel,
  padOrTruncateTo8s,
  SMART_TURN_MAX_SAMPLES,
  type SmartTurnAnalyzer,
} from "../src/smart-turn.ts";

function pcmBytes(samples: number, amplitude = 0): Uint8Array {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) buf.writeInt16LE(amplitude, i * 2);
  return new Uint8Array(buf);
}

function scriptedScorer(probs: number[]): SileroFrameScorer {
  let idx = 0;
  return {
    async score() {
      const p = probs[idx] ?? 0;
      idx += 1;
      return p;
    },
    reset() {
      idx = 0;
    },
  };
}

async function feedFrames(vad: SileroVad, frameCount: number, assistantPlaying = false): Promise<SileroVadEvent[]> {
  const events: SileroVadEvent[] = [];
  const oneFrame = pcmBytes(SILERO_FRAME_SAMPLES, 1000);
  for (let i = 0; i < frameCount; i += 1) {
    events.push(...(await vad.push(oneFrame, assistantPlaying)));
  }
  return events;
}

// ---- Silero VAD + Smart Turn 状态机测试 ----

test("SileroVad detects speech with pre-roll, hysteresis, and rejects short clicks", async () => {
  // 4 silence frames -> 2 click frames (< startMs=96ms) -> 6 silence -> 5 speech -> 22 silence (704ms)
  const probs = [
    0.05, 0.05, 0.05, 0.05,
    0.9, 0.9, // short click (64ms < 96ms)
    0.05, 0.05, 0.05, 0.05, 0.05, 0.05,
    0.8, 0.7, 0.4, 0.4, 0.6, // 5 frames >= negThreshold(0.35), 160ms >= minSpeechMs
    ...new Array(22).fill(0.05),
  ];
  const vad = new SileroVad(scriptedScorer(probs));
  const events = await feedFrames(vad, probs.length);
  const starts = events.filter((e) => e.type === "start");
  const ends = events.filter((e): e is Extract<SileroVadEvent, { type: "end" }> => e.type === "end");
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].accepted, true);
  assert.ok(ends[0].durationMs >= 160 + 700, `expected pre-roll + speech + hangover, got ${ends[0].durationMs}`);
});

test("SileroVad + SmartTurn ends turn quickly at smartTurnSilenceMs when complete", async () => {
  let smartTurnCalls = 0;
  const smartTurn: SmartTurnAnalyzer = {
    async predict() {
      smartTurnCalls += 1;
      return { complete: true, probability: 0.92, inferenceMs: 12 };
    },
  };
  // 6 speech frames (192ms) + 8 silence frames (256ms) -> should cut right at 256ms, not wait 700ms!
  const probs = [...new Array(6).fill(0.9), ...new Array(10).fill(0.05)];
  const vad = new SileroVad(scriptedScorer(probs), {
    smartTurn,
    smartTurnSilenceMs: 256,
    hangoverMs: 700,
  });

  let endAtFrame = -1;
  let endEvent: Extract<SileroVadEvent, { type: "end" }> | undefined;
  const oneFrame = pcmBytes(SILERO_FRAME_SAMPLES, 1000);
  for (let i = 0; i < probs.length; i += 1) {
    const evs = await vad.push(oneFrame);
    for (const ev of evs) {
      if (ev.type === "end") {
        endAtFrame = i;
        endEvent = ev;
      }
    }
  }
  assert.equal(smartTurnCalls, 1);
  assert.equal(endAtFrame, 6 + 8 - 1, "should commit immediately at the 8th silence frame (256ms)");
  assert.equal(endEvent?.accepted, true);
  assert.equal(endEvent?.smartTurn?.complete, true);
  assert.equal(endEvent?.smartTurn?.probability, 0.92);
});

test("SileroVad + SmartTurn holds turn across mid-sentence pause and merges resumed speech", async () => {
  const decisions = [false, true];
  let calls = 0;
  const smartTurn: SmartTurnAnalyzer = {
    async predict() {
      const complete = decisions[calls] ?? true;
      calls += 1;
      return { complete, probability: complete ? 0.88 : 0.18, inferenceMs: 10 };
    },
  };
  // 6 speech -> 28 silence (896ms > 700ms hangover, held because SmartTurn says incomplete!)
  // -> 5 more speech -> 8 silence (256ms, SmartTurn says complete!)
  const probs = [
    ...new Array(6).fill(0.9),
    ...new Array(28).fill(0.05),
    ...new Array(5).fill(0.85),
    ...new Array(8).fill(0.05),
  ];
  const vad = new SileroVad(scriptedScorer(probs), {
    smartTurn,
    smartTurnSilenceMs: 256,
    maxIncompleteSilenceMs: 2500,
    hangoverMs: 700,
  });
  const events = await feedFrames(vad, probs.length);
  const starts = events.filter((e) => e.type === "start");
  const ends = events.filter((e): e is Extract<SileroVadEvent, { type: "end" }> => e.type === "end");
  assert.equal(calls, 2, "SmartTurn should run once per pause, not every 32ms");
  assert.equal(starts.length, 1, "should stay in one utterance");
  assert.equal(ends.length, 1, "should emit one merged utterance");
  assert.equal(ends[0].voicedMs, (6 + 5) * 32);
});

test("SileroVad + SmartTurn force-ends at maxIncompleteSilenceMs and falls back on error", async () => {
  const alwaysIncomplete: SmartTurnAnalyzer = {
    async predict() {
      return { complete: false, probability: 0.1, inferenceMs: 5 };
    },
  };
  const probs = [...new Array(6).fill(0.9), ...new Array(35).fill(0.05)];
  const vad = new SileroVad(scriptedScorer(probs), {
    smartTurn: alwaysIncomplete,
    smartTurnSilenceMs: 256,
    maxIncompleteSilenceMs: 960, // 30 frames
  });
  const events = await feedFrames(vad, probs.length);
  assert.equal(events.filter((e) => e.type === "end").length, 1);

  const failingSmartTurn: SmartTurnAnalyzer = {
    async predict() {
      throw new Error("ort error");
    },
  };
  const probs2 = [...new Array(6).fill(0.9), ...new Array(24).fill(0.05)];
  const vad2 = new SileroVad(scriptedScorer(probs2), {
    smartTurn: failingSmartTurn,
    smartTurnSilenceMs: 256,
    hangoverMs: 700,
  });
  const events2 = await feedFrames(vad2, probs2.length);
  assert.equal(events2.filter((e) => e.type === "end").length, 1, "should gracefully fall back to hangoverMs");
});

// ---- Whisper Log-Mel 特征提取验证 ----

test("extractWhisperLogMel produces [80, 800] features with exact left-padding and tail-truncation", () => {
  const short = new Float32Array(16000);
  for (let i = 0; i < short.length; i += 1) short[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 16000);
  const padded = padOrTruncateTo8s(short);
  assert.equal(padded.length, SMART_TURN_MAX_SAMPLES);
  assert.equal(padded[0], 0, "short audio must be left-padded with zeros");
  assert.ok(Math.abs(padded[SMART_TURN_MAX_SAMPLES - 1] - short[short.length - 1]) < 1e-6);

  const long = new Float32Array(SMART_TURN_MAX_SAMPLES + 5000);
  long[5000] = 0.75;
  const truncated = padOrTruncateTo8s(long);
  assert.equal(truncated[0], 0.75, "long audio must keep the most recent 8 seconds");

  const mel = extractWhisperLogMel(short);
  assert.equal(mel.length, 80 * 800);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < mel.length; i += 1) {
    assert.ok(Number.isFinite(mel[i]), "all mel features must be finite");
    if (mel[i] < min) min = mel[i];
    if (mel[i] > max) max = mel[i];
  }
  // Because log_spec is clamped to [max - 8, max] and scaled by (x + 4) / 4, span <= 2.0
  assert.ok(max - min <= 2.0001 && max - min > 0.1, `unexpected dynamic range: min=${min}, max=${max}`);
});

// ---- 统一附和词表验证 ----

test("core and pipeline share unified backchannel matching including multi-token combos", () => {
  const coreWords = new Set(defaultConfig.backchannels.map(normalizedSpeech));
  for (const phrase of ["嗯", "对对对", "嗯嗯好的", "好的好的", "对对没错"]) {
    assert.equal(coreIsBackchannel(phrase, coreWords), true, `core should accept ${phrase}`);
    assert.equal(pipelineIsBackchannel(phrase), true, `pipeline should accept ${phrase}`);
  }
  for (const phrase of ["等一下", "停", "嗯，帮我查下天气", "好的，改到周五"]) {
    assert.equal(coreIsBackchannel(phrase, coreWords), false, `core should reject ${phrase}`);
    assert.equal(pipelineIsBackchannel(phrase), false, `pipeline should reject ${phrase}`);
  }
});

// ---- Core <-> Pipeline 播放进度上下文回同步验证 ----

class MockTtsWebSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  constructor(_url: string) {
    super();
    queueMicrotask(() => this.emit("open"));
  }
  send(data: string): void {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    const inputs = Array.isArray(parsed.inputs) ? (parsed.inputs as Array<{ text?: string }>) : [];
    const text = inputs.map((i) => i.text ?? "").join("");
    if (parsed.close_socket === true) {
      queueMicrotask(() => this.emit("message", JSON.stringify({ is_final: true })));
    } else if (text) {
      // Emit 2 seconds of 24kHz PCM (96000 bytes) so playback progress ratio is cleanly testable.
      const pcm = Buffer.alloc(96000);
      queueMicrotask(() => this.emit("message", JSON.stringify({ audio: pcm.toString("base64") })));
    }
  }
  close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
  terminate(): void {
    this.close();
  }
}

function makeSse(text: string): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

async function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("Core syncs interrupted heardText back into running pipeline LLM context and echo filter", async () => {
  const llmRequests: Array<Array<{ role: string; content: string | null }>> = [];
  const fullReply = "明天上午十点有个项目评审，晚上还有一场电影。";
  let turn = 0;

  const provider = createQwenElevenLabsProvider({
    llmApiKey: "k",
    funasrUrl: "http://funasr.local:8790",
    elevenlabsApiKey: "el",
    elevenlabsVoiceId: "v",
    WebSocketImpl: MockTtsWebSocket as unknown as typeof WebSocket,
    fetchImpl: (async (input, init) => {
      if (String(input).endsWith("/v1/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          messages: Array<{ role: string; content: string | null }>;
        };
        llmRequests.push(body.messages);
        turn += 1;
        return makeSse(turn === 1 ? fullReply : "好的，下午都空着。");
      }
      return new Response(JSON.stringify({ text: "" }), { status: 200 });
    }) as typeof fetch,
  });

  const store = openVoiceStore(":memory:");
  const session = createVoiceSession({
    provider,
    delegator: createFakeDelegator(),
    store,
  });

  let emitPeer: ((e: PeerEvent) => void) | undefined;
  const serverMessages: ServerMessage[] = [];
  let outputEpoch = 0;
  let outputId = "";
  let totalMs = 0;

  const peer: AudioPeer = {
    id: "p1",
    sendAudio() {},
    flush() {},
    duck() {},
    send(msg) {
      serverMessages.push(msg);
      if (msg.type === "output.start") {
        outputEpoch = msg.epoch;
        outputId = msg.outputId;
      }
      if (msg.type === "output.end") {
        totalMs = msg.totalMs;
      }
    },
    onEvent(cb) {
      emitPeer = cb;
    },
    close() {},
  };

  session.attach(peer, { client: "test", inputRate: 16000, outputRate: 24000 });
  await session.start();

  // Turn 1: assistant speaks a 22-char reply; client only hears ~50% before user interrupts!
  (emitPeer ?? assert.fail("Expected emitPeer"))({ type: "text", id: "m1", text: "明天有什么安排" });
  await waitFor(() => totalMs > 0);
  (emitPeer ?? assert.fail("Expected emitPeer"))({ type: "playback", epoch: outputEpoch, outputId, playedMs: totalMs * 0.5, ended: false });
  (emitPeer ?? assert.fail("Expected emitPeer"))({ type: "interrupt" });

  // Turn 2: user follows up; LLM should see the truncated heard text + interruption marker!
  (emitPeer ?? assert.fail("Expected emitPeer"))({ type: "text", id: "m2", text: "那下午呢" });
  await waitFor(() => llmRequests.length === 2);

  const secondHistory = llmRequests[1];
  const syncedAssistant = secondHistory.find((m) => m.role === "assistant");
  assert.ok(syncedAssistant?.content, "interrupted assistant turn must be synced into LLM context");
  assert.match(syncedAssistant.content, /明天上午十点/);
  assert.match(syncedAssistant.content, /被打断/);
  assert.equal(syncedAssistant.content.includes("电影"), false, "unheard tail must NOT leak into LLM context");

  await session.close();
  store.close();
});

test("pipeline supports pluggable async bargeInClassifier hook", async () => {
  const classifierCalls: string[] = [];
  const events: VoiceProviderEvent[] = [];
  const asrTexts = ["嗯嗯其实我想改时间", "嗯嗯其实我想改时间"];
  let asrCount = 0;
  const provider = createPipelineVoiceProvider({
    asr: {
      id: "mock-asr",
      async transcribe() {
        asrCount += 1;
        return asrTexts.shift() ?? "";
      },
    },
    llm: {
      id: "mock-llm",
      async chatStream(_req, onDelta) {
        onDelta("收到啦。");
        return { text: "收到啦。", toolCalls: [] };
      },
    },
    tts: {
      id: "mock-tts",
      openStream({ onAudio }) {
        return {
          sendText() {
            onAudio(new Uint8Array(48000));
          },
          end() {},
          async waitDone() {},
          abort() {},
        };
      },
    },
    now: () => 5000,
    bargeInClassifier: async ({ text }) => {
      classifierCalls.push(text);
      return text.includes("改时间") ? "interrupt" : "ignore";
    },
  });

  const session = await provider.connect({ instructions: "测试", history: [], onEvent: (e) => events.push(e) });
  // Trigger assistant playback first
  session.sendText("开始");
  await waitFor(() => events.some((e) => e.type === "assistant.output.done"));

  // Feed quiet noise then loud audio while assistant is "playing" (clock frozen at 5000)
  const quiet = pcmBytes(320, 10);
  for (let i = 0; i < 15; i += 1) session.sendAudio(quiet);
  const loud = pcmBytes(320, 3000);
  for (let i = 0; i < 20; i += 1) session.sendAudio(loud);
  for (let i = 0; i < 40; i += 1) session.sendAudio(quiet);

  await waitFor(() => asrCount >= 1);
  await waitFor(() => classifierCalls.length >= 1);
  await waitFor(() => events.some((e) => e.type === "user.speech.started"));
  await session.close();
});

// ---- 真实 ONNX 模型端到端验证（模型存在时自动执行） ----

const sileroPath = resolveModelPath("silero-vad");
const smartTurnPath = resolveModelPath("smart-turn");
const sampleWavPath = new URL("../../../reports/tts-samples/e2e_terra_1.wav", import.meta.url);

function readWav16k(fileUrl: URL): Uint8Array {
  const buf = readFileSync(fileUrl);
  const sampleRate = buf.readUInt32LE(24);
  const dataOff = buf.indexOf(Buffer.from("data")) + 8;
  const srcLen = Math.floor((buf.length - dataOff) / 2);
  const src = new Int16Array(srcLen);
  for (let i = 0; i < srcLen; i += 1) src[i] = buf.readInt16LE(dataOff + i * 2);
  const dstLen = sampleRate === 16000 ? srcLen : Math.floor((srcLen * 16000) / sampleRate);
  const dst = new Int16Array(dstLen);
  if (sampleRate === 16000) {
    dst.set(src);
  } else {
    for (let i = 0; i < dstLen; i += 1) {
      const pos = (i * sampleRate) / 16000;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = src[idx] ?? 0;
      const b = src[idx + 1] ?? a;
      dst[i] = Math.round(a + (b - a) * frac);
    }
  }
  return new Uint8Array(dst.buffer, dst.byteOffset, dst.byteLength);
}

test(
  "real ONNX Silero VAD v5 + Smart Turn v3 end-to-end pipeline turn",
  { skip: !sileroPath || !smartTurnPath || !existsSync(sampleWavPath) },
  async () => {
    const speechPcm = readWav16k(sampleWavPath);
    const silencePcm = pcmBytes(16000, 0); // 1s silence

    // 1. Direct ONNX Silero + Smart Turn check
    const scorer = await createSileroOnnxScorer({ modelPath: (sileroPath ?? assert.fail("Expected sileroPath")) });
    const st = await createSmartTurnAnalyzer({ modelPath: (smartTurnPath ?? assert.fail("Expected smartTurnPath")) });
    const predFull = await st.predict(speechPcm);
    assert.equal(predFull.complete, true, `expected complete on full utterance, prob=${predFull.probability}`);
    assert.ok(predFull.probability > 0.7, `expected high completion prob, got ${predFull.probability}`);
    await scorer.close?.();
    await st.close?.();

    // 2. Full pipeline with vadMode: "silero" + smartTurn: true
    const events: VoiceProviderEvent[] = [];
    let asrReceivedBytes = 0;
    const provider = createPipelineVoiceProvider({
      vadMode: "silero",
      sileroModelPath: (sileroPath ?? assert.fail("Expected sileroPath")),
      smartTurn: true,
      smartTurnModelPath: (smartTurnPath ?? assert.fail("Expected smartTurnPath")),
      asr: {
        id: "mock-asr",
        async transcribe(pcm) {
          asrReceivedBytes = pcm.byteLength;
          return "你好呀，测试一下本地模型";
        },
      },
      llm: {
        id: "mock-llm",
        async chatStream(_req, onDelta) {
          onDelta("收到啦，Silero 和 Smart Turn 都工作正常。");
          return { text: "收到啦，Silero 和 Smart Turn 都工作正常。", toolCalls: [] };
        },
      },
      tts: {
        id: "mock-tts",
        openStream({ onAudio }) {
          return {
            sendText() {
              onAudio(new Uint8Array(9600));
            },
            end() {},
            async waitDone() {},
            abort() {},
          };
        },
      },
    });

    const session = await provider.connect({ instructions: "测试", history: [], onEvent: (e) => events.push(e) });
    const stream = Buffer.concat([Buffer.from(silencePcm.subarray(0, 6400)), Buffer.from(speechPcm), Buffer.from(silencePcm)]);
    for (let off = 0; off < stream.length; off += 640) {
      session.sendAudio(stream.subarray(off, off + 640));
    }

    await waitFor(() => events.some((e) => e.type === "assistant.output.done"), 5000);
    assert.ok(asrReceivedBytes > 16000, `expected speech audio forwarded to ASR, got ${asrReceivedBytes} bytes`);
    assert.equal(events.some((e) => e.type === "user.speech.started"), true);
    assert.equal(events.some((e) => e.type === "user.speech.stopped"), true);
    assert.equal(events.some((e) => e.type === "user.transcript" && e.text.includes("本地模型")), true);
    await session.close();
  },
);
