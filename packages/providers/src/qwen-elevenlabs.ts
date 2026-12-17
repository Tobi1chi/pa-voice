import type { VoiceProvider } from "@pa-voice/core";
import type { WebSocket } from "ws";
import type { HotwordStore } from "./hotwords.ts";
import {
  createElevenLabsTtsAdapter,
  createFunAsrAdapter,
  createOpenAiLlmAdapter,
  createPipelineVoiceProvider,
} from "./pipeline.ts";
import type { SileroFrameScorer, SileroVadOptions } from "./silero-vad.ts";
import type { SmartTurnAnalyzer } from "./smart-turn.ts";
import type { ToolRegistry } from "./tools.ts";

export interface QwenElevenLabsOptions {
  llmApiKey: string;
  /** 默认 OpenAI Chat Completions；任何 OpenAI 兼容接口都行（比如百炼的 Qwen）。 */
  llmBaseUrl?: string;
  /** 默认 gpt-6.1-terra。 */
  llmModel?: string;
  funasrUrl: string;
  elevenlabsApiKey: string;
  elevenlabsVoiceId: string;
  /** 默认 eleven_v4（和官方 Agent 一致）；要更低延迟可以用 eleven_v4_turbo。 */
  elevenlabsModelId?: string;
  /** 默认 "zh"。 */
  elevenlabsLanguageCode?: string;
  elevenlabsStability?: number;
  elevenlabsSimilarity?: number;
  elevenlabsBaseUrl?: string;
  outputRate?: 16000 | 24000;
  /** 委派时马上说的话，比如“好呀，人家这就去看看。” */
  delegationAck?: string;
  cancelAck?: string;
  hotwords?: HotwordStore;
  tools?: ToolRegistry;
  vadMode?: "auto" | "silero" | "energy";
  sileroModelPath?: string;
  sileroScorer?: SileroFrameScorer;
  vadThreshold?: number;
  sileroVad?: SileroVadOptions;
  smartTurn?: boolean | SmartTurnAnalyzer;
  smartTurnModelPath?: string;
  smartTurnThreshold?: number;
  smartTurnSilenceMs?: number;
  smartTurnMaxSilenceMs?: number;
  dataDir?: string;
  backchannels?: string[];
  bargeInClassifier?: (ctx: { text: string; assistantText: string }) => "interrupt" | "ignore" | Promise<"interrupt" | "ignore">;
  vadEnergyThreshold?: number;
  vadHangoverMs?: number;
  vadMinSpeechMs?: number;
  connectTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  log?: (level: "info" | "warn" | "error", message: string) => void;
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
      languageCode: options.elevenlabsLanguageCode,
      stability: options.elevenlabsStability,
      similarityBoost: options.elevenlabsSimilarity,
      outputRate: options.outputRate,
      baseUrl: options.elevenlabsBaseUrl,
      connectTimeoutMs: options.connectTimeoutMs,
      WebSocketImpl: options.WebSocketImpl,
    }),
    outputRate: options.outputRate,
    delegationAck: options.delegationAck,
    cancelAck: options.cancelAck,
    hotwords: options.hotwords,
    tools: options.tools,
    vadMode: options.vadMode,
    sileroModelPath: options.sileroModelPath,
    sileroScorer: options.sileroScorer,
    vadThreshold: options.vadThreshold,
    sileroVad: options.sileroVad,
    smartTurn: options.smartTurn,
    smartTurnModelPath: options.smartTurnModelPath,
    smartTurnThreshold: options.smartTurnThreshold,
    smartTurnSilenceMs: options.smartTurnSilenceMs,
    smartTurnMaxSilenceMs: options.smartTurnMaxSilenceMs,
    dataDir: options.dataDir,
    backchannels: options.backchannels,
    bargeInClassifier: options.bargeInClassifier,
    vadEnergyThreshold: options.vadEnergyThreshold,
    vadHangoverMs: options.vadHangoverMs,
    vadMinSpeechMs: options.vadMinSpeechMs,
    log: options.log,
    now: options.now,
  });
}
