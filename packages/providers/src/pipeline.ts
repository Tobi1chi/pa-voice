import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import {
  defaultConfig,
  isBackchannel as isCoreBackchannel,
  normalizedSpeech,
  type ContextUpdate,
  type HistoryTurn,
  type VoiceConnectOptions,
  type VoiceProvider,
  type VoiceProviderSession,
} from "@pa-voice/core";
import type { HotwordStore } from "./hotwords.ts";
import { resolveModelPath } from "./models.ts";
import { createSileroOnnxScorer, SileroVad, type SileroFrameScorer, type SileroVadOptions } from "./silero-vad.ts";
import { createSmartTurnAnalyzer, type SmartTurnAnalyzer } from "./smart-turn.ts";
import type { ToolRegistry } from "./tools.ts";
import { EnergyVad, type VadEvent, type VadOptions } from "./vad.ts";

const DEFAULT_PLACEHOLDER = "已经交给后面去办了。先别猜结果，可以继续聊，办好了会告诉你。";
const MAX_TOOL_ROUNDS = 6;
/** 交给后台就算办完的工具：调完不必再问一轮 LLM。 */
const ASYNC_TOOLS = new Set(["delegate_to_pa", "cancel_task"]);
export const DEFAULT_DELEGATION_ACK = "好，我去看看，稍等一下。";
export const DEFAULT_CANCEL_ACK = "好，那这件事先不办了。";
export const DEFAULT_LLM_MODEL = "gpt-6.1-terra";
export const DEFAULT_LLM_BASE_URL = "https://api.openai.com/v1/chat/completions";
export const DEFAULT_TTS_MODEL = "eleven_v4";

/**
 * 回复会直接送进 TTS。官方 Agent 的 text_normalisation_type 是 "system_prompt"，
 * 也就是靠提示词让 LLM 写出“能直接念”的文字；自建流程要自己补上这段。
 */
export const VOICE_OUTPUT_RULES = [
  "【语音输出要求】你说的每个字都会被直接合成语音念出来，所以：",
  "- 只写要说出口的口语，不用 Markdown、标题、列表、加粗、代码块。",
  "- 不写表情符号、颜文字、波浪号，也不写括号或星号里的动作、神态、旁白描写。",
  "- 数字、日期、时间、温度、百分比、单位和符号写成中文读法，比如“46.5℃”写成“四十六点五度”，“10:30”写成“十点半”，“30%”写成“百分之三十”。",
  "- 网址、文件路径、代码和长串编号不要念出来，用一句话概括。",
  "- 想停顿就用逗号、句号或省略号。",
].join("\n");

export function isDialogueModel(modelId: string): boolean {
  return /^eleven_v[34]/.test(modelId);
}

const HARD_BOUNDARY = new Set(["。", "！", "？", "；", "!", "?", "\n"]);
const TRAILING_CLOSERS = new Set(["”", "’", "」", "』", "）", ")", "\"", "'", "】", "》"]);

/**
 * 找第一个可以切句的位置（返回切点之后的下标），没有就返回 -1。
 * 半角句点只在后面跟空白时才切，避免把“46.5”“v2.5”拆成两段；
 * 流式时缓冲区末尾的句点先不切，等下一个字到了再判断。
 */
export function findSentenceEnd(text: string, final = false): number {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    let boundary = HARD_BOUNDARY.has(ch);
    if (!boundary && ch === "…") boundary = true;
    if (!boundary && ch === ".") {
      const next = text[i + 1];
      if (next === undefined) boundary = final;
      else boundary = /\s/.test(next);
    }
    if (!boundary) continue;
    let end = i + 1;
    while (end < text.length && (HARD_BOUNDARY.has(text[end]) || text[end] === "…" || text[end] === "." || TRAILING_CLOSERS.has(text[end]))) {
      end += 1;
    }
    if (end === text.length && !final && text[end - 1] === ".") return -1;
    return end;
  }
  return -1;
}

