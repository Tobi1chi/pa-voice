import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import type { TtsAdapter } from "@pa-voice/providers/pipeline";
import type { SpeechOptions } from "@pa-voice/providers/speech";
import * as plugin from "../src/plugin.ts";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

function wav(seconds: number, rate = 16000): Buffer {
  const pcm = Buffer.alloc(seconds * rate * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function setup(t: test.TestContext, config: unknown) {
  const data = mkdtempDisposableSync(join(tmpdir(), "pa-voice-speech-"));
  const write = (value: unknown) => writeFileSync(join(data.path, "config.json"), JSON.stringify(value), { mode: 0o600 });
  write(config);
  const ctx = new Context();
  // An unconfigured seeduplex keeps the test from starting a call listener.
  const installed = await ctx.plugin(plugin, { dataDir: data.path, provider: "seeduplex" });
  t.after(async () => { await installed.dispose(); data.remove(); });
  return { ctx, dir: data.path, write, voice: (ctx.get("paVoice") ?? assert.fail("Expected ctx.get")), transcriber: (ctx.get("paTranscriber") ?? assert.fail("Expected ctx.get")) };
}

test("voice notes use whichever ASR and TTS components the config names", async (t) => {
  const { voice, transcriber, dir } = await setup(t, {
    seeduplex: {},
    voiceNotes: { asr: { type: "test-asr", model: "m" }, tts: { type: "test-tts" } },
  });
  let ttsRate: number | undefined;
  voice.asr.register("test-asr", (o: SpeechOptions) => ({
    id: "test-asr",
    transcribe: async () => "pcm",
    transcribeFile: async file => ` ${o.string("model")}:${file.name}:${await file.data.text()} `,
  }));
  voice.tts.register("test-tts", (_o, env): TtsAdapter => {
    ttsRate = env.outputRate;
    return {
      id: "test-tts",
      openStream({ onAudio }) {
        return {
          sendText: () => onAudio(new Uint8Array(480)),
          end() {},
          waitDone: async () => {},
          abort() {},
        };
      },
    };
  });

  const note = join(dir, "note.ogg");
  writeFileSync(note, "ogg-bytes");
  assert.equal(await transcriber.transcribe({ path: note, mime: "audio/ogg", name: "note.ogg" }), "m:note.ogg:ogg-bytes");

  const made = await voice.synthesizeNote("好的，我记下了。");
  assert.equal(ttsRate, 24000);
  const file = readFileSync(made.path);
  assert.equal(file.toString("ascii", 0, 4), "RIFF");
  assert.equal(file.readUInt32LE(24), 24000);
  assert.equal(file.length, 44 + 480);
});

test("a PCM-only ASR gets voice notes decoded to 16 kHz first", { skip: !hasFfmpeg && "ffmpeg not installed" }, async (t) => {
  const { voice, transcriber, dir } = await setup(t, { seeduplex: {}, voiceNotes: { asr: { type: "pcm-only" } } });
  let bytes = 0;
  voice.asr.register("pcm-only", () => ({
    id: "pcm-only",
    async transcribe(pcm) { bytes = pcm.byteLength; return "听到了"; },
  }));
  const note = join(dir, "note.wav");
  writeFileSync(note, wav(1, 8000));
  assert.equal(await transcriber.transcribe({ path: note, mime: "audio/wav" }), "听到了");
  assert.equal(bytes, 16000 * 2);
});

test("old configs keep transcribing with ElevenLabs Scribe, now pinned to Chinese", async (t) => {
  const { voice, transcriber, dir, write } = await setup(t, {
    seeduplex: {},
    qwenElevenlabs: { elevenlabsApiKey: "legacy-key", elevenlabsVoiceId: "voice" },
  });
  const seen: Record<string, unknown>[] = [];
  const builtIn = voice.asr;
  const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
    const form = (init ?? assert.fail("Expected init")).body as FormData;
    seen.push({ language: form.get("language_code") });
    return Response.json({ text: "你好" });
  }) as typeof fetch;
  const { createElevenLabsAsrAdapter } = await import("@pa-voice/providers/speech");
  builtIn.register("elevenlabs", o => {
    seen.push({ apiKey: o.string("apiKey") });
    return createElevenLabsAsrAdapter({ apiKey: o.required("apiKey"), languageCode: o.string("languageCode"), fetchImpl });
  });
  const note = join(dir, "note.ogg");
  writeFileSync(note, "x");
  assert.equal(await transcriber.transcribe({ path: note, mime: "audio/ogg" }), "你好");
  assert.deepEqual(seen, [{ apiKey: "legacy-key" }, { language: "zho" }]);

  // Nothing configured at all: no transcript rather than an error.
  write({ seeduplex: {} });
  const previous = process.env.ELEVENLABS_API_KEY;
  delete process.env.ELEVENLABS_API_KEY;
  t.after(() => { if (previous !== undefined) process.env.ELEVENLABS_API_KEY = previous; });
  assert.equal(await transcriber.transcribe({ path: note, mime: "audio/ogg" }), undefined);
  await assert.rejects(voice.synthesizeNote("你好"), /尚未配置语音消息的 TTS/);
});

test("the pipeline provider builds ASR and TTS from the pipeline section", async (t) => {
  const data = mkdtempDisposableSync(join(tmpdir(), "pa-voice-speech-"));
  const start = async (pipeline: unknown) => {
    writeFileSync(join(data.path, "config.json"), JSON.stringify({ pipeline }), { mode: 0o600 });
    const ctx = new Context();
    const installed = await ctx.plugin(plugin, { dataDir: data.path, provider: "pipeline", port: 0 });
    const warnings = () => ctx.logger.buffer
      .filter(({ name, type }) => name === "pa-voice" && type === "warn")
      .map(({ args }) => String(args[0]));
    const deadline = Date.now() + 3000;
    while (!ctx.get("paVoice")?.url && !warnings().length && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const result = { url: ctx.get("paVoice")?.url, warnings: warnings() };
    await installed.dispose();
    return result;
  };
  t.after(() => data.remove());
  const tts = { type: "elevenlabs", apiKey: "k", voiceId: "v" };

  const bad = await start({ asr: { type: "whisper" }, tts, llm: { apiKey: "x" } });
  assert.equal(bad.url, undefined);
  assert.match(bad.warnings.join("\n"), /未注册的 ASR 类型：whisper/);

  const missing = await start({ asr: { type: "funasr" }, tts, llm: { apiKey: "x" } });
  assert.match(missing.warnings.join("\n"), /ASR funasr 的 url 没有填写/);

  const ok = await start({ asr: { type: "funasr", url: "http://127.0.0.1:1" }, tts, llm: { apiKey: "x" } });
  assert.deepEqual(ok.warnings, []);
  assert.ok(ok.url);
});
