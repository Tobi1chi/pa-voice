import assert from "node:assert/strict";
import { test } from "node:test";
import type { AsrAdapter } from "../src/pipeline.ts";
import {
  createAsrRegistry,
  createElevenLabsAsrAdapter,
  createTtsRegistry,
  DEFAULT_SCRIBE_LANGUAGE,
  readSpeechSpec,
} from "../src/speech.ts";

function capture() {
  const calls: { url: string; form: FormData }[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), form: (init ?? assert.fail("Expected init")).body as FormData });
    return Response.json({ text: " 你好 " });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test("readSpeechSpec needs an object with a type", () => {
  assert.deepEqual(readSpeechSpec({ type: " funasr ", url: "http://x" }), { type: "funasr", url: "http://x" });
  assert.equal(readSpeechSpec({ url: "http://x" }), undefined);
  assert.equal(readSpeechSpec("funasr"), undefined);
  assert.equal(readSpeechSpec([{ type: "funasr" }]), undefined);
});

test("registries build built-in components and explain bad config", () => {
  const asr = createAsrRegistry();
  const tts = createTtsRegistry();
  assert.deepEqual(asr.list().sort(), ["elevenlabs", "funasr", "qwen-asr"]);
  assert.deepEqual(tts.list(), ["elevenlabs"]);
  assert.equal(asr.create({ type: "funasr", url: "http://127.0.0.1:10095" }).id, "funasr");
  assert.equal(tts.create({ type: "elevenlabs", apiKey: "k", voiceId: "v" }).id, "elevenlabs-tts:eleven_v4");
  assert.throws(() => asr.create({ type: "whisper" }), /未注册的 ASR 类型：whisper（可用：funasr, qwen-asr, elevenlabs）/);
  assert.throws(() => asr.create({ type: "funasr" }), /ASR funasr 的 url 没有填写/);
  assert.throws(() => tts.create({ type: "elevenlabs", apiKey: "k", voiceId: "v", stability: 3 }), /stability 应该是 0～1 之间的数字/);
});

test("other plugins can register and remove their own components", async () => {
  const asr = createAsrRegistry();
  const custom: AsrAdapter = { id: "mine", transcribe: async () => "custom" };
  const off = asr.register("mine", o => ({ ...custom, id: `mine:${o.string("model") ?? "default"}` }));
  assert.equal(asr.create({ type: "mine", model: "m1" }).id, "mine:m1");
  assert.equal(await asr.create({ type: "mine" }).transcribe(new Uint8Array(), { signal: AbortSignal.timeout(100) }), "custom");
  off();
  assert.equal(asr.has("mine"), false);
});

test("ElevenLabs Scribe always pins the language so Chinese is not guessed as something else", async () => {
  const { calls, fetchImpl } = capture();
  const adapter = createElevenLabsAsrAdapter({ apiKey: "k", fetchImpl });
  const signal = AbortSignal.timeout(1000);

  assert.equal(await adapter.transcribe(new Uint8Array(3200), { signal }), "你好");
  assert.equal(calls[0].url, "https://api.elevenlabs.io/v1/speech-to-text");
  assert.equal(calls[0].form.get("model_id"), "scribe_v2");
  assert.equal(calls[0].form.get("language_code"), DEFAULT_SCRIBE_LANGUAGE);
  assert.equal(DEFAULT_SCRIBE_LANGUAGE, "zho");
  assert.equal(calls[0].form.get("tag_audio_events"), "false");
  assert.equal(calls[0].form.get("file_format"), "pcm_s16le_16");

  await (adapter.transcribeFile ?? assert.fail("Expected adapter.transcribeFile")).bind(adapter)({ data: new Blob(["ogg"]), name: "voice.ogg", mime: "audio/ogg" }, { signal });
  assert.equal(calls[1].form.get("language_code"), "zho");
  assert.equal(calls[1].form.get("file_format"), null, "encoded files are sniffed by the service");
  assert.equal((calls[1].form.get("file") as File).name, "voice.ogg");

  const english = createAsrRegistry().create({ type: "elevenlabs", apiKey: "k", languageCode: "eng" }, { fetchImpl });
  await english.transcribe(new Uint8Array(2), { signal });
  assert.equal(calls[2].form.get("language_code"), "eng");
});

test("ElevenLabs Scribe reports HTTP failures", async () => {
  const fetchImpl = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
  const adapter = createElevenLabsAsrAdapter({ apiKey: "bad", fetchImpl });
  await assert.rejects(adapter.transcribe(new Uint8Array(2), { signal: AbortSignal.timeout(1000) }), /HTTP 401/);
});
