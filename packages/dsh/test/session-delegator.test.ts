import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { SessionSeq } from "@deepseek-ai/dsh-session";
import type { Session, SessionEvent, SessionEventMap, UserMessage } from "@deepseek-ai/dsh-session";
import type { DelegationUpdate } from "@pa-voice/core";
import { createSessionDelegator, recentSessionTurns } from "../src/session-delegator.ts";
import { archive, task } from "./fixtures.ts";

function fakeHost() {
  const ctx = new Context();
  const log: SessionEvent[] = [];
  const followups: UserMessage[] = [];
  const steers: UserMessage[] = [];
  const injects: UserMessage[] = [];
  const messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }> = [];
  const session = {
    id: "pa-main",
    get seq() { return log.length; },
    eventAt(seq: number) { return log[seq]; },
    deriveMessages() { return [...messages]; },
  } as unknown as Session;
  let status: Agent["status"] = "idle";
  const agent = {
    session,
    get status() { return status; },
    followup(message: UserMessage) { followups.push(message); },
    steer(message: UserMessage) { steers.push(message); },
    inject(message: UserMessage) { injects.push(message); },
  } as Agent;
  const provide = ctx.provide("agents", { get: () => agent } as unknown as Context["agents"]);
  function push<K extends keyof SessionEventMap>(type: K, data: SessionEventMap[K]) {
    const event = { seq: SessionSeq(log.length), time: 1, type, data } as SessionEvent;
    log.push(event);
    ctx.emit("session/event", session, event);
  }
  function claim(message: UserMessage, turn: number) {
    status = "running";
    push("turn/start", { turn });
    ctx.emit("agent/inbox/claimed", { agent, message, turn });
    push("user/message", message);
  }
  function say(turn: number, text: string) {
    const message: SessionEventMap["assistant/message"]["message"] = {
      id: `assistant-${log.length}` as UserMessage["id"], role: "assistant",
      source: { kind: "model", model: "fake", provider: "fake" }, content: [{ type: "text", text }],
    };
    push("assistant/message", { turn, step: 1, message, stream: [] });
  }
  function end(turn: number, reason: SessionEventMap["turn/end"]["reason"] = { kind: "completed" }) {
    status = "idle";
    push("turn/end", { turn, reason });
  }
  return { ctx, agent, provide, followups, steers, injects, messages, push, claim, say, end };
}

function text(message: UserMessage): string {
  return message.content.map((block) => block.type === "text" ? block.text : "").join("");
}

test("DSH collects the last assistant text of the claimed turn and amends by steering", async (t) => {
  const host = fakeHost();
  const adapter = createSessionDelegator({ ctx: host.ctx, agent: () => host.ctx.get("agents")?.get(host.agent.session.id) });
  t.after(async () => { await adapter.dispose(); await host.provide(); });
  const updates: DelegationUpdate[] = [];
  const sink = { update: (update: DelegationUpdate) => updates.push(update) };
  const one = task();
  await adapter.start(one, sink);
  await adapter.start(task("two"), sink);
  assert.equal(host.followups.length, 2);
  assert.equal(host.followups[0].source.kind, "user");
  assert.equal(text(host.followups[0]), "【通话转交·正文用一两句口语作答】帮我查周四的航班");
  host.claim(host.followups[0], 11);
  host.say(11, "原请求的初步情况");
  await adapter.amend(task("one", 2, "改成周五"), sink);
  assert.equal(host.steers.length, 1);
  assert.match(text(host.steers[0]), /^【通话转交.*】更正.*改成周五$/u);
  host.claim(host.steers[0], 11);
  host.say(11, "周五初步查到了");
  host.say(11, "周五上午有两班。");
  host.end(11);
  assert.deepEqual(updates.map(({ taskId, revision, kind, text }) => [taskId, revision, kind, text]), [
    ["one", 2, "result", "周五上午有两班。"],
  ]);
  host.claim(host.followups[1], 12);
  host.end(12, { kind: "blocked" });
  assert.equal(updates[1].kind, "failed");
  assert.match(updates[1].text, /没做完/u);
  await adapter.amend(task("one", 3, "改成周六"), sink);
  assert.equal(host.followups.length, 3);
  assert.equal(host.steers.length, 1);
});

test("DSH cancellation suppresses unstarted or running work; an aborted turn reports cancellation", async (t) => {
  const host = fakeHost();
  const adapter = createSessionDelegator({ ctx: host.ctx, agent: () => host.agent });
  t.after(() => adapter.dispose());
  const updates: DelegationUpdate[] = [];
  const sink = { update: (update: DelegationUpdate) => updates.push(update) };
  for (const id of ["queued", "active", "aborted"]) await adapter.start(task(id), sink);
  assert.deepEqual(await adapter.cancel("queued", "用户取消"), { status: "requested" });
  host.claim(host.followups[0], 1);
  host.say(1, "不应听到的结果");
  host.end(1);
  host.claim(host.followups[1], 2);
  assert.deepEqual(await adapter.cancel("active", "用户取消"), { status: "requested" });
  host.say(2, "也不应听到的结果");
  host.end(2);
  host.claim(host.followups[2], 3);
  host.end(3, { kind: "aborted", reason: { kind: "user" } });
  assert.deepEqual(updates.map(({ taskId, kind }) => [taskId, kind]), [["aborted", "cancelled"]]);
});

test("DSH recovers answers from the log without resubmitting or injecting the archive", async (t) => {
  const host = fakeHost();
  const previous = createSessionDelegator({ ctx: host.ctx, agent: () => host.agent });
  await previous.start(task(), { update() {} });
  host.claim(host.followups[0], 21);
  host.say(21, "已经查到上午九点的航班。");
  host.end(21);
  await previous.dispose();

  let agent: Agent | undefined = host.agent;
  const resumed = createSessionDelegator({ ctx: host.ctx, agent: () => agent });
  t.after(() => resumed.dispose());
  const updates: DelegationUpdate[] = [];
  const sink = { update: (update: DelegationUpdate) => updates.push(update) };
  await resumed.recover([task(), task("unknown")], sink);
  assert.equal(host.followups.length, 1);
  assert.deepEqual(updates.map(({ kind, text }) => [kind, text]), [
    ["result", "已经查到上午九点的航班。"],
    ["failed", "刚才重启了一下，那件事没做完，要我重新来吗？"],
  ]);
  await resumed.archive?.(archive);
  assert.equal(host.followups.length, 1);
  assert.equal(host.injects.length, 0);
  await resumed.undelivered?.({taskId: "one", conversationId: "call", key: "answer", text: "口头结果", reason: "timeout"});
  assert.equal(host.injects[0].source.kind, "pa-voice");
  assert.equal(text(host.injects[0]), "【通话未播结果】口头结果");
  assert.equal(host.followups.length, 1);
  host.messages.push({ role: "system", content: [{ type: "text", text: "不应带入" }] }, {
    role: "assistant", content: [{ type: "text", text: "上一件事处理好了" }, { type: "thinking", text: "不应带入" }],
  });
  assert.deepEqual(recentSessionTurns(host.agent), [{ role: "assistant", text: "上一件事处理好了" }]);
  agent = undefined;
  assert.match(((await resumed.start(task("offline"), sink)).detail ?? assert.fail("Expected value")), /主会话还没启动/u);
  await resumed.dispose();
  host.say(21, "撤下监听后的内容");
  host.end(21);
  assert.equal(updates.length, 2);
});
