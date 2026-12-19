import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { TestContext } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import type { VoiceProviderEvent } from "@pa-voice/core";
import { createSeeduplexProvider } from "../src/seeduplex.ts";

interface WireMessage {
  type: string;
  [key: string]: unknown;
}

const fixtureKey = "fixture-key";

async function fixture(t: TestContext) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => {
    for (const ws of server.clients) ws.terminate();
    return new Promise<void>((resolve) => { server.close(() => resolve()); });
  });
  const connection = Promise.withResolvers<WebSocket>();
  const messages: WireMessage[] = [];
  server.once("connection", (ws, request) => {
    assert.ok(request.headers["x-api-key"] === fixtureKey);
    ws.on("message", (data, binary) => {
      assert.equal(binary, false);
      messages.push(JSON.parse(data.toString()) as WireMessage);
    });
    connection.resolve(ws);
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const provider = createSeeduplexProvider({
    apiKey: fixtureKey, url: `ws://127.0.0.1:${address.port}/duplex`, now: () => 42, connectTimeoutMs: 1000,
  });
  return { provider, connection: connection.promise, messages };
}

function send(ws: WebSocket, ...messages: WireMessage[]) {
  for (const message of messages) ws.send(JSON.stringify(message));
}

async function until<T>(check: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = check();
    if (value !== undefined) return value;
    await delay(5);
  }
  throw new Error("Timed out waiting for the fixture");
}

test("seeds paired history, streams 640-byte chunks and closes after acknowledgement",
  { timeout: 3000 }, async (t) => {
    const { provider, connection, messages } = await fixture(t);
    const events: VoiceProviderEvent[] = [];
    const history = Array.from({ length: 22 }, (_, index) => [
      { role: "user" as const, text: `问题 ${index}` },
      { role: "assistant" as const, text: `回答 ${index}` },
    ]).flat();
    const pending = provider.connect({
      history: [{ role: "assistant", text: "孤立开场" }, ...history, { role: "user", text: "未回答" }],
      instructions: "你是 PA", onEvent: (event) => events.push(event),
    });
    const ws = await connection;
    const create = await until(() => messages.find(({ type }) => type === "session.create"));
    assert.deepEqual(create.extension, { asr: {}, tts: {}, dialog: {} });
    const configuration = create.session as Record<string, unknown>;
    assert.equal(configuration.id, undefined);
    assert.equal(configuration.model, "1.2.6.1");
    assert.equal(configuration.instructions, "你是 PA");
    assert.deepEqual(configuration.audio, {
      input: { format: { type: "pcm", rate: 16000 } },
      output: { format: { type: "pcm_s16le", rate: 24000 }, voice: "zh_female_vv_jupiter_bigtts" },
    });
    assert.deepEqual((configuration.tools as { name: string }[]).map(({ name }) => name), ["delegate_to_pa", "cancel_task"]);
    send(ws, { type: "session.created", session: { id: "current-id" } });
    const seeded = await until(() => messages.find(({ type }) => type === "conversation.item.create"));
    assert.equal(events.length, 0);
    const items = seeded.items as { role: string; content: { text: string }[] }[];
    assert.equal(items.length, 40);
    assert.equal(items[0].content[0].text, "问题 2");
    assert.ok(items.every((item, index) => item.role === (index % 2 ? "assistant" : "user")));
    send(ws, { type: "conversation.item.added" });
    const session = await pending;
    assert.equal(session.resumeId, "current-id");
    assert.deepEqual(events[0], { type: "ready", resumeId: "current-id" });

    const audio = Buffer.from(Array.from({ length: 1280 }, (_, i) => i % 253));
    session.sendAudio(audio.subarray(0, 300));
    session.sendAudio(audio.subarray(300));
    await until(() => messages.filter(({ type }) => type === "input_audio_buffer.append").length === 2 ? true : undefined);
    const chunks = messages.filter(({ type }) => type === "input_audio_buffer.append");
    assert.deepEqual(chunks.map(({ audio }) => Buffer.from(audio as string, "base64")), [audio.subarray(0, 640), audio.subarray(640)]);
    session.sendAudio(Buffer.alloc(320, 3));
    session.setMuted(true);
    session.setMuted(true);
    session.sendAudio(Buffer.alloc(640, 4));
    session.setMuted(false);
    session.sendAudio(Buffer.alloc(640, 5));
    await until(() => messages.filter(({ type }) => type === "input_audio_buffer.append").length === 3 ? true : undefined);
    assert.deepEqual(messages.slice(-3).map(({ type }) => type),
      ["input_audio_mute.commit", "input_audio_unmute.commit", "input_audio_buffer.append"]);
    assert.deepEqual(Buffer.from((messages.at(-1) ?? assert.fail("Expected messages.at")).audio as string, "base64"), Buffer.alloc(640, 5));

    const closing = session.close();
    assert.equal(session.close(), closing);
    await until(() => messages.find(({ type }) => type === "session.close"));
    assert.equal(ws.readyState, ws.OPEN);
    send(ws, { type: "session.closed" });
    await closing;
    assert.deepEqual(events.filter(({ type }) => type === "closed"), [{ type: "closed", reason: "requested" }]);
  });

