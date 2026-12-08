import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { VoiceProviderEvent } from "@pa-voice/core";
import { WebSocket } from "ws";
import { createHotwordTool, HotwordStore } from "../src/hotwords.ts";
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
    const text = typeof parsed.text === "string" ? parsed.text : "";
    if (text.length > 0 && text !== " ") {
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
    assert.deepEqual(fetchCalls[0].body, { hotwords: ["流萤", "星穹铁道"] });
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

test("Qwen+ElevenLabs provider handles VAD, FunASR, Qwen SSE, ElevenLabs TTS, and tool calls", async () => {
  MockTtsWebSocket.instances = [];
  MockTtsWebSocket.autoOpen = true;
  const dir = mkdtempSync(join(tmpdir(), "pa-voice-qwen-el-"));

  try {
    const store = new HotwordStore(join(dir, "hotwords.json"));
    store.set(["昔涟"]);

    const events: VoiceProviderEvent[] = [];
    const asrCalls: Array<{ url: string; bytes: number }> = [];
    const llmRequests: Array<{ messages: Array<{ role: string; content: string | null }>; tools: string[] }> = [];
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
      llmApiKey: "qwen-secret",
      llmBaseUrl: "https://llm.local/v1/chat/completions",
      llmModel: "qwen-plus",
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
            messages: Array<{ role: string; content: string | null }>;
            tools: Array<{ function: { name: string } }>;
          };
          llmRequests.push({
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
      outputRate: 16000,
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

    // 正常说话 + 450ms 静音判停
    session.sendAudio(makePcmFrame(2000, 150));
    nowMs += 200;
    session.sendAudio(makePcmFrame(50, 150));
    nowMs += 300;
    session.sendAudio(makePcmFrame(50, 150));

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
    assert.equal(llmRequests[0]?.tools.includes("update_asr_hotword"), true);
    assert.equal(llmRequests[0]?.tools.includes("get_temp"), true);
    assert.match(llmRequests[0]?.messages[0]?.content ?? "", /昔涟/);

    const ttsAudioEvents = events.filter((e) => e.type === "assistant.audio");
    assert.equal(ttsAudioEvents.length, 2);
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
    assert.match(llmRequests[2]?.messages[0]?.content ?? "", /用户刚喝了咖啡/);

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
    llmApiKey: "qwen-secret",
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
