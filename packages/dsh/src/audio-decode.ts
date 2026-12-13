import { spawn } from "node:child_process";

/** 最长收 10 分钟的语音消息（16 kHz 单声道 s16le）。 */
const MAX_PCM_BYTES = 16_000 * 2 * 600;

/**
 * 用 ffmpeg 把任意格式的录音解成 16 kHz 单声道 s16le PCM，给只认 PCM 的
 * ASR（比如 FunASR）转写语音消息。
 */
export function decodeToPcm16k(path: string, signal: AbortSignal, ffmpeg = "ffmpeg"): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      "-i", path, "-f", "s16le", "-ar", "16000", "-ac", "1", "pipe:1",
    ], { stdio: ["ignore", "pipe", "pipe"], signal });
    const chunks: Buffer[] = [];
    let size = 0;
    let errors = "";
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_PCM_BYTES) {
        child.kill();
        reject(new Error("语音消息太长，超过 10 分钟"));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-500); });
    child.on("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "ENOENT" ? new Error("转写语音消息需要先安装 ffmpeg") : error);
    });
    child.on("close", code => {
      if (code === 0) resolve(new Uint8Array(Buffer.concat(chunks)));
      else reject(new Error(`无法解码语音消息${errors.trim() ? `：${errors.trim()}` : ""}`));
    });
  });
}
