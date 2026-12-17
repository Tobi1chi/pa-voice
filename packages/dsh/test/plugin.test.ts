import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposableSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { defaultConfig } from "@pa-voice/core";
import type { ServerMessage, UserDelivery } from "@pa-voice/core";
import { WebSocket } from "ws";
import * as plugin from "../src/plugin.ts";
import { fakeAgentmsg } from "./fixtures.ts";

async function until(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition() && Date.now() < deadline) await sleep(10);
  assert.ok(condition(), "waiting for Cordis effect");
}

test("schema defaults and real Cordis optional recipient lifecycle without a Seeduplex key", async (t) => {
  const data = mkdtempDisposableSync(join(tmpdir(), "pa-voice-plugin-"));
  writeFileSync(join(data.path, "config.json"), '{"seeduplex":{}}', { mode: 0o600 });
  const config = plugin.Config({});
  assert.equal(config.provider, "fake");
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 8787);
  assert.equal(config.requireToken, true);
  assert.deepEqual(config.timing.reconnectBackoffMs, defaultConfig.reconnectBackoffMs);
  assert.deepEqual(config.timing.backchannels, defaultConfig.backchannels);

  const ctx = new Context();
  const installed = await ctx.plugin(plugin, { dataDir: data.path, provider: "seeduplex" });
  t.after(async () => { await installed.dispose(); data.remove(); });
  const voice = ctx.get("paVoice");
  assert.ok(voice != null);
  assert.equal(voice.active, false);
  assert.equal(voice.url, undefined);
  const delivery = { key: "then", text: "下午三点开会。", urgent: false };
  assert.deepEqual(await voice.deliver(delivery), { delivered: false, reason: "no-call" });
  for (let cycle = 0; cycle < 2; cycle++) {
    const fake = fakeAgentmsg();
    const detach = ctx.provide("paAgentmsg", fake.service);
    await until(() => fake.recipients.size === 1);
    const [recipient] = fake.recipients;
    assert.equal(recipient.id, "voice");
    assert.equal(recipient.priority, 100);
    assert.deepEqual(await recipient.deliver(delivery), { delivered: false, reason: "no-call" });
    await detach();
    await until(() => fake.recipients.size === 0);
  }
  await installed.dispose();
  assert.equal(ctx.get("paVoice"), undefined);
});

test("real Cordis starts the fake plugin with a private access file and tears its listener down", async (t) => {
  const data = mkdtempDisposableSync(join(tmpdir(), "pa-voice-plugin-"));
  const ctx = new Context();
  const fake = fakeAgentmsg();
  const detach = ctx.provide("paAgentmsg", fake.service);
  const installed = await ctx.plugin(plugin, { dataDir: data.path, port: 0, timing: { gapMs: 5, transcriptGraceMs: 10 } });
  t.after(async () => { await installed.dispose(); await detach(); data.remove(); });
  const voice = ctx.get("paVoice");
  assert.ok(voice != null);
  const startupError = () => ctx.logger.buffer.find(({ name, type }) => name === "pa-voice" && type === "error");
  await until(() => Boolean(voice.url || startupError()));
  assert.ok(voice.url, startupError()?.args[0]);
  const url = voice.url;
  const access = join(data.path, "url.txt");
  assert.equal(statSync(access).mode & 0o777, 0o600);
  assert.equal(statSync(join(data.path, "token")).mode & 0o777, 0o600);
  const withToken = readFileSync(access, "utf8").trim();
  assert.ok(withToken.startsWith(url + "#token="));
  assert.ok(!url.includes("#token="));
  assert.equal((await fetch(url)).status, 200);
  const token = new URLSearchParams(new URL(withToken).hash.slice(1)).get("token");
  const ws = new WebSocket(url.replace("http:", "ws:") + "/ws");
  t.after(() => ws.terminate());
  const send = (message: object) => ws.send(JSON.stringify(message));
  const messages: ServerMessage[] = [];
  type OutputEnd = Extract<ServerMessage, { type: "output.end" }>;
  let holdPlayback = false;
  let held: OutputEnd | undefined;
  const acknowledge = ({ outputId, epoch, totalMs }: OutputEnd) => {
    send({ type: "playback", outputId, epoch, playedMs: totalMs, ended: true });
  };
  ws.on("message", (data, binary) => {
    if (binary) return;
    const message = JSON.parse(data.toString()) as ServerMessage;
    messages.push(message);
    if (message.type === "output.end") {
      if (holdPlayback) {
        held = message;
        holdPlayback = false;
      } else acknowledge(message);
    }
  });
  await once(ws, "open");
  send({ type: "hello", v: 1, token, client: "test", inputRate: 16000, outputRate: 24000 });
  await until(() => voice.active && messages.some((m) => m.type === "state" && m.connection === "live"));
  send({ type: "text", id: "request", text: "帮我查周四的航班" });
  await until(() => fake.messages.length === 1);
  send({ type: "text", id: "amend", text: "改成周五" });
  await until(() => fake.messages.length === 2);
  const [first, second] = fake.messages;
  assert.equal(second.replyToKey, first.id);
  const recipient = [...fake.recipients][0];
  const reply = { text: "上午九点有一班。", urgent: true };
  assert.deepEqual(await recipient.deliver({ ...reply, key: "old", inReplyTo: first.id }), { delivered: true, reason: "superseded" });
  assert.deepEqual(await recipient.deliver({ ...reply, key: "answer", inReplyTo: second.id }), { delivered: true, channel: "voice" });
  await until(() => messages.some((m) => m.type === "task" && m.task.state === "heard"));
  async function deliverDuringChat(delivery: UserDelivery, interrupts: boolean) {
    holdPlayback = true;
    held = undefined;
    send({ type: "text", id: `chat-${delivery.key}`, text: "你好" });
    await until(() => held !== undefined);
    const chat: OutputEnd = (held ?? assert.fail("Expected held"));
    const offset = messages.length;
    const result = recipient.deliver(delivery);
    if (!interrupts) acknowledge(chat);
    const next = () => messages.slice(offset).find((m) => m.type === "output.start");
    await until(() => next() !== undefined);
    assert.equal(next()?.epoch, chat.epoch + Number(interrupts));
    assert.deepEqual(await result, { delivered: true, channel: "voice" });
  }
  const followup = { key: "answer-more", text: "下午两点还有一班。", urgent: true, inReplyTo: second.id };
  await deliverDuringChat(followup, false);
  await until(() => messages.some((m) => m.type === "task" && m.task.state === "heard" && m.task.result === followup.text));
  await deliverDuringChat({ ...reply, key: "unmatched", inReplyTo: "unknown" }, false);
  await deliverDuringChat({ key: "event:urgent", text: "紧急提醒。", urgent: true }, true);
  send({ type: "hangup" });
  await until(() => !voice.active && fake.events.some((event) => event.kind === "voice.ended"));
  await installed.dispose();
  assert.equal(voice.url, undefined);
  await assert.rejects(fetch(url));
});
