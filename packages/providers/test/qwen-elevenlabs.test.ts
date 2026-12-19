import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { VoiceProviderEvent } from "@pa-voice/core";
import { WebSocket } from "ws";
import { createHotwordTool, HotwordStore } from "../src/hotwords.ts";
import { cleanAsrText, cleanForSpeech, createElevenLabsTtsAdapter, findSentenceEnd, VOICE_OUTPUT_RULES } from "../src/pipeline.ts";
import { createQwenElevenLabsProvider } from "../src/qwen-elevenlabs.ts";
import { createToolRegistry } from "../src/tools.ts";

class MockTtsWebSocket extends EventEmitter {
  static instances: MockTtsWebSocket[] = [];
  static autoOpen = true;
  readonly url: string;
  readonly options: unknown;
  readyState: number = WebSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  terminated = false;

  constructor(url: string, options?: unknown) {
    super();
    this.url = url;
    this.options = options;
    MockTtsWebSocket.instances.push(this);
    if (MockTtsWebSocket.autoOpen) {
      queueMicrotask(() => {
        if (this.terminated || this.readyState === WebSocket.CLOSED) return;
        this.open();
      });
    }
  }

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
  }

  send(data: string): void {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(parsed);
    const inputs = Array.isArray(parsed.inputs) ? parsed.inputs as Array<{ text?: unknown }> : [];
    const text = typeof parsed.text === "string"
      ? parsed.text
      : inputs.map((input) => typeof input.text === "string" ? input.text : "").join("");
    if (parsed.close_socket === true) {
      queueMicrotask(() => {
        if (this.terminated || this.readyState !== WebSocket.OPEN) return;
        this.emit("message", JSON.stringify({ is_final: true }));
      });
    } else if (text.length > 0 && text !== " ") {
      queueMicrotask(() => {
        if (this.terminated || this.readyState !== WebSocket.OPEN) return;
        this.emit("message", JSON.stringify({
          audio: Buffer.from(`pcm:${text.trim()}`).toString("base64"),
        }));
      });
    } else if (parsed.text === "") {
      queueMicrotask(() => {
        if (this.terminated || this.readyState !== WebSocket.OPEN) return;
        this.emit("message", JSON.stringify({ isFinal: true }));
      });
    }
  }

  close(): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }

  terminate(): void {
    this.terminated = true;
    this.close();
  }
}

function makePcmFrame(amplitude: number, durationMs: number): Uint8Array {
  const sampleCount = Math.floor((16000 * durationMs) / 1000);
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE(amplitude, i * 2);
  }
  return new Uint8Array(buf);
}