/** 把 LLM 文字清理成适合朗读的样子：去 Markdown、表情、动作描写。转写仍保留原文。 */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\((?:https?:\/\/)?[^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*[^*\n]{1,30}\*/g, "")
    .replace(/[（(](?:笑|轻笑|微笑|叹气|小声|眨眼|歪头|点头|摇头|脸红|害羞)[^）)]{0,10}[）)]/g, "")
    .replace(/^\s{0,3}(?:#{1,6}|[-*+]|>)\s+/gm, "")
    .replace(/[*#>|]/g, "")
    .replace(/[~～]+(?=[\p{L}\p{N}])/gu, "，")
    .replace(/[~～]+/g, "")
    .replace(/\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*/gu, "")
    .replace(/[\uFE0F\u200D]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** 去掉标点、空白、大小写，只留字，用来比对。 */
export function normalizeForMatch(text: string): string {
  return cleanAsrText(text).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

const EXTRA_PIPELINE_BACKCHANNELS = ["恩", "唔", "喔", "呃", "欸", "诶", "哎", "哈", "呵", "嘿", "可以", "好吧"];
const DEFAULT_BACKCHANNEL_SET = new Set(
  [...defaultConfig.backchannels, ...EXTRA_PIPELINE_BACKCHANNELS].map(normalizedSpeech),
);

/** “嗯”“对对对”“好的”这类附和：复用 @pa-voice/core 统一判定，PA 说话时听到不打断。 */
export function isBackchannel(text: string, words: Set<string> = DEFAULT_BACKCHANNEL_SET): boolean {
  return isCoreBackchannel(cleanAsrText(text), words);
}

/** 识别出来的字大部分是 PA 刚说过的话：多半是扬声器回声。 */
export function isEcho(normalized: string, assistantNormalized: string): boolean {
  if (normalized.length < 3 || !assistantNormalized) return false;
  if (assistantNormalized.includes(normalized)) return true;
  let hits = 0;
  for (let i = 0; i + 1 < normalized.length; i += 1) {
    if (assistantNormalized.includes(normalized.slice(i, i + 2))) hits += 1;
  }
  return hits / (normalized.length - 1) >= 0.8;
}

function hasSpeakableText(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface OpenAIToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface AccumulatedToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** 一段已编码的录音（语音消息附件），格式由服务自己识别。 */
export interface AudioFile {
  data: Blob;
  name: string;
  mime: string;
}

export interface AsrAdapter {
  readonly id: string;
  /** 16 kHz 单声道 s16le PCM。 */
  transcribe(pcm: Uint8Array, ctx: { signal: AbortSignal }): Promise<string>;
  /** 能直接收音频文件的服务实现它；没实现时由调用方先解码成 PCM 再走 transcribe。 */
  transcribeFile?(file: AudioFile, ctx: { signal: AbortSignal }): Promise<string>;
}

export interface LlmAdapter {
  readonly id: string;
  chatStream(
    req: { messages: ChatMessage[]; tools: OpenAIToolDefinition[]; signal: AbortSignal },
    onTextDelta: (delta: string) => void,
  ): Promise<{ text: string; toolCalls: AccumulatedToolCall[] }>;
}

export interface TtsStream {
  sendText(segment: string): void;
  /** 立刻合成已缓冲的文字（比如第一句、或要去调工具之前）。 */
  flush?(): void;
  end(): void;
  waitDone(): Promise<void>;
  abort(): void;
}

export interface TtsAdapter {
  readonly id: string;
  openStream(ctx: {
    signal: AbortSignal;
    onAudio(pcm: Uint8Array): void;
    onError(message: string): void;
  }): TtsStream;
}

export interface PipelineProviderOptions {
  id?: string;
  asr: AsrAdapter;
  llm: LlmAdapter;
  tts: TtsAdapter;
  outputRate?: 16000 | 24000;
  hotwords?: HotwordStore;
  tools?: ToolRegistry;
  /** 委派给主 PA 时马上说的话，最好用人设的口吻写。 */
  delegationAck?: string;
  /** 取消后台事项时马上说的话。 */
  cancelAck?: string;
  /** 开口阈值下限（int16 RMS），实际阈值还会跟着背景噪声往上调。 */
  vadEnergyThreshold?: number;
  /** 句尾静音多久收句。 */
  vadHangoverMs?: number;
  /** 有声部分少于这个就不送识别。 */
  vadMinSpeechMs?: number;
  /** 其余能量 VAD 细节，见 vad.ts。 */
  vad?: VadOptions;
  /**
   * 语音端点检测模式：
   * - `"silero"`：强制使用 Silero VAD v5 ONNX；
   * - `"auto"`：找到 Silero ONNX 模型时自动启用 Silero VAD（+ Smart Turn），否则回退到能量 VAD；
   * - `"energy"`：使用纯能量 VAD。
   * 省略时：若传入了 Silero/Smart Turn 相关配置则走 Silero，否则默认 `"energy"` 保持同步兼容。
   */
  vadMode?: "auto" | "silero" | "energy";
  /** Silero VAD v5 ONNX 模型路径（可选，默认自动查找 <dataDir>/models/silero_vad.onnx 或仓库 models/）。 */
  sileroModelPath?: string;
  /** 自定义 Silero 帧评分器（主要用于单测或自定义后端）。 */
  sileroScorer?: SileroFrameScorer;
  /** Silero VAD 开口概率阈值，默认 0.5。 */
  vadThreshold?: number;
  /** 其余 Silero VAD 细节，见 silero-vad.ts。 */
  sileroVad?: SileroVadOptions;
  /** 是否启用 Pipecat Smart Turn v3 语义收句，或直接传入自定义 SmartTurnAnalyzer。 */
  smartTurn?: boolean | SmartTurnAnalyzer;
  /** Smart Turn v3 ONNX 模型路径（可选，默认自动查找 smart-turn-v3.2-cpu.onnx）。 */
  smartTurnModelPath?: string;
  /** Smart Turn 完结概率阈值，默认 0.5。 */
  smartTurnThreshold?: number;
  /** Smart Turn 触发检测的静音时长（ms），默认 256。 */
  smartTurnSilenceMs?: number;
  /** Smart Turn 判未说完时最长继续等待的静音时长（ms），默认 2500。 */
  smartTurnMaxSilenceMs?: number;
  /** 用于解析默认模型目录 <dataDir>/models。 */
  dataDir?: string;
  /** 自定义附和词表（通常透传自 core 的 timing.backchannels）。 */
  backchannels?: string[];
  /** 可选插话分类器钩子（可接入小模型替代词表分类）。 */
  bargeInClassifier?: (ctx: { text: string; assistantText: string }) => "interrupt" | "ignore" | Promise<"interrupt" | "ignore">;
  /**
   * PA 在说话或在想的时候，听到声音先不打断，截一小段送识别，
   * 认出真有内容才打断（默认开）。关掉就退回“一听到声音就打断”。
   */
  asrBargeIn?: boolean;
  /** 攒够多少毫秒音频做一次打断前的识别（含句首预留），默认 700。 */
  bargeInProbeMs?: number;
  log?: (level: "info" | "warn" | "error", message: string) => void;
  now?: () => number;
}

function buildToolDefinitions(tools?: ToolRegistry): OpenAIToolDefinition[] {
  const defs: OpenAIToolDefinition[] = [
    {
      type: "function",
      function: {
        name: "delegate_to_pa",
        description: "当用户需要查询外部信息、操作电脑、处理日程或邮件、或者需要认真思考办理的事项时调用，把任务交给后台主助理。",
        parameters: {
          type: "object",
          properties: {
            task: { type: "string", description: "用户要求办理的具体事项" },
            amends: { type: "string", description: "如果是补充或修改刚才的请求，填写简短说明" },
          },
          required: ["task"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "cancel_task",
        description: "当用户明确要求取消或放弃正在办理的后台事项时调用。",
        parameters: {
          type: "object",
          properties: {
            hint: { type: "string", description: "用户想取消哪件事" },
            delegation_id: { type: "string", description: "可选，目标任务 ID" },
          },
        },
      },
    },
  ];

  for (const tool of tools?.list() ?? []) {
    defs.push({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters ?? { type: "object", properties: {} },
      },
    });
  }
  return defs;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export function createFunAsrAdapter(options: {
  url: string;
  fetchImpl?: typeof fetch;
}): AsrAdapter {
  const { url, fetchImpl = fetch } = options;
  const endpoint = `${url.replace(/\/+$/, "")}/asr`;
  return {
    id: "funasr",
    async transcribe(pcm, { signal }) {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(pcm),
        signal,
      });
      if (!response.ok) {
        throw new Error(`FunASR 识别失败（HTTP ${response.status}）`);
      }
      const payload = (await response.json()) as { text?: unknown; transcript?: unknown };
      const text = typeof payload.text === "string"
        ? payload.text
        : typeof payload.transcript === "string"
          ? payload.transcript
          : "";
      return cleanAsrText(text);
    },
  };
}

/** FunASR 偶尔吐出 [noise]、<|zh|> 这类标记，不是用户说的话，去掉。 */
export function cleanAsrText(text: string): string {
  return text
    .replace(/<\|[^|>]*\|>/g, "")
    .replace(/\[(?:noise|laughter|music|unk|silence|breath|cough)\]/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function createOpenAiLlmAdapter(options: {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  reasoningEffort?: string;
  fetchImpl?: typeof fetch;
}): LlmAdapter {
  const {
    apiKey,
    baseUrl = DEFAULT_LLM_BASE_URL,
    model = DEFAULT_LLM_MODEL,
    // gpt-5/6 系列在 /v1/chat/completions 里带 tools 时只接受 "none"，
    // 不传或传 low/medium 都会 400（gpt-6.1-terra 实测）。语音也正好要最低延迟。
    reasoningEffort = /^gpt-[56]/i.test(model) ? "none" : undefined,
    fetchImpl = fetch,
  } = options;

  return {
    id: `openai-compat:${model}`,
    async chatStream({ messages, tools, signal }, onTextDelta) {
      const response = await fetchImpl(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          stream: true,
          messages,
          tools,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        }),
        signal,
      });
      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw new Error(`LLM 请求失败（HTTP ${response.status}）：${errText.slice(0, 200)}`);
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error("LLM 响应缺少可读流");

      const decoder = new TextDecoder();
      let sseBuffer = "";
      let roundText = "";
      const toolCallMap = new Map<number, AccumulatedToolCall>();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });

        let newlineIndex = sseBuffer.indexOf("\n");
        while (newlineIndex !== -1) {
          const rawLine = sseBuffer.slice(0, newlineIndex).replace(/\r$/, "");
          sseBuffer = sseBuffer.slice(newlineIndex + 1);
          newlineIndex = sseBuffer.indexOf("\n");

          if (!rawLine.startsWith("data:")) continue;
          const dataStr = rawLine.slice(5).trim();
          if (!dataStr || dataStr === "[DONE]") continue;

          let chunk: {
            choices?: Array<{
              delta?: {
                content?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
          };
          try {
            chunk = JSON.parse(dataStr) as typeof chunk;
          } catch {
            continue;
          }

          const delta = chunk.choices?.[0]?.delta;
          if (!delta) continue;

          if (typeof delta.content === "string" && delta.content.length > 0) {
            roundText += delta.content;
            onTextDelta(delta.content);
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = typeof tc.index === "number" ? tc.index : 0;
              const existing = toolCallMap.get(idx) ?? {
                id: tc.id || randomUUID(),
                name: "",
                arguments: "",
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.name += tc.function.name;
              if (tc.function?.arguments) existing.arguments += tc.function.arguments;
              toolCallMap.set(idx, existing);
            }
          }
        }
      }

      const toolCalls = [...toolCallMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, item]) => item)
        .filter((item) => item.name.length > 0);

      return { text: roundText, toolCalls };
    },
  };
}

/**
 * ElevenLabs 流式 TTS。
 *
 * - `eleven_v3*` / `eleven_v4*`（官方语音 Agent 用的就是 `eleven_v4`）只能走
 *   text-to-dialogue WebSocket；旧的 text-to-speech stream-input 会直接拒绝。
 * - `eleven_flash_v2_5` 等旧模型继续走 text-to-speech stream-input。
 * - 默认值对齐官方 Agent：`eleven_v4`、`language_code=zh`、stability 0.38、similarity 0.8。
 *   不给语言码时，克隆音色读中文容易带口音、声调发飘。
 */
export function createElevenLabsTtsAdapter(options: {
  apiKey: string;
  voiceId: string;
  modelId?: string;
  languageCode?: string;
  outputRate?: 16000 | 24000;
  stability?: number;
  similarityBoost?: number;
  speed?: number;
  baseUrl?: string;
  connectTimeoutMs?: number;
  keepAliveMs?: number;
  WebSocketImpl?: typeof WebSocket;
}): TtsAdapter {
  const {
    apiKey,
    voiceId,
    modelId = DEFAULT_TTS_MODEL,
    languageCode = "zh",
    outputRate = 24000,
    stability = 0.38,
    similarityBoost = 0.8,
    speed,
    baseUrl = "wss://api.elevenlabs.io",
    connectTimeoutMs = 10_000,
    keepAliveMs = 10_000,
    WebSocketImpl = WebSocket,
  } = options;
  const dialogue = isDialogueModel(modelId);
  // 旧端点只有 v2.5 系列认 language_code，其它模型带上会报错。
  const sendLanguage = Boolean(languageCode) && (dialogue || /_v2_5$/.test(modelId));

  return {
    id: `elevenlabs-tts:${modelId}`,
    openStream({ signal, onAudio, onError }) {
      const base = baseUrl.replace(/\/+$/, "");
      const query = new URLSearchParams({ model_id: modelId, output_format: `pcm_${outputRate}` });
      if (sendLanguage) query.set("language_code", languageCode);
      const target = dialogue
        ? `${base}/v1/text-to-dialogue/stream-input?${query}`
        : `${base}/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream-input?${query}`;
      const ws = new WebSocketImpl(target, { headers: { "xi-api-key": apiKey } });

      let isOpen = false;
      let finished = false;
      let leftover: Buffer = Buffer.alloc(0);
      let keepAliveTimer: NodeJS.Timeout | undefined;
      const CHUNK_BYTES = 3840;
      const pendingPayloads: string[] = [];
      const done = Promise.withResolvers<void>();

      const emitChunked = (chunk: Buffer, flushAll = false) => {
        if (chunk.length > 0) leftover = Buffer.concat([leftover, chunk]);
        let offset = 0;
        for (; offset + CHUNK_BYTES <= leftover.length; offset += CHUNK_BYTES) {
          onAudio(new Uint8Array(leftover.subarray(offset, offset + CHUNK_BYTES)));
        }
        leftover = leftover.subarray(offset);
        if (flushAll && leftover.length >= 2) {
          const evenLen = leftover.length - (leftover.length % 2);
          if (evenLen > 0) onAudio(new Uint8Array(leftover.subarray(0, evenLen)));
          leftover = Buffer.alloc(0);
        }
      };

      const timer = setTimeout(() => {
        if (!isOpen && !finished) {
          ws.terminate();
          done.resolve();
        }
      }, connectTimeoutMs);

      function cleanup(): void {
        clearTimeout(timer);
        clearInterval(keepAliveTimer);
        keepAliveTimer = undefined;
        if (!finished) {
          finished = true;
          done.resolve();
        }
      }

      function send(message: Record<string, unknown>): void {
        if (signal.aborted || finished) return;
        const payload = JSON.stringify(message);
        if (isOpen && ws.readyState === WebSocket.OPEN) ws.send(payload);
        else pendingPayloads.push(payload);
      }

      const onAbort = () => {
        ws.terminate();
        cleanup();
      };
      signal.addEventListener("abort", onAbort, { once: true });

      ws.on("open", () => {
        if (signal.aborted || finished) {
          ws.terminate();
          cleanup();
          return;
        }
        isOpen = true;
        clearTimeout(timer);
        if (dialogue) {
          ws.send(JSON.stringify({
            voices: [voiceId],
            voice_settings: { stability, similarity: similarityBoost },
            xi_api_key: apiKey,
          }));
        } else {
          ws.send(JSON.stringify({
            text: " ",
            voice_settings: {
              stability,
              similarity_boost: similarityBoost,
              ...(speed === undefined ? {} : { speed }),
            },
            xi_api_key: apiKey,
          }));
        }
        for (const payload of pendingPayloads.splice(0)) {
          ws.send(payload);
        }
        // 工具调用、多轮 LLM 期间可能好几秒不发字，服务端 20 秒没消息就断。
        keepAliveTimer = setInterval(() => {
          if (finished || ws.readyState !== WebSocket.OPEN) return;
          ws.send(JSON.stringify(dialogue ? { keep_alive: true } : { text: " " }));
        }, keepAliveMs);
        keepAliveTimer.unref?.();
      });

      ws.on("message", (rawData) => {
        if (signal.aborted || finished) return;
        let payload: { audio?: unknown; isFinal?: unknown; is_final?: unknown; error?: unknown; message?: unknown };
        try {
          payload = JSON.parse(typeof rawData === "string" ? rawData : rawData.toString("utf8")) as typeof payload;
        } catch {
          return;
        }
        if (typeof payload.error === "string" && payload.error) {
          onError(typeof payload.message === "string" && payload.message ? payload.message : payload.error);
        }
        if (typeof payload.audio === "string" && payload.audio.length > 0) {
          emitChunked(Buffer.from(payload.audio, "base64"), false);
        }
        if (payload.isFinal === true || payload.is_final === true) {
          emitChunked(Buffer.alloc(0), true);
          cleanup();
          ws.close();
        }
      });

      ws.on("unexpected-response", (_request, response) => {
        let body = "";
        response.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
        response.on("end", () => {
          if (!signal.aborted && !finished) {
            onError(`ElevenLabs TTS 连接被拒（HTTP ${response.statusCode}）：${body.slice(0, 200)}`);
          }
          ws.terminate();
          cleanup();
        });
      });

      ws.on("error", (err) => {
        if (!signal.aborted && !finished) onError(err.message);
        cleanup();
      });

      ws.on("close", () => {
        signal.removeEventListener("abort", onAbort);
        if (!signal.aborted) emitChunked(Buffer.alloc(0), true);
        cleanup();
      });

      return {
        sendText(segment) {
          if (!segment) return;
          if (dialogue) {
            // 中文句子直接拼接；英文结尾补个空格，避免和下一句粘连。
            const text = /[\x21-\x7e]$/.test(segment) ? `${segment} ` : segment;
            send({ inputs: [{ text, voice_id: voiceId }] });
          } else {
            send({ text: `${segment} `, try_trigger_generation: true });
          }
        },
        flush() {
          send(dialogue ? { flush: true } : { text: " ", flush: true });
        },
        end() {
          send(dialogue ? { close_socket: true } : { text: "" });
        },
        waitDone: () => done.promise,
        abort() {
          ws.terminate();
          cleanup();
        },
      };
    },
  };
}

export function createPipelineVoiceProvider(options: PipelineProviderOptions): VoiceProvider {
  const {
    id = "pipeline",
    asr,
    llm,
    tts,
    outputRate = 24000,
    hotwords,
    tools,
    delegationAck = DEFAULT_DELEGATION_ACK,
    cancelAck = DEFAULT_CANCEL_ACK,
    vadEnergyThreshold,
    vadHangoverMs,
    vadMinSpeechMs,
    vad: vadOptions,
    vadMode,
    sileroModelPath,
    sileroScorer,
    vadThreshold,
    sileroVad: sileroVadOptions,
    smartTurn,
    smartTurnModelPath,
    smartTurnThreshold,
    smartTurnSilenceMs,
    smartTurnMaxSilenceMs,
    dataDir,
    backchannels,
    bargeInClassifier,
    asrBargeIn = true,
    bargeInProbeMs = 700,
    log = () => {},
    now = () => Date.now(),
  } = options;

  const backchannelWords = backchannels
    ? new Set(backchannels.map(normalizedSpeech).filter(Boolean))
    : DEFAULT_BACKCHANNEL_SET;

  return {
    id,
    capabilities: {
      duplex: "turn-based",
      delegation: "tool",
      bargeIn: "server-vad",
      speak: "paraphrase",
      silentContext: true,
      resume: "seed",
      inputRate: 16000,
      outputRate,
    },
    async connect(connectOptions: VoiceConnectOptions): Promise<VoiceProviderSession> {
      const { instructions, history, onEvent, signal } = connectOptions;
      const resumeId = connectOptions.resumeId ?? randomUUID();
      const closed = Promise.withResolvers<void>();

      let requested = false;
      let muted = false;

      // 解析 VAD（Silero VAD v5 + 可选 Smart Turn v3；未配置或模型缺失时按策略降级到 EnergyVad）
      const wantsNeural = vadMode === "silero"
        || vadMode === "auto"
        || (vadMode === undefined && Boolean(
          sileroScorer || sileroModelPath || sileroVadOptions || vadThreshold !== undefined
          || smartTurn || smartTurnModelPath || smartTurnThreshold !== undefined,
        ));

      let sileroVad: SileroVad | undefined;
      let ownedSileroScorer: SileroFrameScorer | undefined;
      let ownedSmartTurn: SmartTurnAnalyzer | undefined;
      let energyVad: EnergyVad | undefined;

      if (wantsNeural) {
        let activeSmartTurn: SmartTurnAnalyzer | undefined;
        if (smartTurn && typeof smartTurn === "object") {
          activeSmartTurn = smartTurn;
        } else if (smartTurn !== false) {
          const stPath = resolveModelPath("smart-turn", { explicitPath: smartTurnModelPath, dataDir });
          if (stPath) {
            try {
              activeSmartTurn = await createSmartTurnAnalyzer({
                modelPath: stPath,
                threshold: smartTurnThreshold,
              });
              ownedSmartTurn = activeSmartTurn;
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              if (smartTurnModelPath) throw new Error(`加载 Smart Turn 模型失败：${message}`);
              log("warn", `Smart Turn 模型加载失败，已降级为静音收句：${message}`);
            }
          } else if (smartTurnModelPath) {
            throw new Error(`找不到 Smart Turn 模型文件：${smartTurnModelPath}`);
          }
        }

        let activeScorer = sileroScorer;
        if (!activeScorer) {
          const modelPath = resolveModelPath("silero-vad", { explicitPath: sileroModelPath, dataDir });
          if (modelPath) {
            try {
              activeScorer = await createSileroOnnxScorer({ modelPath });
              ownedSileroScorer = activeScorer;
            } catch (error) {
              await ownedSmartTurn?.close?.();
              ownedSmartTurn = undefined;
              const message = error instanceof Error ? error.message : String(error);
              if (vadMode === "silero" || sileroModelPath) {
                throw new Error(`加载 Silero VAD 模型失败：${message}`);
              }
              log("warn", `Silero VAD 加载失败，已自动降级到能量 VAD：${message}`);
            }
          } else if (vadMode === "silero" || sileroModelPath) {
            await ownedSmartTurn?.close?.();
            ownedSmartTurn = undefined;
            throw new Error(
              sileroModelPath
                ? `找不到 Silero VAD 模型文件：${sileroModelPath}`
                : "未找到 Silero VAD 模型（silero_vad.onnx），请先运行 npm run download-models 或配置 sileroModelPath。",
            );
          }
        }

        if (activeScorer) {
          sileroVad = new SileroVad(activeScorer, {
            bargeInStartMs: asrBargeIn ? (sileroVadOptions?.startMs ?? 96) : undefined,
            ...sileroVadOptions,
            ...(vadThreshold === undefined ? {} : { threshold: vadThreshold }),
            ...(vadHangoverMs === undefined ? {} : { hangoverMs: vadHangoverMs }),
            ...(vadMinSpeechMs === undefined ? {} : { minSpeechMs: vadMinSpeechMs }),
            ...(smartTurnSilenceMs === undefined ? {} : { smartTurnSilenceMs }),
            ...(smartTurnMaxSilenceMs === undefined ? {} : { maxIncompleteSilenceMs: smartTurnMaxSilenceMs }),
            ...(activeSmartTurn ? { smartTurn: activeSmartTurn } : {}),
          });
          log("info", activeSmartTurn ? "语音端点检测：Silero VAD v5 + Smart Turn v3" : "语音端点检测：Silero VAD v5");
        } else {
          await ownedSmartTurn?.close?.();
          ownedSmartTurn = undefined;
          log("info", "语音端点检测：未找到 Silero 模型，已降级为能量 VAD");
        }
      }

      if (!sileroVad) {
        energyVad = new EnergyVad({
          // 有 ASR 二次确认时，短口令也交给识别。只靠能量时仍使用较长的开口门槛。
          bargeInStartMs: asrBargeIn ? (vadOptions?.startMs ?? 100) : undefined,
          ...vadOptions,
          ...(vadEnergyThreshold === undefined ? {} : { minStartRms: vadEnergyThreshold }),
          ...(vadHangoverMs === undefined ? {} : { hangoverMs: vadHangoverMs }),
          ...(vadMinSpeechMs === undefined ? {} : { minSpeechMs: vadMinSpeechMs }),
        });
      }

      const vadCurrentMs = () => (sileroVad ? sileroVad.currentMs : energyVad!.currentMs);
      const vadHasMinimumSpeech = () => (sileroVad ? sileroVad.hasMinimumSpeech : energyVad!.hasMinimumSpeech);
      const vadCurrentAudio = () => (sileroVad ? sileroVad.currentAudio() : energyVad!.currentAudio());
      const vadReset = () => {
        if (sileroVad) sileroVad.reset();
        else energyVad!.reset();
      };

      let vadGeneration = 0;
      let vadQueue: Promise<void> = Promise.resolve();
      let speechStartMs = 0;
      /** 当前这句话：gated 表示开口时 PA 正忙，要等识别结果才决定打不打断。 */
      let utterance: { id: number; gated: boolean; confirmed: boolean; probing: boolean; probes: number; startMs: number } | undefined;
      let utteranceSeq = 0;
      /** 按 outputId 维护 PA 最近播出的文字，支持被打断后回填真实听到的内容以准确识别回声。 */
      const pastAssistantEntries: Array<{ outputId: string; text: string }> = [];
      // 估计 PA 的声音在用户那边播到什么时候（TTS 比实时快，音频会在浏览器里排队）。
      let playbackUntilMs = 0;
      let turnCounter = 0;

      interface OutputRecord {
        outputId: string;
        userMessage: ChatMessage;
        assistantMessage?: ChatMessage;
        committed: boolean;
        interrupted: boolean;
      }
      const outputRecords = new Map<string, OutputRecord>();

      let activeAbort: AbortController | undefined;
      let activeTtsStream: TtsStream | undefined;
      let activeOutputId: string | undefined;
      let activeOutputText = "";
      let turnQueue: Promise<void> = Promise.resolve();
      let recognitionQueue: Promise<void> = Promise.resolve();
      const asrLifetime = new AbortController();
      const fragments: string[] = [];
      let recognizing = 0;

      const conversationMessages: ChatMessage[] = history.slice(-20).map((turn: HistoryTurn) => ({
        role: turn.role,
        content: turn.text,
      }));
      const injectedNotes: string[] = [];

      function trimConversationMessages(): void {
        while (conversationMessages.length > 40) conversationMessages.shift();
      }

      function upsertPastAssistant(outputId: string, text: string): void {
        const existing = pastAssistantEntries.find((entry) => entry.outputId === outputId);
        if (existing) {
          existing.text = text;
        } else {
          pastAssistantEntries.push({ outputId, text });
          while (pastAssistantEntries.length > 12) pastAssistantEntries.shift();
        }
      }

      function recentAssistantText(): string {
        return `${pastAssistantEntries.map((entry) => entry.text).join("")}${activeOutputText}`.slice(-300);
      }

      function rememberOutputRecord(record: OutputRecord): void {
        outputRecords.set(record.outputId, record);
        while (outputRecords.size > 24) {
          const oldest = outputRecords.keys().next().value;
          if (oldest !== undefined) outputRecords.delete(oldest);
        }
      }

      function buildSystemPrompt(): string {
        const parts = [instructions, VOICE_OUTPUT_RULES];
        const words = hotwords?.list() ?? [];
        if (words.length > 0) parts.push(`【当前语音识别热词】${words.join("、")}`);
        if (injectedNotes.length > 0) parts.push(`【最新上下文补充】\n${injectedNotes.join("\n")}`);
        return parts.join("\n\n");
      }

      function ensureOutputStarted(userMessage: ChatMessage, injectId?: string): string {
        if (activeOutputId) return activeOutputId;
        activeOutputId = randomUUID();
        activeOutputText = "";
        rememberOutputRecord({
          outputId: activeOutputId,
          userMessage,
          committed: false,
          interrupted: false,
        });
        onEvent({ type: "assistant.output.started", outputId: activeOutputId, injectId });
        return activeOutputId;
      }

      function finishOutput(interrupted: boolean, hangUp = false): void {
        if (!activeOutputId) return;
        const outputId = activeOutputId;
        const generated = activeOutputText;
        activeOutputId = undefined;
        activeOutputText = "";
        const record = outputRecords.get(outputId);
        if (!record?.interrupted) {
          upsertPastAssistant(outputId, generated);
        }
        onEvent({ type: "assistant.output.done", outputId, interrupted, ...(hangUp && { hangUp: true as const }) });
      }

      async function executeToolCall(call: AccumulatedToolCall, turnSignal: AbortSignal): Promise<string> {
        const args = parseJsonObject(call.arguments);
        if (call.name === "delegate_to_pa") {
          const task = typeof args.task === "string" ? args.task : "";
          const amends = typeof args.amends === "string" ? args.amends : undefined;
          onEvent({ type: "delegation.requested", delegationId: call.id, task, amends });
          return DEFAULT_PLACEHOLDER;
        }
        if (call.name === "cancel_task") {
          const hint = typeof args.hint === "string" ? args.hint : undefined;
          const delegationId = typeof args.delegation_id === "string" ? args.delegation_id : undefined;
          onEvent({ type: "delegation.cancel", delegationId, hint });
          return "已通知后台取消该事项，请简短告知用户。";
        }
        if (tools?.has(call.name)) {
          try {
            return await tools.execute(call.name, args, { signal: turnSignal });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return `执行失败（${message}），如有需要可转交后台主助理处理。`;
          }
        }
        return `未注册工具 ${call.name}，请改用 delegate_to_pa 交给后台主助理处理。`;
      }

      async function runTurn(userPrompt: string, injectId?: string, background?: string): Promise<void> {
        if (requested) return;
        const abort = new AbortController();
        activeAbort = abort;
        const turnSignal = abort.signal;
        const userMessage: ChatMessage = { role: "user", content: userPrompt };

        const branch = connectOptions.branch;
        const workingMessages: ChatMessage[] = branch ? [] : [
          { role: "system", content: buildSystemPrompt() },
          ...conversationMessages,
          userMessage,
        ];

        let sentenceBuffer = "";
        let spokenSegments = 0;
        let roundHadSpeech = false;
        let ttsUsed = false;
        let ttsEnded = false;
        let ttsFailed = false;
        let hangUp = false;
        let turnOutputId: string | undefined;
        const toolDefs = branch ? [] : buildToolDefinitions(tools);

        // 一开轮就把 TTS 连上：连接、鉴权和 LLM 思考同时进行，第一句字到了直接合成。
        // 这一轮如果最后没说话，finally 里会把它关掉。
        const ttsStream = tts.openStream({
          signal: turnSignal,
          onAudio: (pcm) => {
            if (!turnSignal.aborted && !requested && turnOutputId) {
              const t = now();
              playbackUntilMs = Math.max(playbackUntilMs, t) + pcm.byteLength / (2 * outputRate / 1000);
              onEvent({ type: "assistant.audio", outputId: turnOutputId, pcm });
            }
          },
          onError: (message) => {
            ttsFailed = true;
            if (!turnSignal.aborted && !requested) {
              onEvent({ type: "error", code: "tts_ws_error", message, fatal: false });
            }
          },
        });
        activeTtsStream = ttsStream;

        const speak = (raw: string) => {
          const segment = cleanForSpeech(raw);
          if (!segment || !hasSpeakableText(segment)) return;
          turnOutputId = ensureOutputStarted(userMessage, injectId);
          ttsStream.sendText(segment);
          ttsUsed = true;
          roundHadSpeech = true;
          spokenSegments += 1;
          // 第一句马上出声，后面的交给服务端按自己的节奏攒句，语调更连贯。
          if (spokenSegments === 1) ttsStream.flush?.();
        };

        /** 不经过 LLM 的固定说法（比如委派时的应答）：字幕和语音一起出。 */
        const speakCanned = (text: string) => {
          turnOutputId = ensureOutputStarted(userMessage, injectId);
          activeOutputText += text;
          onEvent({ type: "assistant.transcript", outputId: turnOutputId, text: activeOutputText });
          speak(text);
        };

        const flushSentences = (forceAll: boolean) => {
          while (sentenceBuffer.length > 0) {
            const end = findSentenceEnd(sentenceBuffer, forceAll);
            if (end > 0) {
              const segment = sentenceBuffer.slice(0, end);
              sentenceBuffer = sentenceBuffer.slice(end);
              speak(segment);
              continue;
            }
            if (forceAll) {
              const tail = sentenceBuffer;
              sentenceBuffer = "";
              speak(tail);
            }
            break;
          }
        };

        const completeTurn = async () => {
          flushSentences(true);
          if (ttsUsed) {
            ttsEnded = true;
            ttsStream.end();
            await ttsStream.waitDone();
          }
          if (!turnSignal.aborted && !requested) {
            const record = turnOutputId ? outputRecords.get(turnOutputId) : undefined;
            if (record) {
              if (!record.committed) {
                conversationMessages.push(record.userMessage);
                record.committed = true;
              }
              if (!record.interrupted && activeOutputText.trim()) {
                if (record.assistantMessage) {
                  record.assistantMessage.content = activeOutputText;
                } else {
                  record.assistantMessage = { role: "assistant", content: activeOutputText };
                  const idx = conversationMessages.indexOf(record.userMessage);
                  if (idx >= 0) conversationMessages.splice(idx + 1, 0, record.assistantMessage);
                  else conversationMessages.push(record.assistantMessage);
                }
              }
              trimConversationMessages();
            } else {
              conversationMessages.push(userMessage);
              if (activeOutputText.trim()) {
                conversationMessages.push({ role: "assistant", content: activeOutputText });
              }
              trimConversationMessages();
            }
            finishOutput(false, hangUp && !ttsFailed);
          }
        };

        const emit = (delta: string) => {
          if (turnSignal.aborted || requested) return;
          const outputId = ensureOutputStarted(userMessage, injectId);
          turnOutputId = outputId;
          activeOutputText += delta;
          onEvent({ type: "assistant.transcript", outputId, text: activeOutputText });
          sentenceBuffer += delta;
          flushSentences(false);
        };
        try {
          if (branch) {
            if (background) emit(background);
            else {
              const prompt = [...injectedNotes.splice(0), userPrompt].join("\n");
              const result = await branch.reply(prompt, emit, turnSignal);
              hangUp = !!result?.hangUp && !injectId;
              if (hangUp && !spokenSegments && !hasSpeakableText(cleanForSpeech(sentenceBuffer))) emit("再见。");
            }
            if (!turnSignal.aborted && !requested) await completeTurn();
            return;
          }
          for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
            if (turnSignal.aborted || requested) return;

            const result = await llm.chatStream(
              { messages: workingMessages, tools: toolDefs, signal: turnSignal },
              emit,
            );

            if (turnSignal.aborted || requested) return;

            if (result.toolCalls.length > 0) {
              // 工具前说的那句（“好，我看看”）先念出来，别等工具跑完。
              flushSentences(true);
              if (roundHadSpeech) ttsStream.flush?.();
              const spokeThisRound = roundHadSpeech;
              roundHadSpeech = false;
              workingMessages.push({
                role: "assistant",
                content: result.text || null,
                tool_calls: result.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: "function",
                  function: { name: tc.name, arguments: tc.arguments },
                })),
              });
              for (const tc of result.toolCalls) {
                if (turnSignal.aborted || requested) return;
                const toolResult = await executeToolCall(tc, turnSignal);
                workingMessages.push({ role: "tool", tool_call_id: tc.id, content: toolResult });
              }
              if (turnSignal.aborted || requested) return;

              // 只有委派/取消这类“交出去就完”的工具：不用再问一轮 LLM，
              // 当场答应一声就结束这一轮，结果之后由主 PA 回来再播。
              if (result.toolCalls.every((tc) => ASYNC_TOOLS.has(tc.name))) {
                if (!spokeThisRound) {
                  const cancelOnly = result.toolCalls.every((tc) => tc.name === "cancel_task");
                  speakCanned(cancelOnly ? cancelAck : delegationAck);
                }
                await completeTurn();
                return;
              }
              continue;
            }

            await completeTurn();
            return;
          }
        } catch (error) {
          if (turnSignal.aborted || requested) return;
          const message = error instanceof Error ? error.message : String(error);
          onEvent({ type: "error", code: "turn_error", message, fatal: false });
          finishOutput(true);
        } finally {
          if (!ttsEnded) ttsStream.abort();
          if (activeTtsStream === ttsStream) activeTtsStream = undefined;
          if (activeAbort === abort) activeAbort = undefined;
        }
      }

      function flushSpeech() {
        if (!fragments.length || recognizing || utterance || requested) return;
        enqueue(async () => {
          if (!fragments.length || recognizing || utterance || requested) return;
          await runTurn(fragments.splice(0).join("\n"));
        });
      }

      /** 真的开口了：停掉 PA，告诉上层用户在说话。 */
      function beginUserSpeech(atMs: number): void {
        if (activeAbort || activeOutputId) session.interrupt();
        playbackUntilMs = 0;
        speechStartMs = atMs;
        onEvent({ type: "user.speech.started", atMs });
      }

      async function classifyBargeIn(rawText: string): Promise<"interrupt" | "ignore"> {
        const cleaned = cleanAsrText(rawText);
        const text = normalizeForMatch(cleaned);
        if (!text) return "ignore";
        const assistantText = recentAssistantText();
        if (isEcho(text, normalizeForMatch(assistantText))) return "ignore";
        if (bargeInClassifier) {
          try {
            return await bargeInClassifier({ text: cleaned, assistantText });
          } catch {
            // 分类器出错时退回默认词表判定
          }
        }
        // 这段音频是在 PA 忙时收到的，识别结果晚到也按附和处理。
        if (isBackchannel(cleaned, backchannelWords)) return "ignore";
        return "interrupt";
      }

      /** PA 忙的时候，这句话攒够一段就先识别一次，认出真内容就打断。 */
      function probe(current: NonNullable<typeof utterance>): void {
        current.probing = true;
        current.probes += 1;
        const audio = vadCurrentAudio();
        asr.transcribe(audio, { signal: AbortSignal.timeout(4000) })
          .then(async (text) => {
            if (requested || utterance !== current || current.confirmed) return;
            if ((await classifyBargeIn(text)) === "interrupt") {
              if (requested || utterance !== current || current.confirmed) return;
              current.confirmed = true;
              beginUserSpeech(current.startMs);
            }
          })
          .catch(() => {})
          .finally(() => {
            current.probing = false;
          });
      }

      // Start ASR immediately; commit final transcripts in capture order, independently of TTS cancellation.
      function recognize(pcm: Buffer, startMs: number, stopMs: number, gated: boolean) {
        recognizing++;
        const result = asr.transcribe(pcm, { signal: AbortSignal.any([asrLifetime.signal, AbortSignal.timeout(8000)]) })
          .then(text => ({ text }), error => ({ error }));
        recognitionQueue = recognitionQueue.then(async () => {
          const value = await result;
          if (requested) return;
          if ("error" in value) throw value.error;
          const text = hotwords?.correct(value.text) ?? value.text;
          if (!text.trim()) return;
          if (gated) {
            if (await classifyBargeIn(text) === "ignore" || requested) return;
            if (!utterance || (utterance.gated && !utterance.confirmed)) {
              beginUserSpeech(startMs);
              onEvent({ type: "user.speech.stopped", atMs: stopMs });
            }
          }
          fragments.push(text);
          onEvent({ type: "user.transcript", itemId: `u-${++turnCounter}`, text, final: true, startMs, endMs: stopMs });
        }).catch(error => {
          if (!requested) onEvent({ type: "error", code: "asr_error", message: String(error), fatal: false });
        }).finally(() => {
          recognizing--;
          flushSpeech();
        });
      }

      function enqueue(fn: () => Promise<void>): void {
        turnQueue = turnQueue.then(fn, fn);
      }

      function handleVadEvents(events: VadEvent[], t: number, busy: boolean): void {
        for (const event of events) {
          if (event.type === "start") {
            utteranceSeq += 1;
            utterance = { id: utteranceSeq, gated: asrBargeIn && busy, confirmed: false, probing: false, probes: 0, startMs: t };
            if (!utterance.gated) beginUserSpeech(t);
            continue;
          }
          const current = utterance;
          utterance = undefined;
          if (!current || !current.gated || current.confirmed) {
            const startMs = current?.startMs ?? speechStartMs;
            onEvent({ type: "user.speech.stopped", atMs: t });
            if (event.accepted) recognize(event.pcm, startMs, t, false);
          } else if (event.accepted) {
            recognize(event.pcm, current.startMs, t, true);
          }
          flushSpeech();
        }
        const current = utterance;
        if (current?.gated && !current.confirmed && !current.probing && current.probes < 4 &&
            vadHasMinimumSpeech() && vadCurrentMs() >= bargeInProbeMs * (current.probes + 1)) {
          probe(current);
        }
      }

      const session: VoiceProviderSession = {
        hasPendingSpeech: () => !!utterance || recognizing > 0 || fragments.length > 0,
        get resumeId() {
          return resumeId;
        },
        sendAudio(pcm) {
          if (muted || requested || pcm.byteLength === 0) return;
          if (energyVad) {
            const t = now();
            // PA 还在出声（或刚停 300 ms 内）时，VAD 用更严的开口标准，少把回声当成人声。
            const assistantPlaying = Boolean(activeOutputId) || t < playbackUntilMs + 300;
            // PA 在说或在想：先不打断，等识别结果。
            const busy = assistantPlaying || Boolean(activeAbort);
            handleVadEvents(energyVad.push(pcm, assistantPlaying), t, busy);
            return;
          }
          const chunk = Uint8Array.from(pcm);
          const generation = vadGeneration;
          vadQueue = vadQueue.then(async () => {
            if (muted || requested || generation !== vadGeneration || !sileroVad) return;
            const t = now();
            const assistantPlaying = Boolean(activeOutputId) || t < playbackUntilMs + 300;
            const busy = assistantPlaying || Boolean(activeAbort);
            const events = await sileroVad.push(chunk, assistantPlaying);
            if (muted || requested || generation !== vadGeneration) return;
            handleVadEvents(events, t, busy);
          }).catch((error) => {
            if (!requested) {
              const message = error instanceof Error ? error.message : String(error);
              onEvent({ type: "error", code: "vad_error", message, fatal: false });
            }
          });
        },
        speakBackground(text) {
          if (!requested) enqueue(() => runTurn("", undefined, text));
        },
        sendText(text) {
          if (requested || !text.trim()) return;
          enqueue(() => runTurn(text.trim()));
        },
        inject(update: ContextUpdate) {
          if (requested) return Promise.reject(new Error("实时语音连接已关闭"));
          if (update.mode === "speak") {
            enqueue(() => runTurn(`【后台任务播报】请用你自己的口吻自然简洁地把下面结果告诉用户：${update.text}`, update.id));
          } else {
            injectedNotes.push(update.text);
            if (injectedNotes.length > 10) injectedNotes.shift();
          }
          return Promise.resolve();
        },
        interrupt() {
          if (activeAbort) {
            activeAbort.abort();
            activeAbort = undefined;
          }
          if (activeTtsStream) {
            activeTtsStream.abort();
            activeTtsStream = undefined;
          }
          playbackUntilMs = 0;
          finishOutput(true);
        },
        syncAssistantOutput(outputId, heardText, interrupted) {
          const record = outputRecords.get(outputId);
          if (!record) return;
          upsertPastAssistant(outputId, heardText);
          if (!interrupted) return;
          record.interrupted = true;
          if (!record.committed) {
            conversationMessages.push(record.userMessage);
            record.committed = true;
          }
          const trimmed = heardText.trim();
          if (trimmed) {
            const content = `${trimmed}（说到这里被打断）`;
            if (record.assistantMessage) {
              record.assistantMessage.content = content;
            } else {
              record.assistantMessage = { role: "assistant", content };
              const idx = conversationMessages.indexOf(record.userMessage);
              if (idx >= 0) conversationMessages.splice(idx + 1, 0, record.assistantMessage);
              else conversationMessages.push(record.assistantMessage);
            }
          } else if (record.assistantMessage) {
            const idx = conversationMessages.indexOf(record.assistantMessage);
            if (idx >= 0) conversationMessages.splice(idx, 1);
            record.assistantMessage = undefined;
          }
          trimConversationMessages();
        },
        setMuted(value) {
          muted = value;
          if (muted) {
            vadGeneration += 1;
            const current = utterance;
            vadReset();
            utterance = undefined;
            flushSpeech();
            if (current && (!current.gated || current.confirmed)) {
              onEvent({ type: "user.speech.stopped", atMs: now() });
            }
          }
        },
        close() {
          if (requested) return closed.promise;
          requested = true;
          asrLifetime.abort();
          vadGeneration += 1;
          signal?.removeEventListener("abort", abortListener);
          session.interrupt();
          onEvent({ type: "closed", reason: "requested" });
          void vadQueue.finally(async () => {
            await ownedSileroScorer?.close?.().catch(() => {});
            await ownedSmartTurn?.close?.().catch(() => {});
            closed.resolve();
          });
          return closed.promise;
        },
      };

      const abortListener = () => void session.close();
      signal?.addEventListener("abort", abortListener, { once: true });
      onEvent({ type: "ready", resumeId });
      return session;
    },
  };
}
