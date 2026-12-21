import assert from "node:assert/strict";
import { test } from "node:test";
import type { UserDelivery } from "@pa-voice/core";
import { VirtualClock } from "../../core/test/clock.ts";
import { createAgentmsgDelegator, isVoiceHandoff } from "../src/agentmsg-delegator.ts";
import { archive, fakeAgentmsg, task } from "./fixtures.ts";

const sink = { update() {} };
const delivery = (fields: Partial<UserDelivery> = {}): UserDelivery => ({ key: "answer", text: "九点有一班", urgent: false, ...fields });

test("agentmsg starts with stable ids, retries missing receipts and accepts a duplicate", async () => {
  const clock = new VirtualClock();
  const fake = fakeAgentmsg();
  const adapter = createAgentmsgDelegator({ service: () => fake.service, clock });
  const request = task();
  request.context = [
    { role: "user", text: request.request, at: request.at },
    { role: "user", text: "从上海出发，只坐上午的班次。", at: request.at },
  ];
  fake.hooks.send = async () => {
    if (fake.messages.length === 1) throw new Error("receipt lost");
    return { accepted: false, duplicate: fake.messages.length === 3 };
  };
  const reply = adapter.start(request, sink);
  await clock.advance(499);
  assert.equal(fake.messages.length, 1);
  await clock.advance(1);
  assert.equal(fake.messages.length, 2);
  await clock.advance(2000);
  assert.deepEqual(await reply, { accepted: true });
  const [first] = fake.messages;
  assert.deepEqual(fake.messages, [first, first, first]);
  assert.equal(first.id, "pa-voice:one:1");
  assert.equal(first.channel, "voice");
  assert.equal(first.conversation, "call");
  assert.match(first.text, /^帮我查周四的航班\n主人正在语音通话.*Markdown/u);
  assert.doesNotMatch(first.text, /从上海出发/u);
  assert.equal(first.text.split(request.request).length, 2);
  assert.match(first.text, /直接给出答案，别先说要去查/u);
  adapter.dispose();
  assert.equal(clock.pending, 0);
});

test("agentmsg failures exhaust retries, and absence returns immediately", async () => {
  const clock = new VirtualClock();
  const fake = fakeAgentmsg();
  let online = true;
  const adapter = createAgentmsgDelegator({ service: () => online ? fake.service : undefined, clock, retryMs: [10, 20] });
  fake.hooks.send = async () => ({ accepted: false, duplicate: false });
  const declined = adapter.start(task(), sink);
  await clock.advance(30);
  assert.equal((await declined).accepted, false);
  assert.equal(fake.messages.length, 3);
  online = false;
  assert.equal((await adapter.start(task("offline"), sink)).accepted, false);
  assert.equal(fake.messages.length, 3);
  assert.equal(clock.pending, 0);
});

test("agentmsg registers recoveries, distinguishes superseded ids and learns topics", async () => {
  const fake = fakeAgentmsg();
  const adapter = createAgentmsgDelegator({ service: () => fake.service });
  await adapter.recover([task("one", 2), task("two", 1)], sink);
  assert.equal(fake.messages.length, 0);
  assert.equal(adapter.match(delivery()), undefined);
  assert.equal(adapter.match(delivery({ inReplyTo: "pa-voice:one:1" })), "superseded");
  assert.deepEqual(adapter.match(delivery({ inReplyTo: "pa-voice:one:2", topic: "flights" })), { taskId: "one" });
  assert.deepEqual(adapter.match(delivery({ topic: "flights" })), { taskId: "one" });
  adapter.settled("one");
  assert.equal(adapter.match(delivery({ key: "event:calendar" })), undefined);
  assert.equal(adapter.match(delivery({ key: "dead:delivery" })), undefined);
  assert.deepEqual(adapter.match(delivery({ topic: "trains" })), { taskId: "two" });
  assert.equal(adapter.match(delivery({ inReplyTo: "unknown", topic: "unknown" })), undefined);
  assert.deepEqual(await adapter.amend(task("two", 2, "改成周五"), sink), { accepted: true });
  assert.equal(fake.messages[0].replyToKey, "pa-voice:two:1");
  assert.match(fake.messages[0].text, /更正.*帮我查周四的航班.*改成周五/u);
  assert.equal(adapter.match(delivery({ inReplyTo: "pa-voice:two:1", topic: "flights" })), "superseded");
  assert.deepEqual(adapter.match(delivery({ topic: "trains" })), { taskId: "two" });
  assert.deepEqual(await adapter.cancel("two", "用户取消"), { status: "requested" });
  assert.equal(fake.messages[1].id, "pa-voice:two:cancel");
  assert.equal(fake.messages[1].replyToKey, "pa-voice:two:2");
  assert.equal(fake.messages[1].cancels, "pa-voice:two:2");
  assert.match(fake.messages[1].text, /刚才那件事不用了：改成周五\n主人正在语音通话/u);
  assert.equal(adapter.match(delivery()), undefined);
  assert.deepEqual(adapter.match(delivery({ inReplyTo: "pa-voice:two:2" })), { taskId: "two" });
});

test("agentmsg archives user calls and hands off unheard task results", async () => {
  const clock = new VirtualClock();
  const fake = fakeAgentmsg();
  const adapter = createAgentmsgDelegator({ service: () => fake.service, clock, retryMs: [5] });
  await adapter.archive?.({ ...archive, turns: [] });
  assert.equal(fake.events.length, 0);
  fake.hooks.publish = async () => {
    if (fake.events.length === 1) throw new Error("temporary");
    return { accepted: true, duplicate: false };
  };
  const saving = adapter.archive?.(archive);
  await clock.advance(5);
  await saving;
  assert.deepEqual(fake.events[0], fake.events[1]);
  const [event] = fake.events;
  assert.equal(event.id, "pa-voice:call:ended");
  assert.equal(event.kind, "voice.ended");
  assert.equal(event.asked, false);
  assert.equal(event.trust, "system");
  assert.deepEqual(event.refs, ["voice:call"]);
  assert.equal(event.summary, "语音通话已结束。");
  assert.ok(event.summary.length <= 500);
  await adapter.undelivered?.({ taskId: "one", conversationId: "call", key: "answer", text: "九点有一班", reason: "timeout" });
  assert.equal(fake.events[2].asked, true);
  assert.match(fake.events[2].summary, /九点有一班/u);
  assert.equal(isVoiceHandoff(delivery({ key: `event:${fake.events[2].id}` })), true);
});
