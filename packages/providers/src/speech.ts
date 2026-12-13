import type { WebSocket } from "ws";
import {
  cleanAsrText,
  createElevenLabsTtsAdapter,
  createFunAsrAdapter,
  type AsrAdapter,
  type AudioFile,
  type TtsAdapter,
} from "./pipeline.ts";

/**
 * ASR / TTS 可替换组件。
 *
 * 和 pa-imgateway 的渠道一样：每种服务是一个按 `type` 注册的工厂，配置里写
 * `{ "type": "funasr", "url": "..." }` 这样的一段就能选用；别的插件也能往
 * 注册表里加自己的类型。语音通话的流水线和语音消息都从这里取组件。
 */

/** 配置里的一段组件声明。除 type 外的字段交给对应工厂解释。 */
export interface SpeechSpec {
  type: string;
  [key: string]: unknown;
}

/** 组件运行时需要、但不属于配置的东西。 */
export interface SpeechEnv {
  keyterms?: () => string[];
  /** TTS 输出采样率。 */
  outputRate?: 16000 | 24000;
  connectTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
}

export type SpeechFactory<T> = (options: SpeechOptions, env: SpeechEnv) => T;

export interface SpeechRegistry<T> {
  readonly kind: "ASR" | "TTS";
  /** 注册一种服务，返回注销函数。同名会覆盖内置实现。 */
  register(type: string, factory: SpeechFactory<T>): () => void;
  has(type: string): boolean;
  list(): string[];
  create(spec: SpeechSpec, env?: SpeechEnv): T;
}

export type AsrRegistry = SpeechRegistry<AsrAdapter>;
export type TtsRegistry = SpeechRegistry<TtsAdapter>;

/** 带字段校验的配置读取，报错信息直接告诉用户缺哪一项。 */
export class SpeechOptions {
  readonly kind: string;
  readonly spec: SpeechSpec;

  constructor(kind: string, spec: SpeechSpec) {
    this.kind = kind;
    this.spec = spec;
  }

  private where(key: string): string {
    return `${this.kind} ${this.spec.type} 的 ${key}`;
  }

  string(key: string): string | undefined {
    const value = this.spec[key];
    if (value === undefined || value === null) return;
    if (typeof value !== "string") throw new Error(`${this.where(key)} 应该是字符串`);
    return value.trim() || undefined;
  }

  required(key: string): string {
    const value = this.string(key);
    if (!value) throw new Error(`${this.where(key)} 没有填写`);
    return value;
  }

  number(key: string, range?: { min?: number; max?: number }): number | undefined {
    const value = this.spec[key];
    if (value === undefined || value === null) return;
    if (typeof value !== "number" || !Number.isFinite(value) ||
        (range?.min !== undefined && value < range.min) || (range?.max !== undefined && value > range.max)) {
      throw new Error(`${this.where(key)} 应该是${range ? ` ${range.min ?? "-∞"}～${range.max ?? "∞"} 之间的` : ""}数字`);
    }
    return value;
  }
}

/** 把配置值读成组件声明；不是 `{ type: "..." }` 形状就返回 undefined。 */
export function readSpeechSpec(value: unknown): SpeechSpec | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const type = (value as { type?: unknown }).type;
  if (typeof type !== "string" || !type.trim()) return;
  return { ...(value as Record<string, unknown>), type: type.trim() };
}

export function createSpeechRegistry<T>(
  kind: "ASR" | "TTS",
  initial: Record<string, SpeechFactory<T>> = {},
): SpeechRegistry<T> {
  const factories = new Map(Object.entries(initial));
  return {
    kind,
    register(type, factory) {
      if (!type.trim()) throw new Error(`${kind} 类型名不能为空`);
      factories.set(type, factory);
      return () => {
        if (factories.get(type) === factory) factories.delete(type);
      };
    },
    has: type => factories.has(type),
    list: () => [...factories.keys()],
    create(spec, env = {}) {
      const factory = factories.get(spec.type);
      if (!factory) {
        throw new Error(`未注册的 ${kind} 类型：${spec.type}（可用：${[...factories.keys()].join(", ") || "无"}）`);
      }
      return factory(new SpeechOptions(kind, spec), env);
    },
  };
}

/** ElevenLabs Scribe 的中文语言码（文档列的是 ISO-639-3 的 zho）。 */
export const DEFAULT_SCRIBE_LANGUAGE = "zho";

/**
 * ElevenLabs Scribe 识别。
 *
 * 一定要带 language_code：不带时 Scribe 自己猜语言，短句或有底噪的中文常被
 * 猜成别的语言，整段按那种语言输出（实际遇到过识别成丹麦语）。
 */
