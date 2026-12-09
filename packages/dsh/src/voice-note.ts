import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cleanForSpeech, createElevenLabsTtsAdapter } from "@pa-voice/providers/pipeline";

export async function voiceNote(directory: string, text: string, options: Parameters<typeof createElevenLabsTtsAdapter>[0], signal?: AbortSignal) {
  const speech = cleanForSpeech(text);
  if (!speech || speech.length > 1000) throw new Error("语音正文须为 1 到 1000 个字符");
  const outputRate = options.outputRate ?? 24000;
  const timeout = AbortSignal.timeout(20_000);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  abort.throwIfAborted();
  const chunks: Uint8Array[] = [];
  let failed = false;
  const stream = createElevenLabsTtsAdapter({ ...options, outputRate }).openStream({
    signal: abort,
    onAudio: pcm => chunks.push(pcm),
    onError: () => { failed = true; },
  });
  try {
    stream.sendText(speech);
    stream.end();
    await stream.waitDone();
    abort.throwIfAborted();
    if (failed || !chunks.length) throw new Error("语音合成失败");
  } finally {
    stream.abort();
  }

  const pcm = Buffer.concat(chunks);
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(outputRate, 24);
  header.writeUInt32LE(outputRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  const out = join(directory, "voice-notes");
  await mkdir(out, { recursive: true, mode: 0o700 });
  const path = join(out, `${randomUUID()}.wav`);
  await writeFile(path, Buffer.concat([header, pcm]), { mode: 0o600 });
  return { kind: "voice" as const, path, mime: "audio/wav", name: "语音消息.wav", transcript: speech };
}
