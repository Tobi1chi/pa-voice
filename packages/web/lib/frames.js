const maxFrameBytes = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function encodeUplink(pcm) {
  if (pcm.byteLength % 2 || pcm.byteLength + 1 > maxFrameBytes) {
    throw new RangeError("无效的上行音频帧");
  }
  const frame = new Uint8Array(pcm.byteLength + 1);
  frame[0] = 1;
  frame.set(pcm, 1);
  return frame;
}

export function decodeDownlink(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const start = 10 + bytes[9];
  if (bytes[0] !== 2 || bytes.length < 11 || bytes.length > maxFrameBytes || start === 10 ||
      start > bytes.length || (bytes.length - start) % 2) return null;
  let outputId;
  try {
    outputId = utf8.decode(bytes.subarray(10, start));
  } catch {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    epoch: view.getUint32(1, true),
    seq: view.getUint32(5, true),
    outputId,
    pcm: bytes.subarray(start),
  };
}
