import { fail as invariantFailure } from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCallManager, createFakeDelegator, openVoiceStore } from "@pa-voice/core";
import { createFakeProvider } from "@pa-voice/providers/fake";
import { createWsTransport, loadOrCreateTokenIn } from "../src/index.ts";

export async function startDemo({ shape, port, dataDir }: {
  shape?: "tool" | "native";
  port?: number;
  dataDir?: string;
} = {}) {
  const temporary = dataDir ? undefined : mkdtempDisposableSync(join(tmpdir(), "pa-voice-demo-"));
  const directory = temporary?.path ?? join((dataDir ?? invariantFailure("Expected dataDir")), "pa-voice");
  const store = openVoiceStore(join(directory, "voice.sqlite"));
  const token = loadOrCreateTokenIn(directory);
  const provider = createFakeProvider({ shape });
  const delegator = createFakeDelegator();
  const manager = createCallManager({ store, provider, selectDelegator: () => delegator });
  const transport = createWsTransport({ token, port });
  let closing: Promise<void> | undefined;

  function close() {
    closing ??= Promise.all([manager.close(), transport.stop()]).then(() => {
      delegator.dispose();
      store.close();
      temporary?.remove();
    });
    return closing;
  }

  try {
    const { url } = await transport.start(manager.attach);
    return { url, token, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function main() {
  const shape = process.argv.slice(2).find((arg) => arg.startsWith("--shape="))?.slice("--shape=".length);
  if (shape !== undefined && shape !== "tool" && shape !== "native") {
    throw new Error("请用 --shape=tool 或 --shape=native。");
  }
  const port = process.env.PORT ? Number(process.env.PORT) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65_535)) {
    throw new Error("PORT 必须在 0 到 65535 之间。");
  }
  const demo = await startDemo({ shape, port, dataDir: process.env.PA_DATA_DIR });
  console.log(`语音演示已就绪。打开 ${demo.url}#token=${encodeURIComponent(demo.token)}`);
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    process.once(signal, () => {
      process.exitCode = code;
      void demo.close();
    });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "语音演示未能启动。");
    process.exitCode = 1;
  });
}
