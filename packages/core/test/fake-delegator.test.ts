import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeDelegator, type DelegationTask, type DelegationUpdate } from "../src/index.ts";
import { VirtualClock } from "./clock.ts";

function task(request: string, revision = 1): DelegationTask {
  return { id: "task", revision, conversationId: "call", request, context: [], at: "2023-11-14T22:13:20.000Z" };
}

test("fake delegator reports progress and a plausible Chinese result on the injected clock", async () => {
  const clock = new VirtualClock();
  const fake = createFakeDelegator({ clock, delayMs: 200 });
  const updates: DelegationUpdate[] = [];
  const sink = { update: (update: DelegationUpdate) => { updates.push(update); } };
  const weather = task("帮我查天气");
  assert.deepEqual(await fake.start(weather, sink), { accepted: true });
  await fake.start(weather, sink);
  await clock.advance(100);
  assert.deepEqual(updates.map(({ kind }) => kind), ["progress"]);
  await clock.advance(100);
  assert.match(updates[1].text, /天气.*二十四度/u);
  assert.equal(updates[1].kind, "result");
  assert.equal((await fake.cancel(weather.id, "太迟")).status, "too-late");
});

test("fake delegator amortizes amendments and cancel, and recovery attaches without restarting", async () => {
  const clock = new VirtualClock();
  const fake = createFakeDelegator({
    clock, delayMs: 100, script: ({ request }) => ({ kind: "question", text: request, progress: "处理中", urgent: true }),
  });
  const current: DelegationUpdate[] = [];
  const recovered: DelegationUpdate[] = [];
  const first = { update: (update: DelegationUpdate) => { current.push(update); } };
  const second = { update: (update: DelegationUpdate) => { recovered.push(update); } };
  await fake.start(task("原请求"), first);
  await clock.advance(25);
  await fake.amend(task("改成晚上？", 2), first);
  await clock.advance(51);
  assert.deepEqual(current.map(({ revision, kind }) => [revision, kind]), [[2, "progress"]]);
  await fake.recover([task("改成晚上？", 2)], second);
  await clock.advance(49);
  assert.deepEqual(recovered.map(({ kind, text, urgent }) => [kind, text, urgent]), [["question", "改成晚上？", true]]);
  await fake.amend(task("改成明天？", 3), second);
  assert.equal((await fake.cancel("task", "不去了")).status, "cancelled");
  await clock.advance(1000);
  assert.deepEqual(recovered.map(({ kind }) => kind), ["question", "cancelled"]);
});
