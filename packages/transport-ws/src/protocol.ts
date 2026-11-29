import type { AudioFrame, PeerEvent, PeerHello } from "@pa-voice/core";

export const protocolVersion = 1;
export const maxAudioBytes = 64 * 1024;
const maxControlBytes = 16 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function uint32(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

export function encodeDownlink({ epoch, outputId, seq, pcm }: AudioFrame): Uint8Array {
  const id = encoder.encode(outputId);
  const length = 10 + id.length + pcm.length;
  if (!uint32(epoch) || !uint32(seq) || id.length === 0 || id.length > 255 || pcm.length % 2 !== 0 ||
      length > maxAudioBytes) {
    throw new RangeError("无效的下行音频帧");
  }
  const result = new Uint8Array(length);
  const view = new DataView(result.buffer);
  result[0] = 2;
  view.setUint32(1, epoch, true);
  view.setUint32(5, seq, true);
  result[9] = id.length;
  result.set(id, 10);
  result.set(pcm, 10 + id.length);
  return result;
}

export function decodeDownlink(bytes: Uint8Array): AudioFrame {
  const start = 10 + bytes[9];
  if (bytes[0] !== 2 || bytes.length < 11 || bytes.length > maxAudioBytes || start === 10 ||
      start > bytes.length || (bytes.length - start) % 2 !== 0) {
    throw new RangeError("无效的下行音频帧");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    epoch: view.getUint32(1, true),
    seq: view.getUint32(5, true),
    outputId: decoder.decode(bytes.subarray(10, start)),
    pcm: bytes.subarray(start),
  };
}

export function parseControl(bytes: Uint8Array): Record<string, unknown> | undefined {
  if (bytes.length > maxControlBytes) return;
  try {
    const value = JSON.parse(decoder.decode(bytes));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Ignore invalid control frames after hello.
  }
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sampleRate(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function readHello(message: Record<string, unknown> | undefined): PeerHello | undefined {
  if (!message || message.type !== "hello" || message.v !== protocolVersion ||
      !nonempty(message.client) || !sampleRate(message.inputRate) || !sampleRate(message.outputRate) ||
      (message.resumeToken !== undefined && !nonempty(message.resumeToken))) return;
  return {
    client: message.client,
    inputRate: message.inputRate,
    outputRate: message.outputRate,
    ...(message.resumeToken === undefined ? {} : { resumeToken: message.resumeToken }),
  };
}

export function readEvent(message: Record<string, unknown> | undefined): PeerEvent | undefined {
  switch (message?.type) {
    case "playback": {
      const { epoch, outputId, playedMs, ended } = message;
      if (uint32(epoch) && nonempty(outputId) && typeof playedMs === "number" &&
          Number.isFinite(playedMs) && playedMs >= 0 && typeof ended === "boolean") {
        return { type: message.type, epoch, outputId, playedMs, ended };
      }
      break;
    }
    case "local-speech":
      if (typeof message.speaking === "boolean") return { type: message.type, speaking: message.speaking };
      break;
    case "text":
      if (nonempty(message.id) && nonempty(message.text)) return { type: message.type, id: message.id, text: message.text };
      break;
    case "mute":
      if (typeof message.muted === "boolean") return { type: message.type, muted: message.muted };
      break;
    case "task.cancel":
      if (nonempty(message.taskId)) return { type: message.type, taskId: message.taskId };
      break;
    case "interrupt":
    case "hangup":
      return { type: message.type };
  }
}
