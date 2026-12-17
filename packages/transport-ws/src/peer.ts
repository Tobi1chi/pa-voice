import { fail as invariantFailure } from "node:assert/strict";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocket } from "ws";
import type { RawData } from "ws";
import type { AudioPeer, PeerEvent, PeerHello } from "@pa-voice/core";
import { encodeDownlink, maxAudioBytes, parseControl, readEvent, readHello } from "./protocol.ts";

const socketWatermark = 64 * 1024;
const queueLimit = 16 * 1024 * 1024;

function matchesToken(expected: string, value: unknown): boolean {
  if (typeof value !== "string") return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(value);
  const candidate = Buffer.alloc(left.length);
  right.copy(candidate);
  return timingSafeEqual(left, candidate) && left.length === right.length;
}

export function acceptPeer(
  ws: WebSocket,
  token: string | null,
  helloTimeoutMs: number,
  onPeer: (peer: AudioPeer, hello: PeerHello) => void,
  authorize?: (token: string, hello: PeerHello) => PeerHello | undefined,
): void {
  let accepted = false;
  let closing = false;
  let listener: ((event: PeerEvent) => void) | undefined;
  const pending: PeerEvent[] = [];
  let queue: { epoch: number; data: string | Uint8Array }[] = [];
  let queuedBytes = 0;
  let epoch = 0;
  let missedPongs = 0;

  const helloTimer = setTimeout(() => close(4400, "等待握手超时"), helloTimeoutMs);
  const heartbeat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (missedPongs >= 2) {
      ws.terminate();
      return;
    }
    missedPongs++;
    ws.ping();
  }, 15_000);

  function emit(event: PeerEvent) {
    if (listener) listener(event);
    else pending.push(event);
  }

  function close(code: number, reason: string) {
    if (closing) return;
    closing = true;
    queue = [];
    queuedBytes = 0;
    ws.close(code, Buffer.byteLength(reason) <= 123 ? reason : "");
  }

  function send(data: string | Uint8Array) {
    if (!closing && ws.readyState === WebSocket.OPEN) {
      ws.send(data, (error) => {
        if (!error) drain();
      });
    }
  }

  function drain() {
    if (closing || ws.readyState !== WebSocket.OPEN) return;
    while (queue.length && ws.bufferedAmount < socketWatermark) {
      const { data } = (queue.shift() ?? invariantFailure("Expected queue.shift"));
      queuedBytes -= Buffer.byteLength(data);
      send(data);
    }
  }

  function enqueue(atEpoch: number, data: string | Uint8Array) {
    if (closing || ws.readyState !== WebSocket.OPEN || atEpoch < epoch) return;
    queuedBytes += Buffer.byteLength(data);
    if (queuedBytes > queueLimit) {
      close(1013, "播放连接过慢，请重连");
      return;
    }
    queue.push({ epoch: atEpoch, data });
    drain();
  }

  const peer: AudioPeer = {
    id: randomUUID(),
    sendAudio(frame) {
      if (!closing && ws.readyState === WebSocket.OPEN && frame.epoch >= epoch) {
        enqueue(frame.epoch, encodeDownlink(frame));
      }
    },
    flush(nextEpoch) {
      if (nextEpoch < epoch || closing) return;
      epoch = nextEpoch;
      queue = queue.filter((entry) => entry.epoch >= epoch);
      queuedBytes = queue.reduce((sum, { data }) => sum + Buffer.byteLength(data), 0);
      send(JSON.stringify({ type: "flush", epoch }));
      drain();
    },
    duck(on) {
      send(JSON.stringify({ type: "duck", on }));
    },
    send(message) {
      const data = JSON.stringify(message);
      if (message.type === "output.end") enqueue(message.epoch, data);
      else send(data);
    },
    onEvent(callback) {
      listener = callback;
      while (pending.length) listener((pending.shift() ?? invariantFailure("Expected pending.shift")));
    },
    close(reason) {
      close(1000, reason);
    },
  };

  function message(data: RawData, binary: boolean) {
    if (closing) return;
    // The WebSocket's default binaryType is nodebuffer.
    const bytes = data as Buffer;
    if (!accepted) {
      const control = binary ? undefined : parseControl(bytes);
      const hello = readHello(control);
      if (!hello || !control || (control.token !== undefined && typeof control.token !== "string")) {
        close(4400, "握手格式有误");
        return;
      }
      const authorized = typeof control.token === "string" ? authorize?.(control.token, hello) : undefined;
      if (token !== null && !matchesToken(token, control.token) && !authorized) {
        close(4401, "访问口令有误");
        return;
      }
      accepted = true;
      clearTimeout(helloTimer);
      onPeer(peer, authorized ?? hello);
      return;
    }
    if (binary) {
      if (bytes.length > 0 && bytes.length <= maxAudioBytes && bytes[0] === 1 && bytes.length % 2 === 1) {
        emit({ type: "audio", pcm: bytes.subarray(1) });
      }
      return;
    }
    const event = readEvent(parseControl(bytes));
    if (event) emit(event);
  }

  ws.on("message", message);
  ws.on("pong", () => { missedPongs = 0; });
  ws.on("error", () => ws.terminate());
  ws.once("close", () => {
    clearTimeout(helloTimer);
    clearInterval(heartbeat);
    closing = true;
    queue = [];
    queuedBytes = 0;
    if (accepted) emit({ type: "closed" });
  });
}
