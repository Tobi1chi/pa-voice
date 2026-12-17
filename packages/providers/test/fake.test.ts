import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeDelegator, createVoiceSession, openVoiceStore, type VoiceProviderEvent } from "@pa-voice/core";
import { VirtualClock } from "../../core/test/clock.ts";
import { hello, mockPeer } from "../../core/test/harness.ts";
import { createFakeProvider } from "../src/fake.ts";

test("fake provider exposes connection failures, live sessions and resume ids", async () => {
  const clock = new VirtualClock();
  const fake = createFakeProvider({ clock, connectFailures: 2 });
  const events: VoiceProviderEvent[] = [];
  const options = { instructions: "", history: [], onEvent: (event: VoiceProviderEvent) => events.push(event) };
  await assert.rejects(fake.connect(options), /连接失败/u);
  await assert.rejects(fake.connect(options), /连接失败/u);
  await fake.connect(options);
  assert.equal(fake.sessions.length, 1);
  const original = fake.sessions[0];
  assert.deepEqual(events.at(-1), { type: "ready", resumeId: original.resumeId });
  original.drop("expired");
  assert.equal(fake.sessions.length, 0);
  assert.deepEqual(events.at(-1), { type: "closed", reason: "expired" });
  await fake.connect({ ...options, resumeId: original.resumeId });
  assert.equal(fake.sessions[0].resumeId, original.resumeId);
  await fake.sessions[0].close();
  assert.equal(fake.sessions.length, 0);
  assert.equal(clock.pending, 0);
});

test("energy VAD starts from audible PCM, waits out hangover, and explains the audio-only limit", async () => {
  const clock = new VirtualClock();
  const fake = createFakeProvider({ clock, thinkMs: 10, speakMsPerChar: 10 });
  const events: VoiceProviderEvent[] = [];
  const session = await fake.connect({ instructions: "", history: [], onEvent: (event) => events.push(event) });
  const quiet = new Uint8Array(640);
  const voice = new Uint8Array(640);
  const view = new DataView(voice.buffer);
  for (let sample = 0; sample < 320; sample++) view.setInt16(sample * 2, 2200, true);
  session.sendAudio(quiet);
  session.setMuted(true);
  session.sendAudio(voice);
  session.setMuted(false);
  assert.deepEqual(events.map(({ type }) => type), ["ready"]);
  session.sendAudio(voice);
  await clock.advance(100);
  session.sendAudio(voice);
  session.sendAudio(quiet);
  await clock.advance(199);
  assert.deepEqual(events.map(({ type }) => type), ["ready", "user.speech.started"]);
  await clock.advance(1);
  assert.equal(events.at(-1)?.type, "user.speech.stopped");
  await clock.advance(200);
  assert.match((events.findLast((event) => event.type === "assistant.transcript") ?? assert.fail("Expected events.findLast")).text, /听到你说话.*可以在下面打字/u);
  await session.close();
});

test("native and tool shapes delegate, amend and cancel, while ordinary chat stays responsive", async () => {
  for (const shape of ["native", "tool"] as const) {
    const clock = new VirtualClock();
    const fake = createFakeProvider({ shape, clock, thinkMs: 10, speakMsPerChar: 12 });
    const events: VoiceProviderEvent[] = [];
    await fake.connect({ instructions: "", history: [], onEvent: (event) => events.push(event) });
    const [session] = fake.sessions;
    assert.equal(fake.capabilities.delegation, shape);
    session.userSays("帮我查天气", { speechMs: 25 });
    assert.equal(events[1].type, "user.speech.started");
    assert.equal(events[2].type, "user.transcript");
    await clock.advance(24);
    assert.equal(events.find(({ type }) => type === "delegation.requested"), undefined);
    await clock.advance(1);
    const delegation = events.find((event) => event.type === "delegation.requested");
    assert.ok(delegation != null);
    assert.equal(delegation.task, shape === "native" ? undefined : "帮我查天气");
    await clock.advance(100);
    assert.match((events.findLast((event) => event.type === "assistant.transcript") ?? assert.fail("Expected events.findLast")).text, /我去看看/u);
    session.sendText("你好");
    await clock.advance(100);
    assert.match((events.findLast((event) => event.type === "assistant.transcript") ?? assert.fail("Expected events.findLast")).text, /你好/u);
    session.sendText("改成上海天气");
    assert.equal(events.findLast((event) => event.type === "delegation.requested")?.amends, delegation.delegationId);
    session.sendText("取消上海天气");
    assert.equal(events.findLast((event) => event.type === "delegation.cancel")?.hint, "上海天气");
    await session.close();
    assert.equal(clock.pending, 0);
  }
});

