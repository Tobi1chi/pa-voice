import assert from "node:assert/strict";
import { test } from "node:test";
import type { VoiceProviderEvent } from "@pa-voice/core";
import { createFakeProvider } from "../src/fake.ts";
import { createPipelineVoiceProvider } from "../src/pipeline.ts";
import { createProviderRegistry } from "../src/registry.ts";

test("ProviderRegistry supports registering, listing, creating, and unregistering adapters", () => {
  const registry = createProviderRegistry({
    fake: () => createFakeProvider(),
  });
  assert.deepEqual(registry.list(), ["fake"]);
  assert.equal(registry.has("fake"), true);

  registry.register("custom", ({ config }) => createFakeProvider({ thinkMs: Number(config.thinkMs ?? 5) }));
  assert.deepEqual(registry.list(), ["fake", "custom"]);

  const provider = registry.create("custom", { config: { thinkMs: 10 } });
  assert.equal(provider.id, "fake");

  assert.equal(registry.unregister("custom"), true);
  assert.throws(() => registry.create("custom", { config: {} }), /未注册的语音 Provider/);
});

test("createPipelineVoiceProvider composes arbitrary ASR, LLM, and TTS adapters", async () => {
  const provider = createPipelineVoiceProvider({
    id: "custom-lego",
    asr: {
      id: "mock-asr",
      async transcribe() {
        return "今天天气不错。";
      },
    },
    llm: {
      id: "mock-llm",
      async chatStream(_req, onTextDelta) {
        onTextDelta("确实挺舒服的。");
        return { text: "确实挺舒服的。", toolCalls: [] };
      },
    },
    tts: {
      id: "mock-tts",
      openStream({ onAudio }) {
        let ended = false;
        return {
          sendText() {
            onAudio(new Uint8Array([1, 2, 3, 4]));
          },
          end() {
            ended = true;
          },
          async waitDone() {
            assert.equal(ended, true);
          },
          abort() {},
        };
      },
    },
  });

  assert.equal(provider.id, "custom-lego");
  const events: VoiceProviderEvent[] = [];
  const session = await provider.connect({
    instructions: "你是语音伙伴。",
    history: [],
    onEvent: (event) => events.push(event),
  });

  session.sendText("测试一下");
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(events.some((e) => e.type === "assistant.transcript" && e.text === "确实挺舒服的。"), true);
  assert.equal(events.some((e) => e.type === "assistant.audio" && e.pcm.byteLength === 4), true);
  assert.equal(events.some((e) => e.type === "assistant.output.done" && !e.interrupted), true);
  await session.close();
});
