import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type {
  ContextUpdate,
  HistoryTurn,
  VoiceConnectOptions,
  VoiceProvider,
  VoiceProviderSession,
} from "@pa-voice/core";
import type { HotwordStore } from "./hotwords.ts";
import type { ToolRegistry } from "./tools.ts";

const DEFAULT_PLACEHOLDER = "已经交给后面去办了。先别猜结果，可以继续聊，办好了会告诉你。";
const MAX_TOOL_ROUNDS = 6;
const SENTENCE_SPLIT_RE = /^(.*?[。！？；.!?\n]+)(.*)$/s;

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

export interface AsrAdapter {
  readonly id: string;
  transcribe(pcm: Uint8Array, ctx: { signal: AbortSignal }): Promise<string>;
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
  hotwords?: HotwordStore;
  tools?: ToolRegistry;
  vadEnergyThreshold?: number;
  vadHangoverMs?: number;
  vadMinSpeechMs?: number;
  now?: () => number;
}

function computeRms(pcm: Uint8Array): number {
  const sampleCount = Math.floor(pcm.byteLength / 2);
  if (sampleCount === 0) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * 2, true);
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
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
      return text.trim();
    },
  };
}

export function createOpenAiLlmAdapter(options: {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}): LlmAdapter {
  const {
    apiKey,
    baseUrl = "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
    model = "qwen-plus",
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
        body: JSON.stringify({ model, stream: true, messages, tools }),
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

export function createElevenLabsTtsAdapter(options: {
  apiKey: string;
  voiceId: string;
  modelId?: string;
  baseUrl?: string;
  connectTimeoutMs?: number;
  WebSocketImpl?: typeof WebSocket;
}): TtsAdapter {
  const {
    apiKey,
    voiceId,
    modelId = "eleven_flash_v2_5",
    baseUrl = "wss://api.elevenlabs.io",
    connectTimeoutMs = 10_000,
    WebSocketImpl = WebSocket,
  } = options;

  return {
    id: `elevenlabs-tts:${modelId}`,
    openStream({ signal, onAudio, onError }) {
      const target = `${baseUrl.replace(/\/+$/, "")}/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream-input?model_id=${encodeURIComponent(modelId)}&output_format=pcm_16000`;
      const ws = new WebSocketImpl(target, { headers: { "xi-api-key": apiKey } });

      let isOpen = false;
      let finished = false;
      const pendingPayloads: string[] = [];
      const done = Promise.withResolvers<void>();

      const timer = setTimeout(() => {
        if (!isOpen && !finished) {
          ws.terminate();
          done.resolve();
        }
      }, connectTimeoutMs);

      function cleanup(): void {
        clearTimeout(timer);
        if (!finished) {
          finished = true;
          done.resolve();
        }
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
        ws.send(JSON.stringify({
          text: " ",
          voice_settings: { stability: 0.5, similarity_boost: 0.75 },
          xi_api_key: apiKey,
        }));
        for (const payload of pendingPayloads.splice(0)) {
          ws.send(payload);
        }
      });

      ws.on("message", (rawData) => {
        if (signal.aborted || finished) return;
        try {
          const payload = JSON.parse(typeof rawData === "string" ? rawData : rawData.toString("utf8")) as {
            audio?: unknown;
            isFinal?: unknown;
          };
          if (typeof payload.audio === "string" && payload.audio.length > 0) {
            onAudio(new Uint8Array(Buffer.from(payload.audio, "base64")));
          }
          if (payload.isFinal === true) {
            cleanup();
            ws.close();
          }
        } catch {
          // Ignore malformed TTS frames.
        }
      });

      ws.on("error", (err) => {
        if (!signal.aborted && !finished) onError(err.message);
        cleanup();
      });

      ws.on("close", () => {
        signal.removeEventListener("abort", onAbort);
        cleanup();
      });

      return {
        sendText(segment) {
          if (!segment || signal.aborted || finished) return;
          const payload = JSON.stringify({ text: `${segment} `, try_trigger_generation: true });
          if (isOpen && ws.readyState === WebSocket.OPEN) ws.send(payload);
          else pendingPayloads.push(payload);
        },
        end() {
          if (signal.aborted || finished) return;
          const payload = JSON.stringify({ text: "" });
          if (isOpen && ws.readyState === WebSocket.OPEN) ws.send(payload);
          else pendingPayloads.push(payload);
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
    hotwords,
    tools,
    vadEnergyThreshold = 450,
    vadHangoverMs = 450,
    vadMinSpeechMs = 100,
    now = () => Date.now(),
  } = options;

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
      outputRate: 16000,
    },
    async connect(connectOptions: VoiceConnectOptions): Promise<VoiceProviderSession> {
      const { instructions, history, onEvent, signal } = connectOptions;
      const resumeId = connectOptions.resumeId ?? randomUUID();
      const closed = Promise.withResolvers<void>();

      let requested = false;
      let muted = false;
      let inSpeech = false;
      let speechStartMs = 0;
      let lastVoiceMs = 0;
      let speechChunks: Buffer[] = [];
      let turnCounter = 0;

      let activeAbort: AbortController | undefined;
      let activeTtsStream: TtsStream | undefined;
      let activeOutputId: string | undefined;
      let activeOutputText = "";
      let turnQueue: Promise<void> = Promise.resolve();

      const conversationMessages: ChatMessage[] = history.slice(-20).map((turn: HistoryTurn) => ({
        role: turn.role,
        content: turn.text,
      }));
      const injectedNotes: string[] = [];

      function buildSystemPrompt(): string {
        const parts = [instructions];
        const words = hotwords?.list() ?? [];
        if (words.length > 0) parts.push(`【当前语音识别热词】${words.join("、")}`);
        if (injectedNotes.length > 0) parts.push(`【最新上下文补充】\n${injectedNotes.join("\n")}`);
        return parts.join("\n\n");
      }

      function ensureOutputStarted(injectId?: string): string {
        if (activeOutputId) return activeOutputId;
        activeOutputId = randomUUID();
        activeOutputText = "";
        onEvent({ type: "assistant.output.started", outputId: activeOutputId, injectId });
        return activeOutputId;
      }

      function finishOutput(interrupted: boolean): void {
        if (!activeOutputId) return;
        const outputId = activeOutputId;
        activeOutputId = undefined;
        activeOutputText = "";
        onEvent({ type: "assistant.output.done", outputId, interrupted });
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

      async function runTurn(userPrompt: string, injectId?: string): Promise<void> {
        if (requested) return;
        const abort = new AbortController();
        activeAbort = abort;
        const turnSignal = abort.signal;

        const workingMessages: ChatMessage[] = [
          { role: "system", content: buildSystemPrompt() },
          ...conversationMessages,
          { role: "user", content: userPrompt },
        ];

        let ttsStream: TtsStream | undefined;
        let sentenceBuffer = "";
        const toolDefs = buildToolDefinitions(tools);

        const openStreamForOutput = (outputId: string) => {
          if (ttsStream) return ttsStream;
          ttsStream = tts.openStream({
            signal: turnSignal,
            onAudio: (pcm) => {
              if (!turnSignal.aborted && !requested) {
                onEvent({ type: "assistant.audio", outputId, pcm });
              }
            },
            onError: (message) => {
              if (!turnSignal.aborted && !requested) {
                onEvent({ type: "error", code: "tts_ws_error", message, fatal: false });
              }
            },
          });
          activeTtsStream = ttsStream;
          return ttsStream;
        };

        const flushSentences = (forceAll: boolean) => {
          while (sentenceBuffer.length > 0) {
            const match = SENTENCE_SPLIT_RE.exec(sentenceBuffer);
            if (match) {
              const segment = match[1].trim();
              sentenceBuffer = match[2];
              if (segment) {
                const outputId = ensureOutputStarted(injectId);
                openStreamForOutput(outputId).sendText(segment);
              }
              continue;
            }
            if (forceAll) {
              const tail = sentenceBuffer.trim();
              sentenceBuffer = "";
              if (tail) {
                const outputId = ensureOutputStarted(injectId);
                openStreamForOutput(outputId).sendText(tail);
              }
            }
            break;
          }
        };

        try {
          for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
            if (turnSignal.aborted || requested) return;

            const result = await llm.chatStream(
              { messages: workingMessages, tools: toolDefs, signal: turnSignal },
              (delta) => {
                if (turnSignal.aborted || requested) return;
                const outputId = ensureOutputStarted(injectId);
                activeOutputText += delta;
                onEvent({ type: "assistant.transcript", outputId, text: activeOutputText });
                sentenceBuffer += delta;
                flushSentences(false);
              },
            );

            if (turnSignal.aborted || requested) return;

            if (result.toolCalls.length > 0) {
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
              continue;
            }

            flushSentences(true);
            if (ttsStream) {
              ttsStream.end();
              await ttsStream.waitDone();
            }

            if (!turnSignal.aborted && !requested) {
              conversationMessages.push({ role: "user", content: userPrompt });
              if (activeOutputText.trim()) {
                conversationMessages.push({ role: "assistant", content: activeOutputText });
              }
              finishOutput(false);
            }
            return;
          }
        } catch (error) {
          if (turnSignal.aborted || requested) return;
          const message = error instanceof Error ? error.message : String(error);
          onEvent({ type: "error", code: "turn_error", message, fatal: false });
          finishOutput(true);
        } finally {
          if (activeTtsStream === ttsStream) activeTtsStream = undefined;
          if (activeAbort === abort) activeAbort = undefined;
        }
      }

      async function handleUtterance(pcm: Buffer, startMs: number, stopMs: number): Promise<void> {
        if (requested) return;
        const asrAbort = new AbortController();
        activeAbort = asrAbort;
        try {
          const text = await asr.transcribe(pcm, { signal: asrAbort.signal });
          if (!text || asrAbort.signal.aborted || requested) return;
          turnCounter += 1;
          onEvent({ type: "user.transcript", itemId: `u-${turnCounter}`, text, final: true, startMs, endMs: stopMs });
          await runTurn(text);
        } catch (error) {
          if (asrAbort.signal.aborted || requested) return;
          const message = error instanceof Error ? error.message : String(error);
          onEvent({ type: "error", code: "asr_error", message, fatal: false });
        } finally {
          if (activeAbort === asrAbort) activeAbort = undefined;
        }
      }

      function enqueue(fn: () => Promise<void>): void {
        turnQueue = turnQueue.then(fn, fn);
      }

      const session: VoiceProviderSession = {
        get resumeId() {
          return resumeId;
        },
        sendAudio(pcm) {
          if (muted || requested || pcm.byteLength === 0) return;
          const t = now();
          if (computeRms(pcm) >= vadEnergyThreshold) {
            if (!inSpeech) {
              if (activeAbort || activeOutputId) session.interrupt();
              inSpeech = true;
              speechStartMs = t;
              speechChunks = [];
              onEvent({ type: "user.speech.started", atMs: t });
            }
            lastVoiceMs = t;
            speechChunks.push(Buffer.from(pcm));
            return;
          }
          if (inSpeech) {
            speechChunks.push(Buffer.from(pcm));
            if (t - lastVoiceMs >= vadHangoverMs) {
              inSpeech = false;
              const stopMs = t;
              const fullPcm = Buffer.concat(speechChunks);
              const startMs = speechStartMs;
              speechChunks = [];
              onEvent({ type: "user.speech.stopped", atMs: stopMs });
              const minBytes = Math.floor((vadMinSpeechMs / 1000) * 16000 * 2);
              if (fullPcm.byteLength >= minBytes) enqueue(() => handleUtterance(fullPcm, startMs, stopMs));
            }
          }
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
          finishOutput(true);
        },
        setMuted(value) {
          muted = value;
          if (muted) {
            inSpeech = false;
            speechChunks = [];
          }
        },
        close() {
          if (requested) return closed.promise;
          requested = true;
          signal?.removeEventListener("abort", abortListener);
          session.interrupt();
          onEvent({ type: "closed", reason: "requested" });
          closed.resolve();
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