test("speak strips hints, keeps the bridge and result, tags 40 ms PCM, and is interruptible", async () => {
  const clock = new VirtualClock();
  const fake = createFakeProvider({ clock, thinkMs: 12, speakMsPerChar: 40 });
  const events: Array<{ at: number; event: VoiceProviderEvent }> = [];
  const session = await fake.connect({ instructions: "", history: [], onEvent: (event) => events.push({ at: clock.now(), event }) });
  await session.inject({ id: "silent", mode: "silent", text: "只记在上下文里。" });
  await clock.advance(50);
  assert.deepEqual(events.map(({ event }) => event.type), ["ready"]);
  const item = { id: "speak", mode: "speak" as const, text: "【先用“对了”自然接回用户刚才的请求“帮我查天气”。】今天是晴天。" };
  const time = clock.now();
  await session.inject(item);
  await session.inject(item);
  await clock.advance(11);
  assert.equal(events.length, 1);
  await clock.advance(1);
  const started = events.find(({ event }) => event.type === "assistant.output.started");
  assert.ok(started != null);
  assert.equal(started.at, time + 12);
  if (started.event.type !== "assistant.output.started") assert.fail("expected output start");
  assert.equal(started.event.injectId, "speak");
  await clock.advance(400);
  const heard = events.map(({ event }) => event).filter((event) => event.type === "assistant.transcript");
  assert.match((heard.at(-1) ?? assert.fail("Expected heard.at")).text, /^对了，刚才你让我.*帮我查天气.*今天是晴天。$/u);
  assert.ok(heard.every(({ text }, index) => index === 0 || text.startsWith(heard[index - 1].text)));
  const frames = events.filter(({ event }) => event.type === "assistant.audio");
  assert.ok(frames.length > 2);
  for (const { event } of frames) {
    if (event.type === "assistant.audio") assert.equal(event.pcm.length, 1920);
  }
  assert.ok(frames[1].at - frames[0].at < 40);
  assert.ok(frames.some(({ event }) => event.type === "assistant.audio" && event.pcm.some((byte) => byte !== 0)));
  assert.deepEqual(fake.sessions[0].injected.map(({ id }) => id), ["silent", "speak"]);

  await session.inject({ id: "interrupted", mode: "speak", text: "这句话足够长，应该在播完前被打断。" });
  await clock.advance(12);
  session.interrupt();
  session.interrupt();
  const count = events.length;
  await clock.advance(200);
  assert.equal(events.length, count);
  const done = (events.at(-1) ?? assert.fail("Expected events.at")).event;
  assert.equal(done.type === "assistant.output.done" && done.interrupted, true);
  await session.close();
});

test("fake provider, core and fake delegator work end-to-end through captions and client playback", async (t) => {
  const clock = new VirtualClock();
  const provider = createFakeProvider({ shape: "native", clock, thinkMs: 10, speakMsPerChar: 10 });
  const delegator = createFakeDelegator({ clock, delayMs: 65, script: () => "演示天气是晴天。" });
  const store = openVoiceStore(":memory:");
  const client = mockPeer();
  const originalSend = client.peer.send;
  client.peer.send = (message) => {
    originalSend(message);
    if (message.type === "output.end") {
      client.send({ type: "playback", outputId: message.outputId, epoch: message.epoch, playedMs: message.totalMs, ended: true });
    }
  };
  const session = createVoiceSession({
    clock, provider, delegator, store, config: { gapMs: 40, transcriptGraceMs: 60, reconnectBackoffMs: [10] },
  });
  t.after(async () => { await session.close(); store.close(); });
  session.attach(client.peer, hello);
  await session.start();
  client.send({ type: "text", id: "greeting", text: "你好" });
  await clock.advance(80);
  client.send({ type: "text", id: "typed", text: "帮我查一下上海天气" });
  await clock.advance(300);
  assert.equal(session.snapshot().tasks[0].state, "heard");
  assert.equal(session.snapshot().tasks[0].request, "帮我查一下上海天气");
  assert.deepEqual(store.getTurns(session.conversationId).map(({ role, heardText }) => [role, heardText]), [
    ["user", "你好"], ["assistant", "你好，我在。今天过得怎么样？"],
    ["user", "帮我查一下上海天气"], ["assistant", "好，我去看看。"], ["assistant", "演示天气是晴天。"],
  ]);
  provider.sessions[0].drop();
  await clock.advance(10);
  assert.equal(session.snapshot().connection, "live");
  assert.equal(provider.sessions.length, 1);
});

test("native fake acknowledges repeated backchannels by leaving the ongoing output alone", async () => {
  const clock = new VirtualClock();
  const fake = createFakeProvider({ clock, thinkMs: 10, speakMsPerChar: 40 });
  const events: VoiceProviderEvent[] = [];
  await fake.connect({ instructions: "", history: [], onEvent: (event) => events.push(event) });
  const [session] = fake.sessions;
  assert.equal(fake.capabilities.bargeIn, "model");
  const text = "这是一条还在播放的长消息。".repeat(3);
  await session.inject({ id: "result", mode: "speak", text: text + "【后面还有，用户想听再细说】" });
  await clock.advance(10);
  session.userSays("嗯嗯嗯。", { speechMs: 25 });
  await clock.advance(1000);
  assert.equal(events.filter(({ type }) => type === "assistant.output.started").length, 1);
  assert.equal(events.findLast((event) => event.type === "assistant.transcript")?.text, text);
  const done = events.findLast((event) => event.type === "assistant.output.done");
  assert.equal(done?.interrupted, false);
  await session.close();
});
