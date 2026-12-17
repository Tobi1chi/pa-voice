import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import type { AudioPeer, PeerEvent } from "@pa-voice/core";
import { createWsTransport, decodeDownlink, encodeDownlink, loadOrCreateToken, protocolVersion } from "../src/index.ts";
import { acceptPeer } from "../src/peer.ts";

const hello = { type: "hello", v: protocolVersion, client: "test", inputRate: 16000, outputRate: 24000 };

function connect(url: string, origin?: string) {
  return new WebSocket(url.replace("http", "ws") + "/ws", { origin });
}

async function httpStatus(url: string, path: string, method = "GET") {
  const req = request(url, { path, method });
  const result = once(req, "response");
  req.end();
  const [response] = await result;
  response.resume();
  return response.statusCode;
}

test("serves only GET and leaves out-of-root paths inaccessible", { timeout: 3000 }, async (t) => {
  const transport = createWsTransport({ token: null });
  const { url } = await transport.start(() => {});
  t.after(() => transport.stop());
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match((page.headers.get("content-type") ?? assert.fail("Expected page.headers.get")), /^text\/html/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(await page.text(), /PA 语音/);
  const module = await fetch(url + "/lib/frames.js");
  assert.match((module.headers.get("content-type") ?? assert.fail("Expected module.headers.get")), /^text\/javascript/);
  await module.text();
  assert.equal(await httpStatus(url, "/style.css", "POST"), 405);
  assert.equal(await httpStatus(url, "/%2e%2e/%2e%2e/package.json"), 403);
  assert.equal(await httpStatus(url, "/missing.js"), 404);
});

test("token lives under the data directory and is a persistent private 32-byte value", () => {
  const directory = mkdtempSync(join(tmpdir(), "pa-voice-token-"));
  const value = loadOrCreateToken(directory);
  assert.ok(Buffer.from(value, "base64url").length === 32);
  assert.ok(value === loadOrCreateToken(directory));
  assert.equal(statSync(join(directory, "pa-voice", "token")).mode & 0o777, 0o600);
});

test("validates origin, hello shape, token, and handshake deadline", { timeout: 3000 }, async (t) => {
  let peers = 0;
  const transport = createWsTransport({ token: "fixture", helloTimeoutMs: 80, allowedOrigins: ["https://pa.example"] });
  const { url } = await transport.start(() => { peers++; });
  t.after(() => transport.stop());
  const denied = connect(url, "https://foreign.example");
  await assert.rejects(once(denied, "open"), /403/);

  for (const [message, code] of [[{ ...hello, token: "no" }, 4401], [{ ...hello, inputRate: "16000" }, 4400],
    [undefined, 4400]] as const) {
    const ws = connect(url);
    await once(ws, "open");
    const closing = once(ws, "close");
    if (message) ws.send(JSON.stringify(message));
    assert.equal((await closing)[0], code);
  }
  const allowed = connect(url, "https://pa.example");
  await once(allowed, "open");
  allowed.send(JSON.stringify({ ...hello, token: "fixture" }));
  allowed.close();
  await once(allowed, "close");
  assert.equal(peers, 1);
});

test("buffers peer events, ignores malformed messages, and closes once", { timeout: 3000 }, async (t) => {
  const transport = createWsTransport({ token: null });
  const accepted = Promise.withResolvers<AudioPeer>();
  const { url } = await transport.start((peer, info) => {
    assert.deepEqual(info, { client: "test", inputRate: 16000, outputRate: 24000, resumeToken: "prior" });
    accepted.resolve(peer);
  });
  t.after(() => transport.stop());
  const ws = connect(url, url);
  await once(ws, "open");
  ws.send(JSON.stringify({ ...hello, resumeToken: "prior" }));
  const peer = await accepted.promise;
  const control = (message: object) => ws.send(JSON.stringify(message));
  ws.send(Buffer.of(1, 5));
  ws.send(Buffer.of(2, 5, 6));
  ws.send(Buffer.alloc(65537, 1));
  ws.send("{");
  ws.send(Buffer.of(0xff), { binary: false });
  control({ type: "text", id: "oversize", text: "a".repeat(16384) });
  control({ type: "mute", muted: "true" });
  control({ type: "playback", epoch: -1, outputId: "output", playedMs: 3, ended: true });
  ws.send(Buffer.of(1, 4, 5));
  control({ type: "local-speech", speaking: true });
  control({ type: "text", id: "t1", text: "你好" });
  control({ type: "playback", epoch: 7, outputId: "output", playedMs: 12.5, ended: true });
  control({ type: "task.cancel", taskId: "task" });
  control({ type: "interrupt" });
  control({ type: "mute", muted: true });
  control({ type: "hangup" });
  ws.close();
  await once(ws, "close");
  const events: PeerEvent[] = [];
  const peerClosed = Promise.withResolvers<void>();
  peer.onEvent((event) => {
    events.push(event);
    if (event.type === "closed") peerClosed.resolve();
  });
  await peerClosed.promise;
  assert.deepEqual(events, [
    { type: "audio", pcm: Buffer.of(4, 5) },
    { type: "local-speech", speaking: true },
    { type: "text", id: "t1", text: "你好" },
    { type: "playback", epoch: 7, outputId: "output", playedMs: 12.5, ended: true },
    { type: "task.cancel", taskId: "task" },
    { type: "interrupt" },
    { type: "mute", muted: true },
    { type: "hangup" },
    { type: "closed" },
  ]);
  peer.close("结束");
  peer.sendAudio({ epoch: 0, seq: 0, outputId: "silence", pcm: Uint8Array.of(0) });
});

test("flush bypasses backpressure, purges older audio and end markers, and preserves new end ordering", () => {
  class BufferedSocket extends EventEmitter {
    readyState = WebSocket.OPEN;
    bufferedAmount = 0;
    sent: (string | Uint8Array)[] = [];
    written?: () => void;
    send(data: string | Uint8Array, written: () => void) {
      this.sent.push(data);
      this.written = written;
    }
  }
  const socket = new BufferedSocket();
  let peer!: AudioPeer;
  acceptPeer(socket as unknown as WebSocket, null, 100, (value) => { peer = value; });
  try {
    socket.emit("message", Buffer.from(JSON.stringify(hello)), false);
    peer.duck(true);
    socket.bufferedAmount = 65536;
    const pcm = new Uint8Array(64 * 1024 - 64);
    for (let seq = 0; seq < 96; seq++) peer.sendAudio({ epoch: 0, seq, outputId: "old", pcm });
    peer.send({ type: "output.end", epoch: 0, outputId: "old", totalMs: 2 });
    peer.sendAudio({ epoch: 1, seq: 5, outputId: "新", pcm: Uint8Array.of(1, 2) });
    peer.send({ type: "output.end", epoch: 1, outputId: "新", totalMs: 4 });
    peer.flush(1);
    assert.deepEqual(socket.sent.map((data) => JSON.parse(String(data))), [
      { type: "duck", on: true }, { type: "flush", epoch: 1 },
    ]);
    socket.bufferedAmount = 0;
    socket.written?.();
    assert.deepEqual(decodeDownlink(socket.sent[2] as Uint8Array),
      { epoch: 1, seq: 5, outputId: "新", pcm: Uint8Array.of(1, 2) });
    assert.deepEqual(JSON.parse(socket.sent[3] as string), { type: "output.end", epoch: 1, outputId: "新", totalMs: 4 });
    assert.equal(socket.sent.length, 4);
  } finally {
    socket.emit("close");
  }
});

test("packs downlink integers and UTF-8 lengths as specified", () => {
  const pcm = Uint8Array.of(0xff, 0x7f);
  const encoded = encodeDownlink({ epoch: 0x12345678, outputId: "话", seq: 0xfedcba98, pcm });
  assert.deepEqual([...encoded.slice(0, 10)], [2, 0x78, 0x56, 0x34, 0x12, 0x98, 0xba, 0xdc, 0xfe, 3]);
  const padded = Uint8Array.of(90, 91, ...encoded, 92);
  assert.deepEqual(decodeDownlink(padded.subarray(2, -1)), { epoch: 0x12345678, outputId: "话", seq: 0xfedcba98, pcm });
  assert.throws(() => decodeDownlink(encoded.subarray(0, -1)), RangeError);
});
