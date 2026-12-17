import assert from "node:assert/strict";
import { mkdtempDisposableSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { buildInstructions, defaultConfig, openVoiceStore } from "../src/index.ts";
import { harness, hello, mockPeer } from "./harness.ts";

test("default timings and the shared persona, context and delegation instructions", () => {
  assert.deepEqual(defaultConfig.reconnectBackoffMs, [500, 1000, 2000, 4000, 8000]);
  assert.deepEqual(
    [defaultConfig.gapMs, defaultConfig.lateMs, defaultConfig.transcriptGraceMs, defaultConfig.duckMs, defaultConfig.bargeInMs, defaultConfig.graceMs,
      defaultConfig.speakTimeoutMs, defaultConfig.deliverTimeoutMs, defaultConfig.contextTurns, defaultConfig.heardRatio],
    [700, 15_000, 400, 600, 1000, 30_000, 8000, 60_000, 12, 0.6],
  );
  assert.match(buildInstructions({
    persona: "我叫小白", situation: "正在赶路", capabilities: ["查日程"], recent: [{ role: "user", text: "早上好" }],
  }), /我叫小白[\s\S]+正在赶路[\s\S]+早上好[\s\S]+查日程[\s\S]+更正或取消[\s\S]+不猜、不编[\s\S]+我去看看/u);
});

test("barge-in flushes before interrupt, drops late audio and preserves played text", async (t) => {
  const h = harness(t);
  await h.start();
  h.request();
  h.output("chat", { done: false });
  const oldEpoch = h.session.snapshot().epoch;
  h.playback("chat", 30, false);
  assert.equal(h.session.snapshot().floor, "assistant");
  h.speech(true);
  assert.deepEqual(h.trace.slice(-1), ["duck:true"]);
  h.transcript("cut", "停一下", false);
  assert.deepEqual(h.trace.slice(-3), [`flush:${oldEpoch + 1}`, "interrupt", "duck:false"]);
  assert.equal(h.session.snapshot().floor, "user");
  assert.equal(h.cancelled.length, 0);
  h.emit({ type: "assistant.audio", outputId: "chat", pcm: new Uint8Array(4800) });
  h.playback("chat", 50, true, oldEpoch);
  h.playback("chat", 20, false, oldEpoch);
  h.emit({ type: "assistant.transcript", outputId: "chat", text: "甲乙丙丁戊己庚辛壬癸" });
  assert.equal(h.client.audio.length, 1);
  const [turn] = h.store.getTurns(h.session.conversationId);
  assert.equal(turn.heardText, "甲乙丙丁戊");
  assert.equal(turn.text, "甲乙丙丁戊己庚辛壬癸");
  assert.equal(turn.interrupted, true);
  assert.deepEqual(h.client.messages.filter(({ type }) => type.startsWith("output.")), [
    { type: "output.start", outputId: "chat", epoch: oldEpoch },
    { type: "output.end", outputId: "chat", epoch: oldEpoch, totalMs: 100 },
  ]);
});

test("model ducking tolerates backchannels and only cuts untranscribed speech after bargeInMs", async (t) => {
  const h = harness(t);
  await h.start();
  h.output("first");
  h.client.send({ type: "local-speech", speaking: true });
  h.transcript("yes", "  嗯嗯！ ");
  h.transcript("ok", "OK。");
  await h.clock.advance(h.config.duckMs - 1);
  assert.equal(h.trace.at(-1), "duck:true");
  await h.clock.advance(1);
  assert.equal(h.trace.at(-1), "duck:false");
  const epoch = h.session.snapshot().epoch;
  h.client.send({ type: "local-speech", speaking: true });
  h.transcript("real", "等等，换一个。", false);
  assert.equal(h.session.snapshot().epoch, epoch + 1);
  assert.deepEqual(h.trace.slice(-3), [`flush:${epoch + 1}`, "interrupt", "duck:false"]);
  h.transcript("real", "等等，换一个。");
  h.output("second");
  h.client.send({ type: "local-speech", speaking: true });
  h.speech(true);
  await h.clock.advance(h.config.bargeInMs - 1);
  assert.equal(h.session.snapshot().epoch, epoch + 1);
  assert.equal(h.trace.at(-1), "duck:true");
  await h.clock.advance(1);
  assert.equal(h.session.snapshot().epoch, epoch + 2);
});

test("server VAD ignores local speech and transcripts for playback, explicit interrupt still stops it", async (t) => {
  const h = harness(t, { capabilities: { bargeIn: "server-vad", duplex: "turn-based" } });
  await h.start();
  h.output("chat");
  h.client.send({ type: "local-speech", speaking: true });
  h.transcript("chat-back", "先等一下", false);
  assert.equal(h.session.snapshot().floor, "assistant");
  assert.deepEqual(h.trace, ["mute:false"]);
  h.client.send({ type: "interrupt" });
  assert.equal(h.session.snapshot().floor, "quiet");
  assert.deepEqual(h.trace.slice(-2), ["flush:2", "interrupt"]);
});

test("native interim holds the user floor and playback fallback uses first frame plus total and headroom", async (t) => {
  const h = harness(t);
  await h.start();
  h.request();
  h.output("chat", { ms: 120, done: false });
  h.transcript("backchannel", "嗯", false);
  assert.equal(h.session.snapshot().floor, "both");
  h.update();
  await h.clock.advance(h.config.gapMs);
  assert.equal(h.session.snapshot().floor, "assistant");
  h.emit({ type: "assistant.output.done", outputId: "chat", interrupted: false });
  await h.clock.advance(919);
  assert.equal(h.session.snapshot().floor, "assistant");
  await h.clock.advance(1);
  assert.equal(h.session.snapshot().floor, "quiet");
  assert.equal(h.store.getTurns(h.session.conversationId).find(({ role }) => role === "assistant")?.heardText, "甲乙丙丁戊己庚辛壬癸");
  await h.clock.advance(h.config.gapMs - 1);
  assert.equal(h.spoken().length, 0);
  await h.clock.advance(1);
  assert.equal(h.spoken().length, 1);
});

test("relative provider timestamps do not become stored turn dates", async (t) => {
  const h = harness(t);
  await h.start();
  h.emit({ type: "user.speech.started", atMs: 40 });
  const receivedAt = new Date(h.clock.now()).toISOString();
  h.emit({ type: "user.transcript", itemId: "relative", startMs: 40, text: "查一下", final: false });
  await h.clock.advance(100);
  h.emit({ type: "user.transcript", itemId: "relative", startMs: 40, endMs: 200, text: "查一下天气", final: true });
  h.emit({ type: "user.speech.stopped", atMs: 200 });
  assert.deepEqual(h.store.getTurns(h.session.conversationId), [
    { role: "user", text: "查一下天气", heardText: "查一下天气", interrupted: false, at: receivedAt },
  ]);
});

test("late transcripts polish captions without interrupting the answer", async (t) => {
  const explicit = harness(t);
  await explicit.start();
  explicit.speech(true);
  explicit.speech(false);
  explicit.output("answer");
  const epoch = explicit.session.snapshot().epoch;
  explicit.transcript("late-final", "查一下天气。");
  assert.equal(explicit.session.snapshot().epoch, epoch);
  assert.equal(explicit.session.snapshot().floor, "assistant");
  assert.ok(explicit.client.messages.some((m) => m.type === "caption" && m.text === "查一下天气。"));

  const inferred = harness(t);
  await inferred.start();
  inferred.transcript("question", "查一下", false);
  inferred.transcript("empty", "", false);
  inferred.output("answer");
  const answerEpoch = inferred.session.snapshot().epoch;
  inferred.transcript("question", "查一下天气。");
  inferred.transcript("empty", "补到的上一句话。");
  assert.equal(inferred.session.snapshot().epoch, answerEpoch);
  assert.equal(inferred.session.snapshot().floor, "assistant");
  inferred.transcript("new", "等等，改成周五。", false);
  assert.equal(inferred.session.snapshot().epoch, answerEpoch + 1);
  assert.equal(inferred.session.snapshot().floor, "user");
});

test("missing speech stop times out 90 seconds after the latest user event", async (t) => {
  const h = harness(t, { config: { gapMs: 5 } });
  await h.start();
  h.speech(true);
  h.request();
  h.update("带伞。");
  await h.clock.advance(45_000);
  h.speech(true);
  await h.clock.advance(45_000);
  h.transcript("still-speaking", "嗯", false);
  await h.clock.advance(89_999);
  assert.equal(h.session.snapshot().floor, "user");
  assert.equal(h.spoken().length, 0);
  await h.clock.advance(1);
  assert.equal(h.session.snapshot().floor, "quiet");
  await h.clock.advance(5);
  assert.equal(h.spoken().length, 1);
});

test("a queued output's fallback starts after the preceding output settles", async (t) => {
  const h = harness(t);
  await h.start();
  h.output("first", { ms: 1000, text: "第一段" });
  h.output("second", { ms: 100, text: "第二段" });
  const heard = () => h.store.getTurns(h.session.conversationId).map(({ heardText }) => heardText);
  await h.clock.advance(2499);
  assert.deepEqual(heard(), ["", ""]);
  await h.clock.advance(1);
  assert.deepEqual(heard(), ["第一段", ""]);
  await h.clock.advance(1599);
  assert.deepEqual(heard(), ["第一段", ""]);
  await h.clock.advance(1);
  assert.deepEqual(heard(), ["第一段", "第二段"]);
});

test("a preceding output reserves its place before its first audio frame", async (t) => {
  const h = harness(t);
  await h.start();
  h.emit({ type: "assistant.output.started", outputId: "earlier" });
  h.output("later", { text: "稍后才播" });
  await h.clock.advance(1800);
  assert.equal(h.store.getTurns(h.session.conversationId)[0].heardText, "");
  h.emit({ type: "assistant.output.done", outputId: "earlier", interrupted: false });
  await h.clock.advance(1599);
  assert.equal(h.store.getTurns(h.session.conversationId)[0].heardText, "");
  await h.clock.advance(1);
  assert.equal(h.store.getTurns(h.session.conversationId)[0].heardText, "稍后才播");
});

test("playback progress restarts the fallback, but a repeated report does not", async (t) => {
  const h = harness(t);
  await h.start();
  h.output("slow", { ms: 1000, text: "甲乙丙丁戊己庚辛壬癸", done: false });
  await h.clock.advance(1300);
  h.playback("slow", 100, false);
  h.emit({ type: "assistant.output.done", outputId: "slow", interrupted: false });
  await h.clock.advance(1700);
  assert.equal(h.session.snapshot().floor, "assistant");
  h.playback("slow", 100, false);
  await h.clock.advance(699);
  assert.equal(h.store.getTurns(h.session.conversationId)[0].heardText, "甲");
  await h.clock.advance(1);
  assert.equal(h.session.snapshot().floor, "quiet");
  assert.equal(h.store.getTurns(h.session.conversationId)[0].heardText, "甲乙丙丁戊己庚辛壬癸");
});

test("native drafts use cumulative transcripts since the last request and fall back to the last user turn", async (t) => {
  const h = harness(t, { config: { contextTurns: 2 } });
  await h.start();
  h.transcript("a", "先看看");
  h.transcript("b", "帮我查", false);
  h.request("native", null);
  h.request("native", null);
  h.transcript("b", "帮我查一下上海天气");
  await h.clock.advance(h.config.transcriptGraceMs - 1);
  assert.equal(h.started.length, 0);
  await h.clock.advance(1);
  assert.equal(h.started[0].request, "先看看\n帮我查一下上海天气");
  assert.deepEqual(h.started[0].context.map(({ text }) => text), ["先看看", "帮我查一下上海天气"]);
  h.request("fallback", null);
  await h.clock.advance(h.config.transcriptGraceMs);
  assert.equal(h.started[1].request, "帮我查一下上海天气");
  h.transcript("next", "帮我查火车");
  h.request("draft", null);
  h.transcript("other", "再找个餐厅");
  h.request("tool", "找餐厅");
  assert.equal(h.started[2].request, "找餐厅");
  await h.clock.advance(h.config.transcriptGraceMs);
  assert.equal(h.started[3].request, "帮我查火车");
});

test("a native delegation starts after the last heard reply and keeps small talk in context", async (t) => {
  const h = harness(t);
  await h.start();
  h.transcript("greeting", "你好");
  h.output("hello", { text: "你好，我在。" });
  h.playback("hello");
  h.transcript("request", "帮我找一家餐厅");
  h.request("native", null);
  await h.clock.advance(h.config.transcriptGraceMs);
  const [task] = h.started;
  assert.equal(task.request, "帮我找一家餐厅");
  assert.deepEqual(task.context.map(({ text }) => text), ["你好", "你好，我在。", "帮我找一家餐厅"]);
});

test("native delegation ignores acknowledgements around the grace period and keeps request fragments", async (t) => {
  for (const beforeRequest of [true, false]) {
    const h = harness(t);
    await h.start();
    h.transcript("greeting", "你好");
    h.output("hello", { text: "你好，我在。" });
    h.playback("hello");
    h.transcript("start", "帮我查一下");
    if (beforeRequest) h.transcript("end", "周四的航班");
    else h.request("native", null);
    h.output("ack", { text: "好，我去看看。" });
    h.playback("ack");
    if (beforeRequest) h.request("native", null);
    else h.transcript("end", "周四的航班");
    await h.clock.advance(h.config.transcriptGraceMs);
    assert.equal(h.started[0].request, "帮我查一下\n周四的航班");
  }
});

test("short replies after a heard question carry earlier unused context, with punctuation excluded", async (t) => {
  const h = harness(t);
  await h.start();
  h.transcript("old", "帮我查天气");
  h.request("previous", null);
  await h.clock.advance(h.config.transcriptGraceMs);
  h.transcript("trip", "帮我查周末去上海的火车");
  h.output("question", { text: "你想哪天出发？" });
  h.playback("question");
  h.transcript("date", "周六，早上。");
  h.request("train", null);
  await h.clock.advance(h.config.transcriptGraceMs);
  assert.equal(h.started[1].request, "帮我查周末去上海的火车\n周六，早上。");
  h.output("other-question", { text: "还有什么要求?" });
  h.playback("other-question");
  h.transcript("seat", "靠窗。");
  h.request("seat", null);
  await h.clock.advance(h.config.transcriptGraceMs);
  assert.equal(h.started[2].request, "靠窗。");
});

test("six-character replies stand on their own and unheard assistant turns do not split requests", async (t) => {
  const h = harness(t);
  await h.start();
  h.transcript("first", "帮我查航班");
  h.output("question", { text: "你想哪天出发？" });
  h.playback("question");
  h.transcript("next", "下周三的");
  h.output("unheard", { text: "好，我去看看。" });
  h.client.send({ type: "interrupt" });
  h.transcript("last", "下午，");
  h.request("native", null);
  await h.clock.advance(h.config.transcriptGraceMs);
  assert.equal(h.started[0].request, "下周三的\n下午，");
  assert.equal(h.store.getTurns(h.session.conversationId).at(-2)?.heardText, "");
});

test("amend resolves either id, drops stale revisions and dispatches a new task after completion", async (t) => {
  const h = harness(t);
  await h.start();
  h.request("a", "查上海");
  const original = h.started[0];
  h.update("旧问题", { kind: "question" });
  h.request("b", "改成北京", "a");
  h.request("c", "改成广州", original.id);
  assert.deepEqual(h.amended.map(({ id, revision, request }) => [id, revision, request]), [
    [original.id, 2, "改成北京"], [original.id, 3, "改成广州"],
  ]);
  h.update("旧结果", { revision: 1 });
  assert.equal(h.session.snapshot().queued, 0);
  h.update("广州的结果");
  h.request("d", "改成杭州", "c");
  h.request("e", "查成都", "unknown");
  assert.notEqual(h.started[1].id, original.id);
  assert.notEqual(h.started[2].id, original.id);
  assert.equal(h.tasks()[0].result, "广州的结果");
});

test("sync sink update wins over start acknowledgement, progress stays silent and terminal updates dedupe", async (t) => {
  const h = harness(t);
  h.hooks.start = (task, sink) => {
    sink.update({ taskId: task.id, updateId: "partial", kind: "progress", text: "查到一半", at: task.at });
    return Promise.resolve({ accepted: true });
  };
  await h.start();
  h.request();
  await h.clock.flush();
  assert.equal(h.tasks()[0].progress, "查到一半");
  assert.deepEqual(h.silent().map(({ text }) => text), ["查到一半"]);
  assert.equal(h.spoken().length, 0);
  h.update("第一条", { updateId: "one" });
  h.update("同一更新", { updateId: "one" });
  h.update("补充信息", { updateId: "two" });
  await h.clock.advance(h.config.gapMs);
  assert.deepEqual(h.spoken().map(({ text }) => text), ["第一条"]);
  assert.deepEqual(h.silent().map(({ text }) => text), ["查到一半", "补充信息"]);
  assert.equal(h.tasks()[0].result, "第一条");
});

test("sync throws, rejections and declines from start and amend become voiced failures", async (t) => {
  const h = harness(t, { capabilities: { silentContext: false } });
  await h.start();
  h.hooks.start = () => { throw new Error("sync"); };
  h.request("sync");
  h.hooks.start = () => Promise.reject(new Error("async"));
  h.request("async");
  h.hooks.start = () => Promise.resolve({ accepted: false, detail: "今天的预约已满。" });
  h.request("declined");
  h.hooks.start = undefined;
  h.request("amending");
  h.hooks.amend = () => { throw new Error("amend"); };
  h.request("amend", "改成明天", "amending");
  await h.clock.flush();
  assert.deepEqual(h.tasks().map(({ state }) => state), ["failed", "failed", "failed", "failed"]);
  assert.match((h.tasks()[2].result ?? assert.fail("Expected h.tasks")), /今天的预约已满。/u);
  for (let index = 0; index < 4; index++) {
    await h.clock.advance(h.config.gapMs);
    assert.match(h.spoken()[index].text, /^【.*没办成.*】.*没办成/u);
    h.output(`failure-${index}`, { injectId: h.spoken()[index].id });
    h.playback(`failure-${index}`);
  }
  assert.equal(h.silent().length, 0);
});

test("insert priority waits for the user, orders urgent then question then FIFO and waits a new gap", async (t) => {
  const h = harness(t);
  await h.start();
  h.speech(true);
  for (const name of ["one", "two", "question", "urgent"]) {
    h.request(name, name);
    h.update(name, { kind: name === "question" ? "question" : "result", urgent: name === "urgent" });
  }
  await h.clock.advance(10_000);
  assert.equal(h.spoken().length, 0);
  h.speech(false);
  for (const [index, name] of ["urgent", "question", "one", "two"].entries()) {
    await h.clock.advance(h.config.gapMs - 1);
    assert.equal(h.spoken().length, index);
    await h.clock.advance(1);
    assert.equal(h.spoken().length, index + 1);
    const inject = h.spoken()[index];
    assert.ok(inject.text.endsWith(name));
    if (name === "question") assert.match(inject.text, /^【.*问题。】/u);
    h.output(name, { injectId: inject.id });
    h.playback(name, 0, true);
  }
  assert.deepEqual(h.tasks().map(({ state }) => state), ["heard", "heard", "question", "heard"]);
});

test("urgent preempts chat and ordinary inserts but cannot interrupt an active urgent insert", async (t) => {
  const h = harness(t);
  await h.start();
  h.output("chat");
  h.request("first");
  h.update("紧急一", { urgent: true });
  assert.deepEqual(h.trace.slice(-2), ["flush:2", "interrupt"]);
  h.output("urgent-one", { injectId: h.spoken()[0].id });
  h.request("ordinary");
  h.update("普通");
  h.request("second");
  h.update("紧急二", { urgent: true });
  assert.equal(h.spoken().length, 1);
  h.playback("urgent-one");
  await h.clock.advance(h.config.gapMs);
  h.output("urgent-two", { injectId: h.spoken()[1].id });
  h.playback("urgent-two");
  await h.clock.advance(h.config.gapMs);
  h.output("ordinary", { injectId: h.spoken()[2].id });
  h.request("third");
  h.update("紧急三", { urgent: true });
  assert.equal(h.session.snapshot().epoch, 3);
  assert.ok(h.spoken()[3].text.endsWith("紧急三"));
  assert.equal(h.session.snapshot().queued, 1);
});

test("late phrasing keeps result verbatim; verbatim providers get an audible bridge", async (t) => {
  for (const speak of ["paraphrase", "verbatim"] as const) {
    const h = harness(t, { capabilities: { speak } });
    await h.start();
    h.transcript("ask", "帮我查天气");
    h.request();
    if (speak === "verbatim") h.transcript("other", "我刚喝了茶。");
    else await h.clock.advance(h.config.lateMs);
    const result = "气温二十四度。";
    h.update(result);
    await h.clock.advance(h.config.gapMs);
    const [injection] = h.spoken();
    const [, hint, audible] = (/^【([^】]+)】(.*)$/su.exec(injection.text) ?? assert.fail("Expected value"));
    assert.match(hint, /对了.*帮我查天气/u);
    assert.ok(audible.endsWith(result));
    if (speak === "verbatim") assert.match(audible, /^对了，刚才你让我.*帮我查天气/u);
    else assert.equal(audible, result);
  }
});

test("settle by ratio, use new id for one re-say, and preserve second-cut result", async (t) => {
  const h = harness(t);
  await h.start();
  h.request();
  h.update("结果一");
  await h.clock.advance(h.config.gapMs);
  h.output("attributed", { injectId: h.spoken()[0].id });
  h.playback("attributed", 59, false);
  h.client.send({ type: "interrupt" });
  assert.match((h.silent().at(-1) ?? assert.fail("Expected h.silent")).text, /打断.*结果一/u);
  await h.clock.advance(h.config.gapMs);
  assert.notEqual(h.spoken()[0].id, h.spoken()[1].id);
  h.output("resaid");
  h.client.send({ type: "interrupt" });
  assert.equal(h.tasks()[0].state, "heard");
  assert.equal(h.session.snapshot().queued, 0);
  h.request("second");
  h.update("结果二");
  await h.clock.advance(h.config.gapMs);
  h.output("sixty", { injectId: h.spoken()[2].id });
  h.playback("sixty", 60, false);
  h.client.send({ type: "interrupt" });
  assert.equal(h.tasks()[1].state, "heard");
  assert.equal(h.session.snapshot().queued, 0);
});

test("untagged attribution expires after user speech; explicit id still matches", async (t) => {
  const h = harness(t);
  await h.start();
  h.request();
  h.update();
  await h.clock.advance(h.config.gapMs);
  h.transcript("speaker", "等等。");
  h.output("unrelated");
  h.playback("unrelated");
  assert.equal(h.tasks()[0].state, "speaking");
  h.output("different", { injectId: "other-inject" });
  h.playback("different");
  assert.equal(h.tasks()[0].state, "speaking");
  h.output("answer", { injectId: h.spoken()[0].id });
  h.playback("answer");
  assert.equal(h.tasks()[0].state, "heard");
});

test("no output retries once with the same id and rejected injects exhaust the same retry", async (t) => {
  const h = harness(t, { config: { gapMs: 10, speakTimeoutMs: 30 } });
  await h.start();
  h.request();
  h.update("发给其他渠道");
  await h.clock.advance(39);
  assert.equal(h.spoken().length, 1);
  await h.clock.advance(1);
  assert.equal(h.spoken()[0].id, h.spoken()[1].id);
  await h.clock.advance(30);
  assert.equal(h.tasks()[0].state, "undelivered");
  assert.deepEqual(h.handedOff.map(({ text, reason }) => [text, reason]), [["发给其他渠道", "speak-timeout"]]);

  h.hooks.inject = () => Promise.reject(new Error("refused"));
  const delivery = h.session.deliver({ key: "rejected", text: "主动送达", urgent: false });
  await h.clock.advance(10);
  assert.equal(h.spoken()[2].id, h.spoken()[3].id);
  assert.equal((await delivery).delivered, false);
});

test("claimed cancellations suppress in-flight results, ambiguities only inject a question", async (t) => {
  const h = harness(t);
  await h.start();
  h.request("weather", "查北京天气");
  h.request("train", "订杭州火车");
  h.emit({ type: "delegation.cancel" });
  assert.deepEqual(h.cancelled, []);
  assert.match((h.silent().at(-1) ?? assert.fail("Expected h.silent")).text, /查北京天气、订杭州火车/u);
  const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<NonNullable<typeof h.hooks.cancel>>>>();
  h.hooks.cancel = () => promise;
  h.emit({ type: "delegation.cancel", hint: "取消火车" });
  assert.deepEqual(h.cancelled, [h.started[1].id]);
  assert.equal(h.tasks()[1].state, "cancelling");
  h.update("已经订好了", { taskId: h.started[1].id });
  assert.equal(h.session.snapshot().queued, 0);
  resolve({ status: "too-late" });
  await h.clock.flush();
  assert.match((h.silent().at(-1) ?? assert.fail("Expected h.silent")).text, /已经办完.*已经订好了/u);
  h.update("迟到消息", { taskId: h.started[1].id });
  assert.equal(h.session.snapshot().queued, 0);

  h.hooks.cancel = () => Promise.resolve({ status: "requested" });
  h.emit({ type: "delegation.cancel", delegationId: "weather" });
  await h.clock.flush();
  assert.equal(h.tasks()[0].state, "cancelled");
});

test("a UI cancellation drops a queued result and fuzzy cancel can select the only running task", async (t) => {
  const h = harness(t);
  await h.start();
  h.request("only");
  h.emit({ type: "delegation.cancel", hint: "什锦" });
  await h.clock.flush();
  assert.equal(h.tasks()[0].state, "cancelled");
  h.request("queued");
  h.update("已出结果");
  h.hooks.cancel = () => Promise.resolve({ status: "too-late" });
  h.client.send({ type: "task.cancel", taskId: h.started[1].id });
  await h.clock.flush();
  assert.match((h.silent().at(-1) ?? assert.fail("Expected h.silent")).text, /已出结果/u);
  await h.clock.advance(h.config.gapMs);
  assert.equal(h.spoken().length, 0);
  assert.deepEqual(h.cancelled, h.started.map(({ id }) => id));
});

test("provider loss flushes, restores heard history and session id, and rejects events from the old generation", async (t) => {
  const h = harness(t, { config: { reconnectBackoffMs: [10, 20], gapMs: 5, contextTurns: 3 } });
  await h.start();
  assert.match(h.connections[0].instructions, /我是小白。\s*当前上下文\s*正在喝茶。/u);
  h.transcript("chat-a", "早上好");
  h.output("chat");
  h.playback("chat", 30, false);
  h.request();
  h.client.send({ type: "mute", muted: true });
  h.emit({ type: "error", code: "warning", message: "网络波动", fatal: false });
  assert.equal(h.session.snapshot().connection, "live");
  h.emit({ type: "closed", reason: "requested" });
  assert.equal(h.session.snapshot().connection, "reconnecting");
  assert.equal(h.session.snapshot().epoch, 2);
  h.client.send({ type: "audio", pcm: new Uint8Array(640) });
  h.client.send({ type: "text", id: "pending-on-reconnect", text: "我还在" });
  h.emit({ type: "assistant.output.started", outputId: "stale" }, 0);
  h.emit({ type: "user.transcript", itemId: "stale", text: "旧转写", final: true }, 0);
  assert.equal(h.receivedAudio.length, 0);
  await h.clock.advance(9);
  assert.equal(h.connections.length, 1);
  await h.clock.advance(1);
  assert.equal(h.connections[1].resumeId, "provider-1");
  assert.match(h.connections[1].instructions, /喝完茶了/u);
  assert.deepEqual(h.connections[1].history, [{ role: "user", text: "早上好" }, { role: "assistant", text: "甲乙丙" }]);
  assert.deepEqual(h.receivedText, ["我还在"]);
  assert.equal(h.session.snapshot().connection, "live");
  assert.equal(h.trace.at(-1), "mute:true");
  assert.match((h.silent().at(-1) ?? assert.fail("Expected h.silent")).text, /还在办理.*帮我查天气/u);
  assert.ok(!h.client.messages.some((message) => message.type === "output.start" && message.outputId === "stale"));
  assert.deepEqual(h.store.getTurns(h.session.conversationId).map(({ text }) => text), ["早上好", "甲乙丙丁戊己庚辛壬癸", "我还在"]);
});

test("seed providers get history; zero on loss repeats freely, partial on loss uses the cut budget", async (t) => {
  const h = harness(t, { capabilities: { resume: "seed" }, config: { reconnectBackoffMs: [15], gapMs: 5 } });
  await h.start();
  h.transcript("u", "先聊聊天");
  h.request();
  h.update("接着播");
  await h.clock.advance(5);
  const first = h.spoken()[0];
  h.emit({ type: "closed", reason: "lost" });
  await h.clock.advance(15);
  assert.equal(h.connections[1].resumeId, undefined);
  assert.deepEqual(h.connections[1].history, [{ role: "user", text: "先聊聊天" }]);
  assert.notEqual(h.spoken()[1].id, first.id);
  h.output("cut", { injectId: h.spoken()[1].id });
  h.playback("cut", 20, false);
  h.emit({ type: "closed", reason: "error" });
  await h.clock.advance(15);
  assert.ok(h.silent().some(({ text }) => /打断.*接着播/u.test(text)));
  assert.equal(h.spoken().length, 3);
  h.output("again", { injectId: h.spoken()[2].id });
  h.client.send({ type: "interrupt" });
  assert.equal(h.tasks()[0].state, "heard");
});

test("initial connection rejects; reconnect backoff exhausts; fatal errors never reconnect", async (t) => {
  const initial = harness(t);
  initial.hooks.connect = () => { throw new Error("first failure"); };
  await assert.rejects(initial.start(), /first failure/u);
  assert.equal(initial.session.snapshot().connection, "ended");
  assert.equal(initial.client.messages.some(({ type }) => type === "notice"), true);
  await initial.clock.advance(25_000);
  assert.equal(initial.connections.length, 1);

  const retry = harness(t, { config: { reconnectBackoffMs: [10, 20, 40] } });
  const attempted: number[] = [];
  const startedAt = retry.clock.now();
  retry.hooks.connect = (index) => {
    attempted.push(retry.clock.now() - startedAt);
    if (index > 1) throw new Error("offline");
  };
  await retry.start();
  retry.emit({ type: "closed", reason: "lost" });
  await retry.clock.advance(1000);
  assert.deepEqual(attempted, [0, 10, 30, 70]);
  assert.equal(retry.session.snapshot().connection, "ended");
  assert.equal(retry.client.messages.some(({ type }) => type === "notice"), true);
  assert.equal(retry.endings.length, 1);
  assert.equal(retry.clock.pending, 0);

  const fatal = harness(t);
  await fatal.start();
  fatal.emit({ type: "error", code: "auth", message: "鉴权失败", fatal: true });
  await fatal.clock.advance(25_000);
  assert.equal(fatal.connections.length, 1);
  assert.equal(fatal.client.messages.some(({ type }) => type === "notice"), true);
  assert.equal(fatal.session.snapshot().connection, "ended");
});

test("client detach keeps the provider alive with 20 ms silence, resumes captions and cards, and expires", async (t) => {
  const h = harness(t, { config: { graceMs: 100, gapMs: 5 } });
  await h.start();
  h.transcript("u", "帮我看看");
  h.request();
  h.output("old");
  h.client.send({ type: "closed" });
  const flushed = h.session.snapshot().epoch;
  assert.equal(h.session.snapshot().attached, false);
  assert.equal(h.session.snapshot().connection, "live");
  h.output("discarded");
  h.update("稍后说");
  await h.clock.advance(61);
  assert.equal(h.client.audio.length, 1);
  assert.equal(h.spoken().length, 0);
  assert.deepEqual(h.receivedAudio.map((frame) => [frame.byteLength, frame.every((value) => value === 0)]), [[640, true], [640, true], [640, true]]);
  assert.equal((await h.session.deliver({ key: "no-peer", text: "无人接听", urgent: false })).delivered, false);

  const second = mockPeer(h.trace);
  h.session.attach(second.peer, { ...hello, resumeToken: "chosen-by-host" });
  const handshake = second.messages[0];
  assert.equal(handshake.type, "hello.ok");
  if (handshake.type !== "hello.ok") assert.fail("expected hello");
  assert.equal(handshake.epoch, flushed + 1);
  assert.equal(handshake.resumeToken, h.session.resumeToken);
  assert.equal(handshake.tasks[0].result, "稍后说");
  assert.ok(handshake.captions.some(({ text }) => text === "帮我看看"));
  h.emit({ type: "assistant.audio", outputId: "discarded", pcm: new Uint8Array(4800) });
  assert.equal(second.audio.length, 0);
  await h.clock.advance(5);
  assert.equal(h.spoken().length, 1);
  const third = mockPeer(h.trace);
  h.session.attach(third.peer, hello);
  assert.ok(h.trace.includes("peer-close:replaced"));
  assert.equal(h.session.snapshot().epoch, flushed + 2);
  second.send({ type: "hangup" });
  assert.equal(h.session.snapshot().connection, "live");
  third.send({ type: "closed" });
  await h.clock.advance(h.config.graceMs);
  assert.equal(h.session.snapshot().connection, "ended");
  assert.deepEqual(h.endings, ["client-gone"]);
  assert.equal(h.clock.pending, 0);
});

test("hangup closes once, archives heard text, hands off queued and late work and keeps tasks running", async (t) => {
  const h = harness(t);
  await h.start();
  h.request("ready", "查天气");
  h.update("天气结果");
  h.request("running", "找咖啡");
  h.transcript("user", "你好");
  h.output("assistant");
  h.playback("assistant", 40, false);
  const push = h.session.deliver({ key: "push", text: "主动提醒", urgent: false });
  h.hooks.close = async () => { throw new Error("close error"); };
  h.hooks.archive = async () => { throw new Error("archive error"); };
  h.client.send({ type: "hangup" });
  await Promise.all([h.session.close(), h.session.close("also closed")]);
  assert.deepEqual(await push, { delivered: false, reason: "hangup" });
  assert.equal(h.archives.length, 1);
  assert.deepEqual(h.archives[0].turns.map(({ role, text, interrupted }) => [role, text, interrupted]), [
    ["user", "你好", false], ["assistant", "甲乙丙丁", true],
  ]);
  assert.equal(h.archives[0].reason, "hangup");
  assert.deepEqual(h.endings, ["hangup"]);
  assert.equal(h.trace.filter((entry) => entry === "provider-close").length, 1);
  assert.ok(h.logs.some((message) => message.includes("archive error")));
  assert.ok(h.logs.some((message) => message.includes("close error")));
  assert.deepEqual(h.cancelled, []);
  h.update("咖啡结果");
  h.update("咖啡结果重复");
  assert.deepEqual(h.handedOff.map(({ text, reason }) => [text, reason]), [["天气结果", "hangup"], ["咖啡结果", "hangup"]]);
  assert.equal(h.clock.pending, 0);
  h.store.close();
  h.update("咖啡结果又重复");
  assert.equal(h.handedOff.length, 2);
});

test("SQLite restart recovers pending tasks and remembered results, deduping updates and spoken result keys", async (t) => {
  const temp = mkdtempDisposableSync(join(tmpdir(), "pa-voice-test-"));
  const path = join(temp.path, "nested", "voice.sqlite");
  const firstStore = openVoiceStore(path);
  const previous = harness(t, { store: firstStore, conversationId: "conversation", config: { gapMs: 5 } });
  await previous.start();
  previous.request("heard");
  previous.update("说过了", { updateId: "heard-key" });
  await previous.clock.advance(5);
  previous.output("said", { injectId: previous.spoken()[0].id });
  previous.playback("said");
  previous.request("ready");
  previous.request("ready-first");
  previous.update("先到的结果", { updateId: "ready-first-key" });
  previous.update("还没说", { taskId: previous.started[1].id, updateId: "ready-key" });
  previous.request("running");
  previous.request("question");
  previous.update("想选哪天？", { kind: "question", updateId: "question-key" });
  // Model a process stopping before its pending queue is drained.
  firstStore.close();

  const reopened = openVoiceStore(path);
  const resumed = harness(t, { store: reopened, conversationId: "conversation", config: { gapMs: 5 } });
  t.after(async () => {
    await resumed.session.close();
    reopened.close();
    temp.remove();
  });
  await resumed.start();
  assert.deepEqual(resumed.recovered[0].map(({ id }) => id), previous.started.slice(1).map(({ id }) => id));
  resumed.update("重复更新", { taskId: previous.started[0].id, updateId: "heard-key" });
  resumed.update("补充但不重播", { taskId: previous.started[0].id, updateId: "new-heard-key" });
  assert.deepEqual(resumed.silent().map(({ text }) => text), ["补充但不重播"]);
  assert.deepEqual(await resumed.session.deliver({ key: "heard-key", text: "已听见", urgent: true }), { delivered: true, channel: "voice" });
  await resumed.clock.advance(5);
  assert.ok(resumed.spoken()[0].text.endsWith("想选哪天？"));
  resumed.output("question", { injectId: resumed.spoken()[0].id });
  resumed.playback("question");
  await resumed.clock.advance(5);
  assert.ok(resumed.spoken()[1].text.endsWith("先到的结果"));
  resumed.output("first-ready", { injectId: resumed.spoken()[1].id });
  resumed.playback("first-ready");
  await resumed.clock.advance(5);
  assert.ok(resumed.spoken()[2].text.endsWith("还没说"));
  assert.deepEqual(reopened.listConversations().map(({ id }) => id), ["conversation"]);
  assert.equal(reopened.getTurns("conversation")[0].heardText, "甲乙丙丁戊己庚辛壬癸");
  assert.equal(reopened.listTasks("conversation")[0].state, "heard");
});

test("delivery shares its pending promise, dedupes heard keys, and matches task replies", async (t) => {
  const h = harness(t, { config: { gapMs: 5, deliverTimeoutMs: 30 } });
  await h.start();
  const message = { key: "reminder", text: "该喝水了。", urgent: false };
  const first = h.session.deliver(message);
  assert.equal(h.session.deliver(message), first);
  await h.clock.advance(5);
  assert.match(h.spoken()[0].text, /^【.*】该喝水了。$/u);
  h.output("reminder", { injectId: h.spoken()[0].id });
  let resolved = false;
  void first.then(() => { resolved = true; });
  await h.clock.flush();
  assert.equal(resolved, false);
  h.playback("reminder");
  assert.deepEqual(await first, { delivered: true, channel: "voice" });
  assert.deepEqual(await h.session.deliver(message), await first);

  h.request();
  const [task] = h.started;
  const matching = h.session.deliver({ ...message, key: "linked", text: "晴天。" }, { taskId: task.id });
  h.update("通过另一条路径收到", { updateId: "bridge-duplicate" });
  await h.clock.advance(5);
  assert.equal(h.spoken()[1].text, "晴天。");
  h.output("linked", { injectId: h.spoken()[1].id });
  h.playback("linked");
  assert.deepEqual(await matching, { delivered: true, channel: "voice" });
  assert.equal(h.session.snapshot().queued, 0);
  h.speech(true);
  const timeout = h.session.deliver({ ...message, key: "timeout" });
  await h.clock.advance(30);
  assert.deepEqual(await timeout, { delivered: false, reason: "delivery-timeout" });
  h.speech(false);
  assert.equal(h.session.snapshot().queued, 0);
});

test("typed input records and captions once, interrupts playback, and muting gates unchanged audio", async (t) => {
  const h = harness(t);
  const pcm = Uint8Array.of(1, 2, 3, 4);
  h.client.send({ type: "audio", pcm });
  await h.start();
  h.output("chat");
  h.client.send({ type: "text", text: "  你好  ", id: "typed" });
  assert.deepEqual(h.trace.slice(-2), ["flush:2", "interrupt"]);
  assert.deepEqual(h.receivedText, ["你好"]);
  h.transcript("provider-echo", "你好");
  assert.deepEqual(h.store.getTurns(h.session.conversationId).filter(({ role }) => role === "user").map(({ text }) => text), ["你好"]);
  assert.equal(h.client.messages.filter((message) => message.type === "caption" && message.role === "user").length, 1);
  h.client.send({ type: "mute", muted: true });
  h.client.send({ type: "audio", pcm });
  h.client.send({ type: "mute", muted: false });
  h.client.send({ type: "audio", pcm });
  assert.deepEqual(h.trace.slice(-2), ["mute:true", "mute:false"]);
  assert.equal(h.receivedAudio.length, 1);
  assert.equal(h.receivedAudio[0], pcm);
});

test("post-close sink keeps forwarding running results even after SQLite has closed", async (t) => {
  const h = harness(t);
  await h.start();
  h.request();
  await h.session.close();
  h.store.close();
  h.update("数据库已关闭后才收到");
  h.update("数据库已关闭后才收到");
  assert.deepEqual(h.handedOff.map(({ text }) => text), ["数据库已关闭后才收到"]);
});

test("a linked delivery that falls back at its deadline is removed from the task speech queue", async (t) => {
  const h = harness(t, { config: { gapMs: 5, deliverTimeoutMs: 30 } });
  await h.start();
  h.speech(true);
  h.request();
  const [task] = h.started;
  const delivery = h.session.deliver({ key: "delivery-reply", text: "晴天。", urgent: false }, { taskId: task.id });
  assert.equal(h.session.snapshot().queued, 1);
  await h.clock.advance(30);
  assert.deepEqual(await delivery, { delivered: false, reason: "delivery-timeout" });
  h.speech(false);
  await h.clock.advance(50);
  assert.equal(h.spoken().length, 0);
  assert.equal(h.tasks()[0].state, "undelivered");
  assert.equal(h.handedOff.length, 0);
});

test("a provider-initiated interruption stops buffered audio and makes one re-say", async (t) => {
  const h = harness(t, { config: { gapMs: 5 } });
  await h.start();
  h.request();
  h.update("未播完");
  await h.clock.advance(5);
  h.output("cut-by-provider", { injectId: h.spoken()[0].id, done: false });
  h.playback("cut-by-provider", 25, false);
  h.emit({ type: "assistant.output.done", outputId: "cut-by-provider", interrupted: true });
  assert.equal(h.session.snapshot().floor, "quiet");
  assert.deepEqual(h.trace.slice(-2), ["flush:2", "interrupt"]);
  await h.clock.advance(5);
  assert.equal(h.spoken().length, 2);
  assert.notEqual(h.spoken()[0].id, h.spoken()[1].id);
});

test("synchronous outputs with no audio settle and leave the queue able to re-say", async (t) => {
  const h = harness(t, { config: { gapMs: 5 } });
  h.hooks.inject = async (injection) => {
    if (injection.mode !== "speak") return;
    h.emit({ type: "assistant.output.started", outputId: injection.id, injectId: injection.id });
    h.emit({ type: "assistant.output.done", outputId: injection.id, interrupted: false });
  };
  await h.start();
  h.request();
  h.update("重说");
  await h.clock.advance(10);
  assert.equal(h.spoken().length, 2);
  assert.equal(h.tasks()[0].state, "heard");
  assert.equal(h.session.snapshot().queued, 0);
});

test("native backchannel stays ducked during a result and never requeues it", async (t) => {
  const h = harness(t, { config: { gapMs: 5 } });
  await h.start();
  h.request();
  h.update("长一点的结果");
  await h.clock.advance(5);
  h.output("result", { injectId: h.spoken()[0].id, ms: 4000 });
  const epoch = h.session.snapshot().epoch;
  h.speech(true);
  assert.equal(h.session.snapshot().floor, "user");
  h.emit({ type: "user.transcript", itemId: "old", text: "上一句话。", final: true, startMs: h.clock.now() - 5 });
  assert.equal(h.session.snapshot().epoch, epoch);
  h.transcript("backchannel", "对，对对对。", false);
  await h.clock.advance(h.config.bargeInMs + 1);
  assert.equal(h.trace.at(-1), "duck:true");
  h.request("urgent");
  h.update("紧急消息", { urgent: true });
  assert.equal(h.spoken().length, 1);
  h.playback("result", 4000, true);
  assert.equal(h.tasks()[0].state, "heard");
  assert.equal(h.spoken().length, 1);
  h.speech(false);
  assert.equal(h.trace.at(-1), "duck:false");
  assert.equal(h.session.snapshot().epoch, epoch);
  assert.equal(h.session.snapshot().queued, 1);
  await h.clock.advance(5);
  assert.equal(h.spoken().length, 2);
});

test("closing dispatches uncancelled transcript drafts and hands off their results", async (t) => {
  const h = harness(t);
  await h.start();
  h.transcript("cancelled", "帮我订车");
  h.request("cancelled", null);
  h.emit({ type: "delegation.cancel", delegationId: "cancelled" });
  h.transcript("current", "查一下");
  h.request("current", null);
  h.transcript("current", "查一下周四的航班");
  await h.session.close();
  assert.equal(h.started.length, 1);
  assert.equal(h.started[0].request, "查一下周四的航班");
  h.update("航班结果");
  assert.deepEqual(h.handedOff.map(({ text }) => text), ["航班结果"]);
});

test("verbatim speech strips markdown and preserves full task text", async (t) => {
  const h = harness(t, { capabilities: { speak: "verbatim" } });
  await h.start();
  h.request();
  const result = [
    "# 航班", "- **上午** [国航](https://example.test/a) ✈️", "| 地点 | 时间 |", "| --- | --- |",
    "| 北京 | 九点 |", "```text", "备选", "```", "https://example.test/a https://example.test/b",
  ].join("\n");
  h.update(result);
  await h.clock.advance(h.config.gapMs);
  const [injection] = h.spoken();
  assert.equal(injection.text, "航班\n上午 国航\n地点，时间\n北京，九点\n备选\n链接我放在文字里了。");
  assert.equal(h.tasks()[0].result, result);
  assert.equal(h.store.listTasks(h.session.conversationId)[0].result, result);
});

test("long paraphrases stop at a sentence and silently share the rest in bounded pieces", async (t) => {
  const h = harness(t);
  await h.start();
  h.request();
  const line = "我找到了一班合适的航班。".repeat(52);
  const result = line + "其他选项的细节。".repeat(330);
  h.update(result);
  await h.clock.advance(h.config.gapMs);
  const [{ text }] = h.spoken();
  assert.ok(text.length <= 1200);
  const body = text.replace(/【后面还有，用户想听再细说】$/u, "");
  assert.ok(body.endsWith("。"));
  assert.ok(h.silent().every((piece) => piece.text.length <= 1200));
  assert.equal(body + h.silent().map((piece) => piece.text).join(""), result);
});

test("later segments play as ordinary deliveries and update the latest task result", async (t) => {
  const h = harness(t, { config: { gapMs: 5 } });
  await h.start();
  h.request("finished");
  h.update("第一条");
  await h.clock.advance(5);
  h.output("first", { injectId: h.spoken()[0].id });
  h.playback("first");
  const finishedId = h.started[0].id;
  const next = h.session.deliver({ key: "new-key", text: "补充一", urgent: false }, { taskId: finishedId });
  const last = h.session.deliver({ key: "last-key", text: "补充二", urgent: false }, { taskId: finishedId });
  assert.equal(h.tasks()[0].result, "补充二");
  assert.equal(h.store.listTasks(h.session.conversationId)[0].result, "补充二");
  await h.clock.advance(5);
  assert.match(h.spoken()[1].text, /^【.*】补充一$/u);
  assert.equal(h.spoken()[1].delegationId, undefined);
  h.output("next", { injectId: h.spoken()[1].id });
  h.playback("next");
  assert.deepEqual(await next, { delivered: true, channel: "voice" });
  assert.equal(h.tasks()[0].state, "ready");
  await h.clock.advance(5);
  assert.equal(h.tasks()[0].state, "speaking");
  h.output("last", { injectId: h.spoken()[2].id });
  h.playback("last");
  assert.deepEqual(await last, { delivered: true, channel: "voice" });
  assert.ok(h.client.messages.some((m) => m.type === "task" && m.task.result === "补充二" && m.task.state === "heard"));
  assert.equal(h.store.listTasks(h.session.conversationId)[0].state, "heard");
});

test("a user-cancelled task consumes its delivery", async (t) => {
  const h = harness(t);
  await h.start();
  h.request("cancelled");
  const cancelledId = h.started[0].id;
  h.client.send({ type: "task.cancel", taskId: cancelledId });
  const result = await h.session.deliver({ key: "cancelled", text: "过时", urgent: true }, { taskId: cancelledId });
  assert.deepEqual(result, { delivered: true, channel: "voice", reason: "cancelled-by-user" });
  assert.equal(h.session.snapshot().queued, 0);
});

test("a new database uses WAL and restricts the database files to the owner", () => {
  const temp = mkdtempDisposableSync(join(tmpdir(), "pa-voice-store-"));
  const path = join(temp.path, "voice.sqlite");
  const store = openVoiceStore(path);
  const probe = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(probe.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    for (const suffix of ["", "-wal", "-shm"]) assert.equal(statSync(path + suffix).mode & 0o777, 0o600);
  } finally {
    probe.close();
    store.close();
    temp.remove();
  }
});

test("task results created through deliver resolve false on speak timeout or hangup without handoff", async (t) => {
  for (const reason of ["speak-timeout", "hangup"]) {
    const h = harness(t, { config: { gapMs: 5, speakTimeoutMs: 20 } });
    await h.start();
    h.request();
    const delivery = h.session.deliver({ key: "delivery", text: "天气结果", urgent: false }, { taskId: h.started[0].id });
    if (reason === "hangup") await h.session.close(reason);
    else await h.clock.advance(45);
    assert.deepEqual(await delivery, { delivered: false, reason });
    assert.equal(h.handedOff.length, 0);
  }
});

test("cancelling a queued delivery consumes it without sending a fallback", async (t) => {
  const h = harness(t);
  await h.start();
  h.request();
  const taskId = h.started[0].id;
  const pending = h.session.deliver({ key: "reply", text: "带回来的结果", urgent: false }, { taskId });
  h.client.send({ type: "task.cancel", taskId });
  assert.deepEqual(await pending, { delivered: true, channel: "voice", reason: "cancelled-by-user" });
  await h.clock.advance(h.config.gapMs);
  assert.equal(h.spoken().length, 0);
  assert.equal(h.handedOff.length, 0);
});