export function createElevenLabsAsrAdapter(options: {
  keyterms?: () => string[];
  apiKey: string;
  modelId?: string;
  languageCode?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): AsrAdapter {
  const {
    apiKey,
    modelId = "scribe_v2",
    languageCode = DEFAULT_SCRIBE_LANGUAGE,
    baseUrl = "https://api.elevenlabs.io",
    timeoutMs = 15_000,
    fetchImpl = fetch,
  } = options;
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/v1/speech-to-text`;

  async function send(file: Blob, name: string, raw: boolean, signal: AbortSignal): Promise<string> {
    const form = new FormData();
    form.set("file", file, name);
    form.set("model_id", modelId);
    if (modelId === "scribe_v2" && options.keyterms) {
      // Scribe bills a 20-second minimum above 100 terms. Prefer recent additions.
      const words = options.keyterms().filter(w => w.length <= 50 && w.split(/\s+/).length <= 5 && !/[<>{}\[\]\\]/.test(w));
      for (const word of words.slice(-100)) form.append("keyterms", word);
    }
    if (languageCode) form.set("language_code", languageCode);
    form.set("tag_audio_events", "false");
    if (raw) form.set("file_format", "pcm_s16le_16");
    const response = await fetchImpl(endpoint, {
      method: "POST",
      body: form,
      headers: { "xi-api-key": apiKey },
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok) throw new Error(`ElevenLabs 语音识别失败（HTTP ${response.status}）`);
    const result = await response.json() as { text?: unknown };
    return typeof result.text === "string" ? cleanAsrText(result.text) : "";
  }

  return {
    id: `elevenlabs-asr:${modelId}`,
    transcribe: (pcm, { signal }) => send(new Blob([new Uint8Array(pcm)]), "speech.pcm", true, signal),
    transcribeFile: (file: AudioFile, { signal }) => send(file.data, file.name, false, signal),
  };
}

function createQwenAsrAdapter(url: string, language: string, fetchImpl = fetch): AsrAdapter {
  const endpoint = url.replace(/\/+$/, "") + "/transcribe";
  return {
    id: "qwen-asr",
    async transcribe(pcm, { signal }) {
      // The local Qwen worker decodes an uploaded WAV. Pipeline supplies mono 16 kHz s16le.
      const header = Buffer.alloc(44);
      header.write("RIFF");
      header.writeUInt32LE(36 + pcm.byteLength, 4);
      header.write("WAVEfmt ", 8);
      header.writeUInt32LE(16, 16);
      header.writeUInt16LE(1, 20);
      header.writeUInt16LE(1, 22);
      header.writeUInt32LE(16000, 24);
      header.writeUInt32LE(32000, 28);
      header.writeUInt16LE(2, 32);
      header.writeUInt16LE(16, 34);
      header.write("data", 36);
      header.writeUInt32LE(pcm.byteLength, 40);

      const form = new FormData();
      form.set("file", new Blob([header, new Uint8Array(pcm)], { type: "audio/wav" }), "speech.wav");
      form.set("language", language);
      const response = await fetchImpl(endpoint, { method: "POST", body: form, signal });
      if (!response.ok) throw new Error(`Qwen ASR 语音识别失败（HTTP ${response.status}）`);
      const result = await response.json() as { text: string };
      return cleanAsrText(result.text);
    },
  };
}

export function createAsrRegistry(): AsrRegistry {
  return createSpeechRegistry<AsrAdapter>("ASR", {
    funasr: (o, env) => createFunAsrAdapter({ url: o.required("url"), fetchImpl: env.fetchImpl }),
    "qwen-asr": (o, env) => createQwenAsrAdapter(o.required("url"), o.string("language") ?? "Chinese", env.fetchImpl),
    elevenlabs: (o, env) => createElevenLabsAsrAdapter({
      keyterms: o.spec.useKeyterms === true ? env.keyterms : undefined,
      apiKey: o.required("apiKey"),
      modelId: o.string("modelId"),
      languageCode: o.string("languageCode"),
      baseUrl: o.string("baseUrl"),
      fetchImpl: env.fetchImpl,
    }),
  });
}

export function createTtsRegistry(): TtsRegistry {
  return createSpeechRegistry<TtsAdapter>("TTS", {
    elevenlabs: (o, env) => createElevenLabsTtsAdapter({
      apiKey: o.required("apiKey"),
      voiceId: o.required("voiceId"),
      modelId: o.string("modelId"),
      languageCode: o.string("languageCode"),
      stability: o.number("stability", { min: 0, max: 1 }),
      similarityBoost: o.number("similarity", { min: 0, max: 1 }),
      speed: o.number("speed", { min: 0.5, max: 2 }),
      baseUrl: o.string("baseUrl"),
      outputRate: env.outputRate,
      connectTimeoutMs: env.connectTimeoutMs,
      WebSocketImpl: env.WebSocketImpl,
    }),
  });
}