test("maps transcripts, groups function placeholders, queues verbatim audio, and handles cancellation and loss",
  { timeout: 3500 }, async (t) => {
    const { provider, connection, messages } = await fixture(t);
    const events: VoiceProviderEvent[] = [];
    const pending = provider.connect({
      history: [{ role: "user", text: "之前的问题" }, { role: "assistant", text: "之前的回答" }],
      resumeId: "session", instructions: "原始指令", onEvent: (event) => events.push(event),
    });
    const ws = await connection;
    const create = await until(() => messages.find(({ type }) => type === "session.create"));
    assert.equal((create.session as { id: string }).id, "session");
    send(ws, { type: "session.created", session: { id: "session" } });
    const session = await pending;

    const prefix = "conversation.item.input_audio_transcription.";
    send(ws,
      { type: prefix + "started", item_id: "u1" },
      { type: prefix + "delta", item_id: "u1", delta: "查" },
      { type: prefix + "delta", item_id: "u1", delta: "天气" },
      { type: prefix + "completed", item_id: "u1", transcript: "查天气。" },
      { type: "response.function_call_arguments.done", items: [
        { id: "1", type: "function_call", call_id: "c1", name: "delegate_to_pa", arguments: '{"task":"查天气","amends":"c0"}' },
        { id: "2", type: "function_call", call_id: "c2", name: "cancel_task", arguments: '{"hint":"昨天的任务"}' },
        { id: "3", type: "function_call", call_id: "c3", name: "unknown", arguments: "{" },
      ] });
    const reply = await until(() => messages.find(({ type }) => type === "conversation.item.create"));
    const placeholders = reply.items as { call_id: string; role: string; content: { text: string }[] }[];
    assert.deepEqual(placeholders.map(({ call_id }) => call_id), ["c1", "c2", "c3"]);
    assert.ok(placeholders.every(({ role, content }) => role === "tool" &&
      content[0].text === "已经交给后面去办了。先别猜结果，可以继续聊，办好了会告诉你。"));
    assert.deepEqual(events.slice(1, 8), [
      { type: "user.speech.started", atMs: 42 },
      { type: "user.transcript", itemId: "u1", text: "查", final: false, startMs: 42 },
      { type: "user.transcript", itemId: "u1", text: "查天气", final: false, startMs: 42 },
      { type: "user.transcript", itemId: "u1", text: "查天气。", final: true, startMs: 42, endMs: 42 },
      { type: "user.speech.stopped", atMs: 42 },
      { type: "delegation.requested", delegationId: "c1", task: "查天气", amends: "c0" },
      { type: "delegation.cancel", delegationId: "c2", hint: "昨天的任务" },
    ]);

    await session.inject({ id: "silent", mode: "silent", text: "PA 已收到" });
    await session.inject({ id: "instruction", mode: "instruct", text: "说中文" });
    session.sendText("你好");
    const first = session.inject({ id: "say-1", mode: "speak", text: "【接回【天气】这个话题】下午有雨。【别读这句】" });
    assert.equal(session.inject({ id: "say-1", mode: "speak", text: "重复" }), first);
    await first;
    const second = session.inject({ id: "say-2", mode: "speak", text: "记得带伞。" });
    await until(() => messages.find(({ type }) => type === "speech_text_buffer.replacement.commit"));
    const itemCreates = messages.filter(({ type }) => type === "conversation.item.create");
    assert.deepEqual((itemCreates[1].items as { content: { text: string }[] }[]).map(({ content }) => content[0].text),
      ["【系统上下文】PA 已收到", "知道了。"]);
    assert.equal((itemCreates[2].items as { content: { text: string }[] }[])[0].content[0].text, "【指令更新】说中文");
    assert.equal((itemCreates[3].items as { content: { text: string }[] }[])[0].content[0].text, "你好");
    assert.equal(messages.some(({ type }) => type === "session.update"), false);
    assert.deepEqual(messages.filter(({ type }) => type.endsWith(".replacement.append")).map(({ text }) => text), ["下午有雨。"]);

    send(ws,
      { type: "response.output_audio.started", question_id: "q1", response_id: "", tts_type: "chat_tts_text" },
      { type: "response.output_text.delta", question_id: "q1", response_id: "r1", delta: "下午" },
      { type: "response.output_text.done", text: "下午有雨。" },
      { type: "response.output_audio.delta", response_id: "r1", delta: "AQI=" },
      { type: "response.output_audio.done", response_id: "r1" },
      { type: "response.done", response_id: "r1", usage: { input_tokens: 11, output_tokens: 4 } });
    await second;
    const firstOutput = events.find((e) => e.type === "assistant.output.started");
    assert.ok(firstOutput?.injectId === "say-1" && firstOutput.outputId);
    assert.deepEqual(events.filter((e) => "outputId" in e && e.outputId === firstOutput.outputId), [
      firstOutput,
      { type: "assistant.transcript", outputId: firstOutput.outputId, text: "下午" },
      { type: "assistant.transcript", outputId: firstOutput.outputId, text: "下午有雨。" },
      { type: "assistant.audio", outputId: firstOutput.outputId, pcm: Buffer.of(1, 2) },
      { type: "assistant.output.done", outputId: firstOutput.outputId, interrupted: false },
    ]);
    assert.deepEqual(await until(() => events.find(({ type }) => type === "usage")),
      { type: "usage", seconds: undefined, inputTokens: 11, outputTokens: 4 });

    send(ws, { type: "response.output_audio.started", response_id: "r2", tts_type: "chat_tts_text" });
    assert.deepEqual(await until(() => events.find((event) => event.type === "assistant.output.started" && event.outputId === "r2")),
      { type: "assistant.output.started", outputId: "r2", injectId: "say-2" });
    session.interrupt();
    session.interrupt();
    await until(() => messages.find(({ type }) => type === "response.cancel"));
    assert.equal(messages.filter(({ type }) => type === "response.cancel").length, 1);
    send(ws, { type: "response.canceled", response_id: "r2" },
      { type: "error", status: 503, message: "暂时不可用" }, { type: "error", error: { status: 401, message: "鉴权失败" } });
    await until(() => events.filter(({ type }) => type === "error").length === 2 ? true : undefined);
    assert.deepEqual(events.find((event) => event.type === "assistant.output.done" && event.outputId === "r2"),
      { type: "assistant.output.done", outputId: "r2", interrupted: true });
    assert.deepEqual(events.filter((event) => event.type === "error").map(({ fatal }) => fatal), [false, true]);
    ws.terminate();
    await until(() => events.find(({ type }) => type === "closed"));
    await session.close();
    assert.deepEqual(events.filter(({ type }) => type === "closed"), [{ type: "closed", reason: "lost" }]);
  });

