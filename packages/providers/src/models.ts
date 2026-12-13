import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface ModelSpec {
  id: "silero-vad" | "smart-turn";
  filename: string;
  urls: string[];
  description: string;
}

export const MODEL_SPECS: Record<ModelSpec["id"], ModelSpec> = {
  "silero-vad": {
    id: "silero-vad",
    filename: "silero_vad.onnx",
    urls: [
      "https://raw.githubusercontent.com/snakers4/silero-vad/v5.1.2/src/silero_vad/data/silero_vad.onnx",
      "https://raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad.onnx",
    ],
    description: "Silero VAD v5 ONNX (16 kHz, ~2.2 MB)",
  },
  "smart-turn": {
    id: "smart-turn",
    filename: "smart-turn-v3.2-cpu.onnx",
    urls: [
      "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx",
      "https://hf-mirror.com/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx",
    ],
    description: "Pipecat Smart Turn v3.2 CPU int8 ONNX (~8.7 MB)",
  },
};

const packageRepoRoot = fileURLToPath(new URL("../../..", import.meta.url));

export function defaultModelDirs(dataDir?: string): string[] {
  const dirs: string[] = [];
  if (dataDir) dirs.push(join(dataDir, "models"));
  const envData = process.env.PA_DATA_DIR || process.env.DSH_HOME;
  if (envData) dirs.push(join(envData, "pa-voice", "models"));
  dirs.push(join(packageRepoRoot, "models"));
  dirs.push(join(homedir(), ".dsh", "pa-voice", "models"));
  return [...new Set(dirs)];
}

export function resolveModelPath(
  id: ModelSpec["id"],
  options: { explicitPath?: string; dataDir?: string } = {},
): string | undefined {
  if (options.explicitPath) {
    return existsSync(options.explicitPath) ? options.explicitPath : undefined;
  }
  const { filename } = MODEL_SPECS[id];
  for (const dir of defaultModelDirs(options.dataDir)) {
    const candidate = join(dir, filename);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export async function downloadModel(
  id: ModelSpec["id"],
  options: { destDir?: string; force?: boolean; fetchImpl?: typeof fetch; log?: (msg: string) => void } = {},
): Promise<string> {
  const spec = MODEL_SPECS[id];
  const destDir = options.destDir ?? join(packageRepoRoot, "models");
  const target = join(destDir, spec.filename);
  const log = options.log ?? (() => {});
  if (!options.force && existsSync(target)) {
    log(`${spec.id} 已存在：${target}`);
    return target;
  }
  mkdirSync(dirname(target), { recursive: true });
  const fetchImpl = options.fetchImpl ?? fetch;
  const errors: string[] = [];
  for (const url of spec.urls) {
    try {
      log(`正在下载 ${spec.description}：${url}`);
      const response = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
      if (!response.ok) {
        errors.push(`${url} -> HTTP ${response.status}`);
        continue;
      }
      const data = new Uint8Array(await response.arrayBuffer());
      if (data.byteLength < 100_000) {
        errors.push(`${url} -> 文件过小 (${data.byteLength} bytes)`);
        continue;
      }
      const temp = `${target}.tmp-${process.pid}`;
      try {
        writeFileSync(temp, data);
        renameSync(temp, target);
      } catch (err) {
        try { unlinkSync(temp); } catch { /* ignore */ }
        throw err;
      }
      log(`下载完成：${target} (${(data.byteLength / 1024 / 1024).toFixed(2)} MB)`);
      return target;
    } catch (err) {
      errors.push(`${url} -> ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`下载 ${spec.id} 失败：\n${errors.join("\n")}`);
}
