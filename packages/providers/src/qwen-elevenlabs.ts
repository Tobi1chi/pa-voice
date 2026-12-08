import type { VoiceProvider } from "@pa-voice/core";
import { WebSocket } from "ws";
import type { HotwordStore } from "./hotwords.ts";
import {
  createElevenLabsTtsAdapter,
  createFunAsrAdapter,
  createOpenAiLlmAdapter,
  createPipelineVoiceProvider,
} from "./pipeline.ts";
import type { ToolRegistry } from "./tools.ts";

export interface QwenElevenLabsOptions {
  llmApiKey: string;
  llmBaseUrl?: string;
  llmModel?: string;
  funasrUrl: string;
  elevenlabsApiKey: string;
  elevenlabsVoiceId: string;
  elevenlabsModelId?: string;
  elevenlabsBaseUrl?: string;
  hotwords?: HotwordStore;
  tools?: ToolRegistry;
  vadEnergyThreshold?: number;
  vadHangoverMs?: number;
  vadMinSpeechMs?: number;
  connectTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  now?: () => number;
}

export function createQwenElevenLabsProvider(options: QwenElevenLabsOptions): VoiceProvider {
  return createPipelineVoiceProvider({
    id: "qwen-elevenlabs",
    asr: createFunAsrAdapter({ url: options.funasrUrl, fetchImpl: options.fetchImpl }),
    llm: createOpenAiLlmAdapter({
      apiKey: options.llmApiKey,
      baseUrl: options.llmBaseUrl,
      model: options.llmModel,
      fetchImpl: options.fetchImpl,
    }),
    tts: createElevenLabsTtsAdapter({
      apiKey: options.elevenlabsApiKey,
      voiceId: options.elevenlabsVoiceId,
      modelId: options.elevenlabsModelId,
      baseUrl: options.elevenlabsBaseUrl,
      connectTimeoutMs: options.connectTimeoutMs,
      WebSocketImpl: options.WebSocketImpl,
    }),
    hotwords: options.hotwords,
    tools: options.tools,
    vadEnergyThreshold: options.vadEnergyThreshold,
    vadHangoverMs: options.vadHangoverMs,
    vadMinSpeechMs: options.vadMinSpeechMs,
    now: options.now,
  });
}