test("missing cancel acknowledgement releases the speak queue after two seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  class Socket extends EventEmitter {
    readonly messages: WireMessage[] = [];
    readyState: number = WebSocket.OPEN;
    send(data: string) { this.messages.push(JSON.parse(data)); }
    receive(message: WireMessage) { this.emit("message", Buffer.from(JSON.stringify(message)), false); }
    terminate() {
      this.readyState = WebSocket.CLOSED;
      this.emit("close");
    }
  }

  const socket = new Socket();
  const provider = createSeeduplexProvider({
    apiKey: fixtureKey, WebSocketImpl: function MockSocket() { return socket; } as unknown as typeof WebSocket,
  });
  const events: VoiceProviderEvent[] = [];
  const connection = provider.connect({ instructions: "", history: [], onEvent: (event) => events.push(event) });
  socket.receive({ type: "session.created", session: { id: "session" } });
  const session = await connection;
  await session.inject({ id: "old", mode: "speak", text: "上一段。" });
  socket.receive({ type: "response.output_audio.started", response_id: "old-output", tts_type: "chat_tts_text" });
  session.interrupt();
  const later = session.inject({ id: "next", mode: "speak", text: "下一段。" });
  const spoken = () => socket.messages.filter(({ type }) => type.endsWith(".replacement.append")).map(({ text }) => text);
  t.mock.timers.tick(1999);
  assert.deepEqual(spoken(), ["上一段。"]);
  t.mock.timers.tick(1);
  await later;
  assert.deepEqual(spoken(), ["上一段。", "下一段。"]);
  assert.ok(events.some((event) => event.type === "assistant.output.done" && event.outputId === "old-output" && event.interrupted));
  socket.receive({ type: "response.output_audio.started", response_id: "next-output", tts_type: "chat_tts_text" });
  socket.receive({ type: "response.canceled", response_id: "old-output" });
  socket.receive({ type: "response.canceled" });
  socket.receive({ type: "response.output_audio.delta", response_id: "next-output", delta: "AQI=" });
  assert.ok(events.some((event) => event.type === "assistant.audio" && event.outputId === "next-output"));
  socket.terminate();
  await session.close();
});
