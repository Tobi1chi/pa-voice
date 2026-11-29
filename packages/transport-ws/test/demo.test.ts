import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import { WebSocket } from "ws";
import type { AudioFrame, ServerMessage } from "@pa-voice/core";
import { startDemo } from "../bin/demo.ts";
import { decodeDownlink, protocolVersion } from "../src/index.ts";

type Wire = ServerMessage | { type: "flush"; epoch: number } | ({ type: "audio" } & AudioFrame);

test("demo talks while a task runs, plays the result once and flushes before new audio", { timeout: 10_000 }, async (t) => {
  const demo = await startDemo({ shape: "native" });
  t.after(() => demo.close());
  const ws = new WebSocket(demo.url.replace("http:", "ws:") + "/ws");
  t.after(() => ws.terminate());
  const send = (message: object) => ws.send(JSON.stringify(message));
  const seen: Wire[] = [];
  const changes = new EventEmitter();
  const deadline = AbortSignal.timeout(8000);
  const waitFor = async <T extends Wire>(predicate: (wire: Wire) => wire is T, after = 0): Promise<T> => {
    while (true) {
      const match = seen.slice(after).find(predicate);
      if (match) return match;
      await once(changes, "message", { signal: deadline });
    }
  };

  let manualPlayback = false;
  ws.on("message", (data, binary) => {
    const message: Wire = binary
      ? { type: "audio", ...decodeDownlink(data as Buffer) }
      : JSON.parse(data.toString()) as Wire;
    seen.push(message);
    if (message.type === "output.end" && !manualPlayback) {
      send({ type: "playback", outputId: message.outputId, epoch: message.epoch, playedMs: message.totalMs, ended: true });
    }
    changes.emit("message");
  });
  await once(ws, "open");
  send({
    type: "hello", v: protocolVersion, token: demo.token, client: "test", inputRate: 16_000, outputRate: 24_000,
  });
  await waitFor((wire): wire is Extract<Wire, { type: "state" }> => wire.type === "state" && wire.connection === "live");
  send({ type: "text", id: "ask", text: "帮我查周四的航班" });
  await waitFor((wire): wire is Extract<Wire, { type: "task" }> => wire.type === "task" && wire.task.state === "running");
  send({ type: "text", id: "chatter", text: "你好" });
  const smallTalk = await waitFor((wire): wire is Extract<Wire, { type: "caption" }> =>
    wire.type === "caption" && wire.role === "assistant" && wire.text.includes("你好，我在") && wire.final);
  const heard = await waitFor((wire): wire is Extract<Wire, { type: "task" }> =>
    wire.type === "task" && wire.task.state === "heard");
  const isResult = (wire: Wire): wire is Extract<Wire, { type: "caption" }> =>
    wire.type === "caption" && wire.role === "assistant" && wire.final && wire.text.includes("演示结果出来了");
  assert.match(heard.task.result ?? "", /周四的航班.*演示结果/u);
  assert.ok(seen.indexOf(smallTalk) < seen.indexOf(heard));

  manualPlayback = true;
  const from = seen.length;
  send({ type: "text", id: "start-chat", text: "你在吗" });
  const old = await waitFor((wire): wire is Extract<Wire, { type: "audio" }> => wire.type === "audio", from);
  send({ type: "playback", outputId: old.outputId, epoch: old.epoch, playedMs: 20, ended: false });
  send({ type: "text", id: "barge", text: "先等一下" });
  const flush = await waitFor((wire): wire is Extract<Wire, { type: "flush" }> => wire.type === "flush", from);
  manualPlayback = false;
  assert.equal(flush.epoch, old.epoch + 1);
  const next = await waitFor((wire): wire is Extract<Wire, { type: "audio" }> => wire.type === "audio" && wire.epoch > old.epoch, from);
  assert.ok(seen.indexOf(flush) < seen.indexOf(next));
  assert.ok(seen.slice(seen.indexOf(flush) + 1).every((wire) => wire.type !== "audio" || wire.epoch >= flush.epoch));
  assert.equal(new Set(seen.filter(isResult).map(({ id }) => id)).size, 1);
  const closed = once(ws, "close");
  send({ type: "hangup" });
  await closed;
});
