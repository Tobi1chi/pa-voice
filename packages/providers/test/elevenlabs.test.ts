import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { globalAgent } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { VoiceProviderEvent } from "@pa-voice/core";
import { WebSocket } from "ws";
import { createElevenLabsAgentProvider } from "../src/elevenlabs-agent.ts";
import { createToolRegistry, loadToolSpecsFromFile } from "../src/tools.ts";

class MockWebSocket extends EventEmitter {
  static instances: MockWebSocket[] = [];
  readonly url: string;
  readonly options: unknown;
  readyState: number = WebSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];

  constructor(url: string, options?: unknown) {
    super();
    this.url = url;
    this.options = options;
    MockWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
  }

  receive(payload: Record<string, unknown>): void {
    this.emit("message", JSON.stringify(payload));
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }

  terminate(): void {
    this.close();
  }
}

test("DIY tool registry loads JSON specs, runs exec/script tools, and enforces timeouts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-voice-tools-"));
  try {
    const file = join(dir, "tools.json");
    writeFileSync(file, JSON.stringify([
      {
        name: "echo_arg",
        description: "回显参数",
        timeoutMs: 1500,
        exec: { bin: process.execPath, args: ["-e", "console.log('hi:' + process.argv[1])", "{{who}}"] },
      },
      {
        name: "json_script",
        description: "标准脚本协议",
        timeoutMs: 1500,
        script: {
          command: process.execPath,
          args: ["-e", "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log('got:' + JSON.parse(d).x))"],
        },
      },
      {
        name: "slow_tool",
        description: "超时测试",
        timeoutMs: 40,
        exec: { bin: process.execPath, args: ["-e", "setTimeout(()=>{}, 1000)"] },
      },
    ]));

    const registry = createToolRegistry(loadToolSpecsFromFile(file));
    assert.equal(registry.has("echo_arg"), true);
    assert.equal(registry.list().length, 3);
    assert.equal(await registry.execute("echo_arg", { who: "cyrene" }), "hi:cyrene");
    assert.equal(await registry.execute("json_script", { x: 42 }), "got:42");
    await assert.rejects(registry.execute("slow_tool", {}), /超时|abort/iu);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ElevenLabs provider handles handshake, audio streaming, injects, delegation, and DIY tools", async () => {
  MockWebSocket.instances = [];
  const registry = createToolRegistry([{
    name: "get_temp",
    description: "获取温度",
    async run(args) {
      return `显卡 ${args.gpu ?? "7800XT"} 温度 46 度`;
    },
  }]);

  const provider = createElevenLabsAgentProvider({
    agentId: "agent_test_123",
    apiKey: "sk_test",
    voiceId: "voice_test_abc",
    overrideConfig: true,
    tools: registry,
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=agent_test_123");
      assert.equal(new Headers(init?.headers).get("xi-api-key"), "sk_test");
      return Response.json({
        signed_url: "wss://api.elevenlabs.io/v1/convai/conversation?agent_id=agent_test_123&token=fixture",
      });
    },
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    now: () => 123456,
  });

  const events: VoiceProviderEvent[] = [];
  const sessionPromise = provider.connect({
    instructions: "你是昔涟。",
    history: [{ role: "user", text: "你好" }],
    onEvent: (event) => events.push(event),
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(MockWebSocket.instances.length, 1);
  const ws = MockWebSocket.instances[0];
  assert.match(ws.url, /agent_id=agent_test_123/);
  assert.equal(new URL(ws.url).searchParams.get("token"), "fixture");
  assert.deepEqual(Object.keys(ws.options as object), ["agent"]);
  assert.equal((ws.options as { agent: unknown }).agent, globalAgent);

  ws.open();
  assert.equal(ws.sent[0].type, "conversation_initiation_client_data");
  assert.equal(
    ((ws.sent[0].conversation_config_override as Record<string, unknown>).tts as Record<string, unknown>).voice_id,
    "voice_test_abc",
  );

  ws.receive({
    type: "conversation_initiation_metadata",
    conversation_initiation_metadata_event: { conversation_id: "conv_999" },
  });
  const session = await sessionPromise;
  assert.equal(session.resumeId, "conv_999");
  assert.deepEqual(events[0], { type: "ready", resumeId: "conv_999" });

  // Audio chunking and mute gate
  const pcm = new Uint8Array(700).fill(7);
  session.sendAudio(pcm);
  assert.equal(ws.sent.filter((m) => "user_audio_chunk" in m).length, 1);
  session.setMuted(true);
  session.sendAudio(pcm);
  assert.equal(ws.sent.filter((m) => "user_audio_chunk" in m).length, 1);

  // Ping -> Pong
  ws.receive({ type: "ping", ping_event: { event_id: 77 } });
  assert.deepEqual(ws.sent.at(-1), { type: "pong", event_id: 77 });

  // Inject silent & speak
  await session.inject({ id: "i1", mode: "silent", text: "后台更新" });
  assert.deepEqual(ws.sent.at(-1), { type: "contextual_update", text: "后台更新" });
  await session.inject({ id: "i2", mode: "speak", text: "明天有会议" });
  assert.equal(ws.sent.at(-1)?.type, "user_message");

  // Transcripts, audio, interruption
  ws.receive({ type: "user_transcript", user_transcription_event: { user_transcript: "帮我查温度" } });
  ws.receive({ type: "agent_response", agent_response_event: { agent_response: "好呀" } });
  ws.receive({ type: "audio", audio_event: { audio_base_64: Buffer.from([1, 2, 3, 4]).toString("base64") } });
  ws.receive({ type: "interruption" });
  assert.equal(events.some((e) => e.type === "user.transcript" && e.text === "帮我查温度"), true);
  assert.equal(events.some((e) => e.type === "assistant.audio"), true);
  assert.equal(events.some((e) => e.type === "assistant.output.done" && e.interrupted), true);

  // Delegation tool + DIY tool
  ws.receive({
    type: "client_tool_call",
    client_tool_call: { tool_name: "delegate_to_pa", tool_call_id: "c1", parameters: { task: "查明天日程" } },
  });
  assert.equal(events.some((e) => e.type === "delegation.requested" && e.task === "查明天日程"), true);
  assert.equal(ws.sent.at(-1)?.tool_call_id, "c1");

  ws.receive({
    type: "client_tool_call",
    client_tool_call: { tool_name: "get_temp", tool_call_id: "c2", parameters: { gpu: "RX7800XT" } },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ws.sent.at(-1), {
    type: "client_tool_result",
    tool_call_id: "c2",
    result: "显卡 RX7800XT 温度 46 度",
    is_error: false,
  });

  await session.close();
  assert.deepEqual(events.at(-1), { type: "closed", reason: "requested" });
});
