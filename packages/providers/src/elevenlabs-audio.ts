const pcm16k = { rate: 16000, mulaw: false };

export function elevenLabsAudioFormat(value: unknown) {
  if (value === undefined) return pcm16k;
  if (value === "ulaw_8000") return { rate: 8000, mulaw: true };
  if (typeof value === "string" && /^pcm_(8000|16000|22050|24000|44100|48000)$/.test(value)) {
    return { rate: Number(value.slice(4)), mulaw: false };
  }
  throw new Error("ElevenLabs 返回了不支持的音频格式");
}

type AudioFormat = ReturnType<typeof elevenLabsAudioFormat>;

function decodeMulaw(byte: number): number {
  const code = ~byte & 0xff;
  const magnitude = (((code & 0x0f) << 3) + 0x84) << ((code >> 4) & 7);
  return code & 0x80 ? 0x84 - magnitude : magnitude - 0x84;
}

function encodeMulaw(sample: number): number {
  const magnitude = Math.min(Math.abs(sample), 32635) + 0x84;
  const exponent = Math.max(0, 24 - Math.clz32(magnitude));
  const mantissa = (magnitude >> (exponent + 3)) & 0xf;
  return ~((sample < 0 ? 0x80 : 0) | (exponent << 4) | mantissa) & 0xff;
}

export function createElevenLabsAudioConverter(from: AudioFormat, to: AudioFormat) {
  const inputWidth = from.mulaw ? 1 : 2;
  const outputWidth = to.mulaw ? 1 : 2;
  let remaining = from.rate;
  let weightedSample = 0;

  return (bytes: Buffer): Buffer => {
    if (from.rate === to.rate && from.mulaw === to.mulaw) return bytes;
    const inputSamples = Math.floor(bytes.length / inputWidth);
    const outputSamples = Math.floor((inputSamples * to.rate + from.rate - remaining) / from.rate);
    const output = Buffer.allocUnsafe(outputSamples * outputWidth);
    let write = 0;

    // Weight samples by the time they cover. Carry partial output samples across packets.
    for (let offset = 0; offset + inputWidth <= bytes.length; offset += inputWidth) {
      const sample = from.mulaw ? decodeMulaw(bytes[offset]) : bytes.readInt16LE(offset);
      let duration = to.rate;
      while (duration > 0) {
        const overlap = Math.min(duration, remaining);
        weightedSample += sample * overlap;
        remaining -= overlap;
        duration -= overlap;
        if (remaining !== 0) continue;
        const converted = Math.round(weightedSample / from.rate);
        if (to.mulaw) output[write] = encodeMulaw(converted);
        else output.writeInt16LE(converted, write);
        write += outputWidth;
        remaining = from.rate;
        weightedSample = 0;
      }
    }
    return output;
  };
}