function makeSseResponse(chunks: Array<Record<string, unknown>>): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("等待异步条件超时");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("HotwordStore manages persistence, deduplication, and createHotwordTool syncs to FunASR", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-voice-hotwords-"));
  try {
    const store = new HotwordStore(join(dir, "hotwords.json"));
    assert.deepEqual(store.list(), []);

    assert.deepEqual(store.add("  昔涟 "), ["昔涟"]);
    assert.deepEqual(store.add("昔涟"), ["昔涟"]);
    assert.deepEqual(store.add("流萤"), ["昔涟", "流萤"]);
    assert.deepEqual(store.set(["立华奏", " 流萤 ", "立华奏", ""]), ["立华奏", "流萤"]);
    assert.deepEqual(store.remove("立华奏"), ["流萤"]);

    const fetchCalls: Array<{ url: string; body: unknown }> = [];
    const callbackEvents: Array<{ words: string[]; action: string; word: string }> = [];

    const tool = createHotwordTool({
      store,
      funasrUrl: "http://192.168.5.25:8790/",
      fetchImpl: (async (input, init) => {
        fetchCalls.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      onUpdated(words, action, word) {
        callbackEvents.push({ words, action, word });
      },
    });

    const registry = createToolRegistry([tool]);
    const addResult = await registry.execute("update_asr_hotword", { word: "星穹铁道", action: "add" });
    assert.match(addResult, /星穹铁道/);
    assert.deepEqual(store.list(), ["流萤", "星穹铁道"]);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, "http://192.168.5.25:8790/hotwords");
    assert.deepEqual(fetchCalls[0].body, { action: "set", words: ["流萤", "星穹铁道"] });
    assert.deepEqual(callbackEvents[0], {
      words: ["流萤", "星穹铁道"],
      action: "add",
      word: "星穹铁道",
    });

    const removeResult = await registry.execute("update_asr_hotword", { word: "流萤", action: "remove" });
    assert.match(removeResult, /流萤/);
    assert.deepEqual(store.list(), ["星穹铁道"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pipeline provider handles VAD, FunASR, gpt-6.1-terra SSE, ElevenLabs TTS, and tool calls", async () => {
  MockTtsWebSocket.instances = [];
  MockTtsWebSocket.autoOpen = true;
  const dir = mkdtempSync(join(tmpdir(), "pa-voice-qwen-el-"));

  try {
    const store = new HotwordStore(join(dir, "hotwords.json"));
    store.set(["昔涟"]);

    const events: VoiceProviderEvent[] = [];
    const asrCalls: Array<{ url: string; bytes: number }> = [];
    const llmRequests: Array<{
      url: string;
      model: string;
      reasoningEffort?: string;
      messages: Array<{ role: string; content: string | null }>;
      tools: string[];
    }> = [];
    let llmCallIndex = 0;

    const registry = createToolRegistry([
      createHotwordTool({ store, funasrUrl: "http://funasr.local:8790" }),
      {
        name: "get_temp",
        description: "获取温度",
        async run() {
          return "显卡 46 度";
        },
      },
    ]);

    let nowMs = 1000;
    const provider = createQwenElevenLabsProvider({
      llmApiKey: "openai-secret",
      funasrUrl: "http://funasr.local:8790",
      elevenlabsApiKey: "el-secret",
      elevenlabsVoiceId: "voice-1",
      hotwords: store,
      tools: registry,
      vadEnergyThreshold: 400,
      vadHangoverMs: 450,
      vadMinSpeechMs: 100,
      WebSocketImpl: MockTtsWebSocket as unknown as typeof WebSocket,
      now: () => nowMs,
      fetchImpl: (async (input, init) => {
        const url = String(input);
        if (url.endsWith("/asr")) {
          const body = init?.body as Uint8Array;
          asrCalls.push({ url, bytes: body.byteLength });
          return new Response(JSON.stringify({ text: "帮我查下温度，再让主助理查明天日程" }), { status: 200 });
        }
        if (url.endsWith("/v1/chat/completions")) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            model: string;
            reasoning_effort?: string;
            messages: Array<{ role: string; content: string | null }>;
            tools: Array<{ function: { name: string } }>;
          };
          llmRequests.push({
            url,
            model: parsed.model,
            reasoningEffort: parsed.reasoning_effort,
            messages: parsed.messages,
            tools: parsed.tools.map((t) => t.function.name),
          });
          llmCallIndex += 1;

          if (llmCallIndex === 1) {
            return makeSseResponse([
              {
                choices: [{
                  delta: {
                    tool_calls: [
                      { index: 0, id: "call_temp", function: { name: "get_temp", arguments: "{}" } },
                      {
                        index: 1,
                        id: "call_del",
                        function: { name: "delegate_to_pa", arguments: '{"task":"查明天日程"}' },
                      },
                    ],
                  },
                }],
              },
            ]);
          }

          if (llmCallIndex === 2) {
            return makeSseResponse([
              { choices: [{ delta: { content: "显卡现在 46 度。" } }] },
              { choices: [{ delta: { content: "日程我交给后台啦！" } }] },
            ]);
          }

          return makeSseResponse([
            { choices: [{ delta: { content: "好的，明天上午十点有评审。" } }] },
          ]);
        }
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    assert.equal(provider.id, "qwen-elevenlabs");
    assert.deepEqual(provider.capabilities, {
      duplex: "turn-based",
      delegation: "tool",
      bargeIn: "server-vad",
      speak: "paraphrase",
      silentContext: true,
      resume: "seed",
      inputRate: 16000,
      outputRate: 24000,
    });

    const session = await provider.connect({
      instructions: "你是温柔的语音助手。",
      history: [{ role: "user", text: "你好" }],
      onEvent(event) {
        events.push(event);
      },
    });

    assert.equal(events[0]?.type, "ready");

    // 静音时忽略音频
    session.setMuted(true);
    session.sendAudio(makePcmFrame(2000, 150));
    session.setMuted(false);
    assert.equal(events.some((e) => e.type === "user.speech.started"), false);

    // 正常说话 + 450ms 静音判停（时长按音频本身算）
    session.sendAudio(makePcmFrame(2000, 150));
    nowMs += 200;
    session.sendAudio(makePcmFrame(50, 300));
    nowMs += 300;
    session.sendAudio(makePcmFrame(50, 200));

    await waitFor(() => events.some((e) => e.type === "assistant.output.done"));

    assert.equal(asrCalls.length, 1);
    assert.equal(events.some((e) => e.type === "user.speech.started"), true);
    assert.equal(events.some((e) => e.type === "user.speech.stopped"), true);
    assert.equal(
      events.some((e) => e.type === "user.transcript" && e.text === "帮我查下温度，再让主助理查明天日程"),
      true,
    );
    assert.equal(
      events.some((e) => e.type === "delegation.requested" && e.delegationId === "call_del" && e.task === "查明天日程"),
      true,
    );
    // 默认 LLM：OpenAI gpt-6.1-terra，带工具时 reasoning_effort 必须是 none
    assert.equal(llmRequests[0]?.url, "https://api.openai.com/v1/chat/completions");
    assert.equal(llmRequests[0]?.model, "gpt-6.1-terra");
    assert.equal(llmRequests[0]?.reasoningEffort, "none");
    assert.equal(llmRequests[0]?.tools.includes("update_asr_hotword"), true);
    assert.equal(llmRequests[0]?.tools.includes("get_temp"), true);
    assert.match(llmRequests[0]?.messages[0]?.content ?? "", /昔涟/);
    assert.equal(llmRequests[0]?.messages[0]?.content?.includes(VOICE_OUTPUT_RULES), true);

    // 默认走 text-to-dialogue + eleven_v4 + 中文，和官方 Agent 一致
    const ttsSocket = MockTtsWebSocket.instances.at(-1);
    assert.ok(ttsSocket != null);
    const ttsUrl = new URL(ttsSocket.url);
    assert.equal(ttsUrl.pathname, "/v1/text-to-dialogue/stream-input");
    assert.equal(ttsUrl.searchParams.get("model_id"), "eleven_v4");
    assert.equal(ttsUrl.searchParams.get("language_code"), "zh");
    assert.equal(ttsUrl.searchParams.get("output_format"), "pcm_24000");
    assert.deepEqual(ttsSocket.sent[0], {
      voices: ["voice-1"],
      voice_settings: { stability: 0.38, similarity: 0.8 },
      xi_api_key: "el-secret",
    });
    assert.deepEqual(ttsSocket.sent[1], { inputs: [{ text: "显卡现在 46 度。", voice_id: "voice-1" }] });
    assert.deepEqual(ttsSocket.sent[2], { flush: true });
    assert.deepEqual(ttsSocket.sent.at(-1), { close_socket: true });

    const ttsAudioEvents = events.filter((e) => e.type === "assistant.audio");
    assert.equal(ttsAudioEvents.reduce((sum, e) => sum + e.pcm.byteLength, 0) >= 8, true);
    assert.equal(
      events.some((e) => e.type === "assistant.transcript" && e.text === "显卡现在 46 度。日程我交给后台啦！"),
      true,
    );

    // silent inject + speak inject
    await session.inject({ id: "ctx-1", mode: "silent", text: "用户刚喝了咖啡" });
    await session.inject({ id: "spk-1", mode: "speak", text: "明天上午10点项目评审" });
    await waitFor(() => events.filter((e) => e.type === "assistant.output.done").length === 2);

    assert.equal(
      events.some((e) => e.type === "assistant.output.started" && e.injectId === "spk-1"),
      true,
    );
    assert.deepEqual(llmRequests[2].messages.slice(0, llmRequests[1].messages.length), llmRequests[1].messages);
    assert.match(llmRequests[2]?.messages.at(-2)?.content ?? "", /用户刚喝了咖啡/);

    await session.close();
    assert.equal(events.at(-1)?.type, "closed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Qwen+ElevenLabs provider interrupt aborts active LLM/TTS stream immediately", async () => {
  MockTtsWebSocket.instances = [];
  MockTtsWebSocket.autoOpen = false;
  const events: VoiceProviderEvent[] = [];

  const provider = createQwenElevenLabsProvider({
    llmApiKey: "openai-secret",
    funasrUrl: "http://funasr.local:8790",
    elevenlabsApiKey: "el-secret",
    elevenlabsVoiceId: "voice-1",
    WebSocketImpl: MockTtsWebSocket as unknown as typeof WebSocket,
    fetchImpl: (async () => makeSseResponse([
      { choices: [{ delta: { content: "这一句会被马上打断。" } }] },
    ])) as typeof fetch,
  });

  const session = await provider.connect({
    instructions: "测试打断",
    history: [],
    onEvent(event) {
      events.push(event);
    },
  });

  session.sendText("说一段话");
  await waitFor(() => MockTtsWebSocket.instances.length === 1);

  session.interrupt();
  assert.equal(MockTtsWebSocket.instances[0]?.terminated, true);
  assert.equal(
    events.some((e) => e.type === "assistant.output.done" && e.interrupted === true),
    true,
  );

  await session.close();
});

test("findSentenceEnd keeps decimals and versions together", () => {
  assert.equal(findSentenceEnd("显卡现在 46.5 度。后面"), "显卡现在 46.5 度。".length);
  assert.equal(findSentenceEnd("版本 v2.5 很快"), -1);
  assert.equal(findSentenceEnd("现在 46."), -1, "streaming: wait for the next char");
  assert.equal(findSentenceEnd("现在 46.", true), "现在 46.".length);
  assert.equal(findSentenceEnd("OK. Next"), 3);
  assert.equal(findSentenceEnd("真的吗？！」然后"), "真的吗？！」".length);
  assert.equal(findSentenceEnd("嗯……好吧"), "嗯……".length);
});

test("cleanForSpeech strips markdown, emoji and stage directions", () => {
  assert.equal(cleanForSpeech("**明天**上午有评审～😊"), "明天上午有评审");
  assert.equal(cleanForSpeech("*轻轻笑了笑* 好呀（笑）"), "好呀");
  assert.equal(cleanForSpeech("好呀～今天辛苦啦"), "好呀，今天辛苦啦");
  assert.equal(cleanForSpeech("- 第一件\n- 第二件"), "第一件\n第二件");
  assert.equal(cleanForSpeech("看这里 https://example.com/a 就行"), "看这里 就行");
  assert.equal(cleanForSpeech("显卡 46.5 度。"), "显卡 46.5 度。");
});

test("ElevenLabs TTS adapter keeps the legacy endpoint for v2.5 models", async () => {
  MockTtsWebSocket.instances = [];
  MockTtsWebSocket.autoOpen = true;
  const audio: Uint8Array[] = [];
  const adapter = createElevenLabsTtsAdapter({
    apiKey: "k",
    voiceId: "v",
    modelId: "eleven_flash_v2_5",
    WebSocketImpl: MockTtsWebSocket as unknown as typeof WebSocket,
  });
  const stream = adapter.openStream({ signal: new AbortController().signal, onAudio: (pcm) => audio.push(pcm), onError() {} });
  stream.sendText("你好。");
  stream.end();
  await stream.waitDone();
  const socket = MockTtsWebSocket.instances[0];
  const url = new URL(socket.url);
  assert.equal(url.pathname, "/v1/text-to-speech/v/stream-input");
  assert.equal(url.searchParams.get("language_code"), "zh");
  assert.equal((socket.sent[0]?.voice_settings as { similarity_boost?: number }).similarity_boost, 0.8);
  assert.equal(audio.length > 0, true);
});

function delegateOnlyProvider(llmBodies: Array<Array<Record<string, unknown>>>, extra: { delegationAck?: string; fetchGate?: Promise<void> } = {}) {
  let call = 0;
  return createQwenElevenLabsProvider({
    llmApiKey: "openai-secret",
    funasrUrl: "http://funasr.local:8790",
    elevenlabsApiKey: "el-secret",
    elevenlabsVoiceId: "voice-1",
    delegationAck: extra.delegationAck,
    WebSocketImpl: MockTtsWebSocket as unknown as typeof WebSocket,
    fetchImpl: (async () => {
      await extra.fetchGate;
      const body = llmBodies[Math.min(call, llmBodies.length - 1)];
      call += 1;
      return makeSseResponse(body);
    }) as typeof fetch,
  });
}

const delegateCall = {
  choices: [{ delta: { tool_calls: [{ index: 0, id: "call_d", function: { name: "delegate_to_pa", arguments: '{"task":"查明天日程"}' } }] } }],
};

test("pipeline opens the TTS socket before the LLM answers", async () => {
  MockTtsWebSocket.instances = [];
  MockTtsWebSocket.autoOpen = true;
  const gate = Promise.withResolvers<void>();
  const events: VoiceProviderEvent[] = [];
  const provider = delegateOnlyProvider([[{ choices: [{ delta: { content: "你好呀。" } }] }]], { fetchGate: gate.promise });
  const session = await provider.connect({ instructions: "测试", history: [], onEvent: (e) => events.push(e) });

  session.sendText("在吗");
  await waitFor(() => MockTtsWebSocket.instances.length === 1);
  await waitFor(() => MockTtsWebSocket.instances[0].readyState === WebSocket.OPEN);
  assert.equal(events.some((e) => e.type === "assistant.output.started"), false, "no output before the LLM speaks");
  assert.deepEqual(MockTtsWebSocket.instances[0].sent.length, 1, "only the handshake so far");

  gate.resolve();
  await waitFor(() => events.some((e) => e.type === "assistant.output.done"));
  assert.equal(events.some((e) => e.type === "assistant.audio"), true);
  assert.equal(MockTtsWebSocket.instances.length, 1, "the pre-opened socket is the one used");
  await session.close();
});

test("pipeline closes the pre-opened TTS socket when a turn says nothing", async () => {
  MockTtsWebSocket.instances = [];
  MockTtsWebSocket.autoOpen = true;
  const provider = delegateOnlyProvider([[]]);
  const session = await provider.connect({ instructions: "测试", history: [], onEvent() {} });
  session.sendText("嗯");
  await waitFor(() => MockTtsWebSocket.instances[0]?.terminated === true);
  await session.close();
});

test("delegation speaks an instant ack and skips the second LLM round", async () => {
  MockTtsWebSocket.instances = [];
  MockTtsWebSocket.autoOpen = true;
  const events: VoiceProviderEvent[] = [];
  let llmCalls = 0;
  const provider = createQwenElevenLabsProvider({
    llmApiKey: "openai-secret",
    funasrUrl: "http://funasr.local:8790",
    elevenlabsApiKey: "el-secret",
    elevenlabsVoiceId: "voice-1",
    delegationAck: "好呀，人家这就去看看。",
    WebSocketImpl: MockTtsWebSocket as unknown as typeof WebSocket,
    fetchImpl: (async () => {
      llmCalls += 1;
      return makeSseResponse([delegateCall]);
    }) as typeof fetch,
  });
  const session = await provider.connect({ instructions: "测试", history: [], onEvent: (e) => events.push(e) });
  session.sendText("帮我查下明天的日程");
  await waitFor(() => events.some((e) => e.type === "assistant.output.done"));

  assert.equal(llmCalls, 1);
  assert.equal(events.some((e) => e.type === "delegation.requested" && e.task === "查明天日程"), true);
  assert.equal(events.some((e) => e.type === "assistant.transcript" && e.text === "好呀，人家这就去看看。"), true);
  assert.equal(events.some((e) => e.type === "assistant.audio"), true);
  const sent = MockTtsWebSocket.instances[0].sent;
  assert.deepEqual(sent[1], { inputs: [{ text: "好呀，人家这就去看看。", voice_id: "voice-1" }] });
  await session.close();
});

test("delegation keeps the model's own words instead of the canned ack", async () => {
  MockTtsWebSocket.instances = [];
  MockTtsWebSocket.autoOpen = true;
  const events: VoiceProviderEvent[] = [];
  const provider = delegateOnlyProvider([[{ choices: [{ delta: { content: "好，我去问问。" } }] }, delegateCall]]);
  const session = await provider.connect({ instructions: "测试", history: [], onEvent: (e) => events.push(e) });
  session.sendText("帮我查下明天的日程");
  await waitFor(() => events.some((e) => e.type === "assistant.output.done"));
  const transcripts = events.filter((e) => e.type === "assistant.transcript").map((e) => e.text);
  assert.equal(transcripts.at(-1), "好，我去问问。");
  await session.close();
});

test("cancel_task alone gets the cancel ack", async () => {
  MockTtsWebSocket.instances = [];
  MockTtsWebSocket.autoOpen = true;
  const events: VoiceProviderEvent[] = [];
  const provider = delegateOnlyProvider([[{
    choices: [{ delta: { tool_calls: [{ index: 0, id: "call_c", function: { name: "cancel_task", arguments: '{"hint":"发邮件"}' } }] } }],
  }]]);
  const session = await provider.connect({ instructions: "测试", history: [], onEvent: (e) => events.push(e) });
  session.sendText("算了不用发了");
  await waitFor(() => events.some((e) => e.type === "assistant.output.done"));
  assert.equal(events.some((e) => e.type === "delegation.cancel" && e.hint === "发邮件"), true);
  assert.equal(events.some((e) => e.type === "assistant.transcript" && e.text === "好，那这件事先不办了。"), true);
  await session.close();
});

test("cleanAsrText drops FunASR noise tags", () => {
  assert.equal(cleanAsrText("[noise]"), "");
  assert.equal(cleanAsrText("<|zh|>我感觉有点饿 [laughter]"), "我感觉有点饿");
  assert.equal(cleanAsrText("你好呀，涟宝"), "你好呀，涟宝");
});

// ---- ASR 确认打断 ----

function tone(amplitude: number, ms: number): Uint8Array {
  const n = Math.floor(16 * ms);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) buf.writeInt16LE(Math.round(amplitude * Math.sin(2 * Math.PI * 200 * i / 16000) * Math.SQRT2), i * 2);
  return new Uint8Array(buf);
}

function feedFrames(session: { sendAudio(pcm: Uint8Array): void }, pcm: Uint8Array): void {
  for (let off = 0; off < pcm.byteLength; off += 640) session.sendAudio(pcm.subarray(off, off + 640));
}

async function playingSession(asrTexts: string[]) {
  MockTtsWebSocket.instances = [];
  MockTtsWebSocket.autoOpen = true;
  const events: VoiceProviderEvent[] = [];
  const asrCalls: number[] = [];
  const llmPrompts: string[] = [];
  const provider = createQwenElevenLabsProvider({
    llmApiKey: "openai-secret",
    funasrUrl: "http://funasr.local:8790",
    elevenlabsApiKey: "el-secret",
    elevenlabsVoiceId: "voice-1",
    WebSocketImpl: MockTtsWebSocket as unknown as typeof WebSocket,
    now: () => 5000, // 时间不动：刚播完的音频一直算“还在播”
    fetchImpl: (async (input, init) => {
      if (String(input).endsWith("/asr")) {
        asrCalls.push((init?.body as Uint8Array).byteLength);
        return new Response(JSON.stringify({ text: asrTexts.shift() ?? "" }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role: string; content: string }> };
      llmPrompts.push((body.messages.at(-1) ?? assert.fail("Expected body.messages.at")).content);
      return makeSseResponse([{ choices: [{ delta: { content: "明天上午十点有个项目评审，下午都空着。" } }] }]);
    }) as typeof fetch,
  });
  const session = await provider.connect({ instructions: "测试", history: [], onEvent: (e) => events.push(e) });
  feedFrames(session, tone(20, 600)); // 先让噪声底稳定
  session.sendText("明天有什么安排");
  await waitFor(() => events.some((e) => e.type === "assistant.output.done"));
  return { session, events, asrCalls, llmPrompts };
}

const started = (events: VoiceProviderEvent[]) => events.filter((e) => e.type === "user.speech.started").length;

test("barge-in: a cough while PA talks (ASR hears nothing) does not interrupt", async () => {
  const { session, events, asrCalls } = await playingSession(["", ""]);
  feedFrames(session, tone(3000, 400));
  feedFrames(session, tone(20, 900));
  await waitFor(() => asrCalls.length >= 1);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(started(events), 0);
  assert.equal(events.some((e) => e.type === "user.transcript"), false);
  await session.close();
});

test("barge-in: a backchannel 嗯 while PA talks does not interrupt", async () => {
  const { session, events, asrCalls } = await playingSession(["嗯嗯。"]);
  feedFrames(session, tone(3000, 500));
  feedFrames(session, tone(20, 900));
  await waitFor(() => asrCalls.length >= 1);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(started(events), 0);
  await session.close();
});

test("barge-in: PA's own voice picked up by the mic (echo) does not interrupt", async () => {
  const { session, events, asrCalls } = await playingSession(["上午十点有个项目评审", "上午十点有个项目评审"]);
  feedFrames(session, tone(3000, 900));
  feedFrames(session, tone(20, 900));
  await waitFor(() => asrCalls.length >= 2);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(started(events), 0);
  await session.close();
});

test("barge-in: real words interrupt once the probe hears them, then the full sentence becomes a turn", async () => {
  const { session, events, asrCalls, llmPrompts } = await playingSession(["等一下", "等一下，我想改到周五"]);
  feedFrames(session, tone(3000, 500));
  await waitFor(() => asrCalls.length >= 1);
  await waitFor(() => started(events) === 1);
  feedFrames(session, tone(3000, 600));
  feedFrames(session, tone(20, 900));
  await waitFor(() => events.some((e) => e.type === "user.transcript" && e.text === "等一下，我想改到周五"));
  await waitFor(() => llmPrompts.includes("等一下，我想改到周五"));
  await session.close();
});

test("barge-in: a short 停 finished before the probe still interrupts", async () => {
  const { session, events, llmPrompts } = await playingSession(["停", "停"]);
  feedFrames(session, tone(3000, 300));
  feedFrames(session, tone(20, 900));
  await waitFor(() => started(events) === 1);
  await waitFor(() => events.some((e) => e.type === "user.transcript" && e.text === "停"));
  await waitFor(() => llmPrompts.includes("停"));
  await session.close();
});

test("when PA is idle, speech starts right away without waiting for ASR", async () => {
  MockTtsWebSocket.instances = [];
  MockTtsWebSocket.autoOpen = true;
  const events: VoiceProviderEvent[] = [];
  let clock = 1000;
  const provider = createQwenElevenLabsProvider({
    llmApiKey: "openai-secret",
    funasrUrl: "http://funasr.local:8790",
    elevenlabsApiKey: "el-secret",
    elevenlabsVoiceId: "voice-1",
    WebSocketImpl: MockTtsWebSocket as unknown as typeof WebSocket,
    now: () => clock,
    fetchImpl: (async () => new Response(JSON.stringify({ text: "你好" }), { status: 200 })) as typeof fetch,
  });
  const session = await provider.connect({ instructions: "测试", history: [], onEvent: (e) => events.push(e) });
  feedFrames(session, tone(20, 600));
  clock += 600;
  feedFrames(session, tone(3000, 200));
  assert.equal(started(events), 1);
  await session.close();
});
