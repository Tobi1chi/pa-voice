import assert from "node:assert/strict";
import { test } from "node:test";
import { createCallManager, openVoiceStore } from "../src/index.ts";
import type { ContextUpdate, DelegationTask, Delegator, UndeliveredResult, VoiceProvider } from "../src/index.ts";
import { VirtualClock } from "./clock.ts";
import { hello, mockPeer } from "./harness.ts";

function fixture() {
  const clock = new VirtualClock();
  const store = openVoiceStore(":memory:");
  const recovered: DelegationTask[] = [];
  const handedOff: UndeliveredResult[] = [];
  const spoken: ContextUpdate[] = [];
  const provider: VoiceProvider = {
    id: "test",
    capabilities: {
      duplex: "native", delegation: "native", bargeIn: "model", speak: "paraphrase", silentContext: true,
      resume: "seed", inputRate: 16_000, outputRate: 24_000,
    },
    async connect() {
      return {
        async inject(update) { if (update.mode === "speak") spoken.push(update); },
        sendAudio() {}, sendText() {}, interrupt() {}, setMuted() {}, async close() {},
      };
    },
  };
  const delegator: Delegator = {
    id: "test",
    async start() { return { accepted: true }; },
    async amend() { return { accepted: true }; },
    async cancel() { return { status: "unknown" }; },
    async recover(tasks) { recovered.push(...tasks); },
    async undelivered(result) { handedOff.push(result); },
  };
  return { clock, store, provider, delegator, spoken, recovered, handedOff };
}

function writeCrash(f: ReturnType<typeof fixture>, started: number) {
  const { store } = f;
  const at = new Date(started).toISOString();
  const conversationId = "crashed";
  store.startConversation(conversationId, at);
  for (const id of ["ready", "running"]) {
    const task = { id, conversationId, revision: 1, request: "查航班", at, context: [] };
    const result = { taskId: id, kind: "result" as const, updateId: "flight", text: "九点出发。", at };
    store.saveTask({
      task, view: { id, revision: 1, at, request: task.request, state: id === "ready" ? "ready" : "running" },
      delegationIds: [], startedMs: started, requestTurn: 0,
      terminal: id === "ready" ? result : undefined,
      pending: id === "ready" ? [{ update: result, cuts: 0, order: 1 }] : [],
    });
  }
  return conversationId;
}

test("manager refuses a concurrent client, honours the matching token and replaces a detached call", async (t) => {
  const f = fixture();
  let selected = f.delegator;
  const manager = createCallManager({ ...f, selectDelegator: () => selected });
  t.after(async () => { await manager.close(); f.store.close(); });
  const first = mockPeer();
  manager.attach(first.peer, hello);
  const call = manager.current;
  assert.ok(call != null);
  const denied = mockPeer();
  manager.attach(denied.peer, hello);
  assert.equal(manager.current, call);
  assert.match(denied.messages.find((message) => message.type === "notice")?.text ?? "", /已经在通话中/u);

  const second = mockPeer();
  manager.attach(second.peer, { ...hello, resumeToken: call.session.resumeToken });
  assert.equal(manager.current, call);
  assert.equal(second.messages[0].type, "hello.ok");
  second.send({ type: "closed" });
  selected = { ...f.delegator, id: "changed" };
  manager.attach(mockPeer().peer, hello);
  assert.notEqual(manager.current?.session.conversationId, call.session.conversationId);
  assert.equal(manager.current?.delegator.id, "changed");
});

test("manager resumes a recent crash and a retried receipt shares its pending speech", async (t) => {
  const f = fixture();
  const id = writeCrash(f, f.clock.now() - 5000);
  const manager = createCallManager({ ...f, selectDelegator: () => f.delegator, config: { gapMs: 5 } });
  t.after(async () => { await manager.close(); f.store.close(); });
  manager.attach(mockPeer().peer, hello);
  await f.clock.flush();
  const receiving = (manager.current ?? assert.fail("Expected manager.current")).session.deliver({ key: "flight", text: "九点出发。", urgent: false }, { taskId: "ready" });
  await f.clock.advance(5);
  assert.equal(manager.current?.session.conversationId, id);
  assert.deepEqual(f.recovered.map(({ id }) => id), ["ready", "running"]);
  assert.deepEqual(f.spoken.map(({ text }) => text), ["九点出发。"]);
  assert.equal(f.handedOff.length, 0);
  assert.equal(manager.current?.session.snapshot().queued, 0);
  await manager.close();
  assert.deepEqual(await receiving, { delivered: false, reason: "shutdown" });
  assert.equal(f.handedOff.length, 0);
});

test("a minute without a client hands off once and leaves running work recoverable", async (t) => {
  const f = fixture();
  const id = writeCrash(f, f.clock.now() - 1000);
  const manager = createCallManager({ ...f, selectDelegator: () => f.delegator });
  t.after(async () => { await manager.close(); f.store.close(); });
  await f.clock.advance(59_999);
  assert.equal(f.handedOff.length, 0);
  await f.clock.advance(1);
  assert.deepEqual(f.handedOff.map(({ key, text }) => [key, text]), [["flight", "九点出发。"]]);
  assert.deepEqual(f.store.listTasks(id).map(({ state }) => state), ["undelivered", "running"]);
  manager.attach(mockPeer().peer, hello);
  await f.clock.advance(60_000);
  assert.equal(manager.current?.session.conversationId, id);
  assert.deepEqual(f.recovered.map(({ id }) => id), ["running"]);
  assert.equal(f.handedOff.length, 1);
  assert.equal(f.spoken.length, 0);
});

test("an older crash or a newer ended call is ineligible", async (t) => {
  for (const newer of [false, true]) {
    const f = fixture();
    const id = writeCrash(f, f.clock.now() - (newer ? 1000 : 24 * 60 * 60_000));
    if (newer) {
      const at = new Date(f.clock.now()).toISOString();
      f.store.startConversation("newer", at);
      f.store.endConversation("newer", at, "hangup");
    }
    const manager = createCallManager({ ...f, selectDelegator: () => f.delegator });
    t.after(async () => { await manager.close(); f.store.close(); });
    manager.attach(mockPeer().peer, hello);
    assert.notEqual(manager.current?.session.conversationId, id);
    await f.clock.advance(60_000);
    assert.equal(f.handedOff.length, 0);
  }
});
