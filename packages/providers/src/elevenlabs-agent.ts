import { randomUUID } from "node:crypto";
import { globalAgent } from "node:https";
import { WebSocket } from "ws";
import type {
  ContextUpdate, HistoryTurn, VoiceConnectOptions, VoiceProvider, VoiceProviderSession,
} from "@pa-voice/core";
import { createElevenLabsAudioConverter, elevenLabsAudioFormat } from "./elevenlabs-audio.ts";
import type { ToolRegistry } from "./tools.ts";

const defaultBaseUrl = "wss://api.elevenlabs.io/v1/convai/conversation";
const audioChunkBytes = 640;
const defaultPlaceholder = "已经交给后面去办了。先别猜结果，可以继续聊，办好了会告诉你。";

export interface ElevenLabsAgentOptions {
  agentId: string;
  apiKey?: string;
  voiceId?: string;
  url?: string;
  overrideConfig?: boolean;
  connectTimeoutMs?: number;
  tools?: ToolRegistry;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  now?: () => number;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function parse(text: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(text));
  } catch {
    // Ignore malformed vendor payloads.
  }
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function eventId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

interface AgentOutput {
  id: string;
  eventId?: number;
  responseId?: string;
}

function formatHistoryPrompt(instructions: string, history: HistoryTurn[]): string {
  const recent = history.slice(-12);
  if (recent.length === 0) return instructions;
  const lines = recent.map((turn) => `${turn.role === "user" ? "用户" : "你"}: ${turn.text}`);
  return `${instructions}\n\n【最近对话摘要】\n${lines.join("\n")}`;
}

export function createElevenLabsAgentProvider(options: ElevenLabsAgentOptions): VoiceProvider {
  const {
    agentId,
    apiKey,
    voiceId,
    url = defaultBaseUrl,
    overrideConfig = false,
    connectTimeoutMs = 10_000,
    tools,
    fetchImpl = fetch,
    WebSocketImpl = WebSocket,
    now = () => Date.now(),
  } = options;

  return {
    id: "elevenlabs",
    capabilities: {
      duplex: "native",
      delegation: "tool",
      bargeIn: "server-vad",
      speak: "paraphrase",
      silentContext: true,
      resume: "seed",
      inputRate: 16000,
      outputRate: 16000,
    },
    connect(connectOptions) {
      return openSession(
        { agentId, apiKey, voiceId, url, overrideConfig, connectTimeoutMs, tools, fetchImpl, WebSocketImpl, now },
        connectOptions,
      );
    },
  };
}

async function openSession(
  config: Required<Pick<ElevenLabsAgentOptions, "agentId" | "url" | "overrideConfig" | "connectTimeoutMs" | "fetchImpl" | "WebSocketImpl" | "now">> &
    Pick<ElevenLabsAgentOptions, "apiKey" | "voiceId" | "tools">,
  options: VoiceConnectOptions,
): Promise<VoiceProviderSession> {
  const { agentId, apiKey, voiceId, url, overrideConfig, connectTimeoutMs, tools, fetchImpl, WebSocketImpl, now } = config;
  const { instructions, history, onEvent, signal } = options;

  let target = new URL(url);
  if (!target.searchParams.has("agent_id")) {
    target.searchParams.set("agent_id", agentId);
  }
  if (apiKey && !target.searchParams.has("token")) {
    const endpoint = new URL(target);
    endpoint.protocol = target.protocol === "wss:" ? "https:" : "http:";
    endpoint.pathname = `${endpoint.pathname.replace(/\/$/, "")}/get-signed-url`;
    endpoint.search = new URLSearchParams({ agent_id: target.searchParams.get("agent_id") ?? agentId }).toString();
    const timeout = AbortSignal.timeout(connectTimeoutMs);
    const response = await fetchImpl(endpoint, {
      headers: { "xi-api-key": apiKey },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error(`ElevenLabs 获取签名连接失败（HTTP ${response.status}）`);
    const signedUrl = string(object(await response.json())?.signed_url);
    if (!signedUrl) throw new Error("ElevenLabs 未返回签名连接");
    target = new URL(signedUrl);
  }
  signal?.throwIfAborted();
  const ws = new WebSocketImpl(target.toString(), target.protocol === "wss:" ? { agent: globalAgent } : {}); // ws 默认不走代理，全局 agent 会

  const connected = Promise.withResolvers<VoiceProviderSession>();
  const closed = Promise.withResolvers<void>();
  let ready = false;
  let requested = false;
  let muted = false;
  let resumeId = options.resumeId;
  const localFormat = elevenLabsAudioFormat(undefined);
  let inputChunkBytes = audioChunkBytes;
  let inputFormat = localFormat;
  let encodeAudio = createElevenLabsAudioConverter(localFormat, localFormat);
  let decodeAudio = createElevenLabsAudioConverter(localFormat, localFormat);
  let outputFormat = localFormat;
  let pendingAudio: Buffer = Buffer.alloc(0);
  let activeOutput: AgentOutput | undefined;
  let lastOutput: AgentOutput | undefined;
  let lastAudioOutput: AgentOutput | undefined;
  let discardedThrough = -1;
  let lastServerInterruption = -1;
  let outputIdleTimer: NodeJS.Timeout | undefined;
  let turnCounter = 0;

  const connectTimer = setTimeout(() => {
    if (!ready) {
      connected.reject(new Error("ElevenLabs 实时语音连接超时"));
      ws.terminate();
    }
  }, connectTimeoutMs);

  const abortListener = () => {
    void session.close();
  };
  signal?.addEventListener("abort", abortListener, { once: true });

  function sendJson(payload: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function finishOutput(interrupted: boolean): void {
    clearTimeout(outputIdleTimer);
    outputIdleTimer = undefined;
    if (!activeOutput) return;
    const output = activeOutput;
    activeOutput = undefined;
    lastOutput = output;
    onEvent({ type: "assistant.output.done", outputId: output.id, interrupted });
  }

  function scheduleOutputDone(delayMs = 1200): void {
    clearTimeout(outputIdleTimer);
    outputIdleTimer = setTimeout(() => finishOutput(false), delayMs);
  }

  function ensureOutputStarted(id: number | undefined): AgentOutput {
    if (!activeOutput) {
      activeOutput = { id: randomUUID(), eventId: id };
      onEvent({ type: "assistant.output.started", outputId: activeOutput.id });
    }
    if (id !== undefined) activeOutput.eventId = Math.max(activeOutput.eventId ?? id, id);
    return activeOutput;
  }

  function cutOutput(cutoff: number): void {
    discardedThrough = Math.max(discardedThrough, cutoff);
    decodeAudio = createElevenLabsAudioConverter(outputFormat, localFormat);
    const buffered = lastAudioOutput;
    lastAudioOutput = undefined;
    if (buffered && buffered !== activeOutput) {
      onEvent({ type: "assistant.output.done", outputId: buffered.id, interrupted: true });
    }
    finishOutput(true);
  }

  function handleClientToolCall(call: Record<string, unknown>): void {
    const toolName = string(call.tool_name);
    const callId = string(call.tool_call_id) ?? randomUUID();
    const rawParams = object(call.parameters) ?? {};
    if (!toolName) return;

    if (toolName === "delegate_to_pa") {
      const task = string(rawParams.task) ?? "";
      const amends = string(rawParams.amends);
      const delegationId = callId;
      onEvent({ type: "delegation.requested", delegationId, task, amends });
      sendJson({
        type: "client_tool_result",
        tool_call_id: callId,
        result: defaultPlaceholder,
        is_error: false,
      });
      return;
    }

    if (toolName === "cancel_task" || toolName === "update_or_cancel_task") {
      const hint = string(rawParams.hint) ?? string(rawParams.task_hint);
      const delegationId = string(rawParams.delegation_id);
      onEvent({ type: "delegation.cancel", delegationId, hint });
      sendJson({
        type: "client_tool_result",
        tool_call_id: callId,
        result: "已通知后台取消该事项，请简短告知用户。",
        is_error: false,
      });
      return;
    }

    if (tools?.has(toolName)) {
      void tools
        .execute(toolName, rawParams, { signal })
        .then((result) => {
          sendJson({ type: "client_tool_result", tool_call_id: callId, result, is_error: false });
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          sendJson({
            type: "client_tool_result",
            tool_call_id: callId,
            result: `执行失败（${message}），如有需要可转交后台主助理处理。`,
            is_error: true,
          });
        });
      return;
    }

    sendJson({
      type: "client_tool_result",
      tool_call_id: callId,
      result: `未注册工具 ${toolName}，请改用 delegate_to_pa 交给后台主助理处理。`,
      is_error: true,
    });
  }

  const session: VoiceProviderSession = {
    get resumeId() {
      return resumeId;
    },
    sendAudio(pcm) {
      if (muted || requested || !ready || ws.readyState !== WebSocket.OPEN || pcm.length === 0) return;
      const encoded = encodeAudio(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      const bytes = pendingAudio.length === 0 ? encoded : Buffer.concat([pendingAudio, encoded]);
      let offset = 0;
      for (; offset + inputChunkBytes <= bytes.length; offset += inputChunkBytes) {
        const chunk = bytes.subarray(offset, offset + inputChunkBytes);
        sendJson({ user_audio_chunk: chunk.toString("base64") });
      }
      pendingAudio = bytes.subarray(offset);
    },
    sendText(text) {
      if (requested || ws.readyState !== WebSocket.OPEN || !text.trim()) return;
      sendJson({ type: "user_message", text });
    },
    inject(update: ContextUpdate) {
      if (requested || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error("ElevenLabs 实时语音连接已关闭"));
      }
      if (update.mode === "speak") {
        sendJson({
          type: "user_message",
          text: `【后台任务播报】请用你自己的口吻自然简洁地把下面结果告诉用户：${update.text}`,
        });
      } else {
        sendJson({ type: "contextual_update", text: update.text });
      }
      return Promise.resolve();
    },
    interrupt() {
      if (requested || ws.readyState !== WebSocket.OPEN) return;
      cutOutput(activeOutput?.eventId ?? lastAudioOutput?.eventId ?? discardedThrough);
    },
    setMuted(value) {
      if (value && !muted) {
        pendingAudio = Buffer.alloc(0);
        encodeAudio = createElevenLabsAudioConverter(localFormat, inputFormat);
      }
      muted = value;
    },
    close() {
      if (requested || ws.readyState === WebSocket.CLOSED) return closed.promise;
      requested = true;
      clearTimeout(connectTimer);
      if (!ready) connected.reject(new Error("ElevenLabs 实时语音连接已取消"));
      pendingAudio = Buffer.alloc(0);
      ws.close();
      return closed.promise;
    },
  };

  ws.on("open", () => {
    const initPayload: Record<string, unknown> = {
      type: "conversation_initiation_client_data",
    };
    if (overrideConfig) {
      const promptText = formatHistoryPrompt(instructions, history);
      const override: Record<string, unknown> = {};
      if (promptText.trim()) {
        override.agent = { prompt: { prompt: promptText } };
      }
      if (voiceId) {
        override.tts = { voice_id: voiceId };
      }
      if (Object.keys(override).length > 0) {
        initPayload.conversation_config_override = override;
      }
    }
    sendJson(initPayload);
  });

  ws.on("message", (rawData) => {
    const message = parse(typeof rawData === "string" ? rawData : rawData.toString("utf8"));
    if (!message) return;
    const type = string(message.type);

    switch (type) {
      case "conversation_initiation_metadata": {
        const meta = object(message.conversation_initiation_metadata_event);
        resumeId = string(meta?.conversation_id) ?? resumeId;
        if (!ready) {
          try {
            inputFormat = elevenLabsAudioFormat(meta?.user_input_audio_format);
            outputFormat = elevenLabsAudioFormat(meta?.agent_output_audio_format);
            inputChunkBytes = inputFormat.rate / 50 * (inputFormat.mulaw ? 1 : 2);
            encodeAudio = createElevenLabsAudioConverter(localFormat, inputFormat);
            decodeAudio = createElevenLabsAudioConverter(outputFormat, localFormat);
          } catch (error) {
            connected.reject(error);
            ws.close();
            break;
          }
          ready = true;
          clearTimeout(connectTimer);
          connected.resolve(session);
          onEvent({ type: "ready", resumeId });
        }
        break;
      }
      case "ping": {
        const pingEvent = object(message.ping_event);
        const eventId = pingEvent?.event_id;
        if (eventId !== undefined) sendJson({ type: "pong", event_id: eventId });
        break;
      }
      case "user_transcript": {
        const event = object(message.user_transcription_event);
        const text = string(event?.user_transcript);
        if (text) {
          turnCounter += 1;
          onEvent({ type: "user.transcript", itemId: `u-${turnCounter}`, text, final: true, endMs: now() });
        }
        break;
      }
      case "tentative_user_transcript": {
        const event = object(message.tentative_user_transcription_event);
        const text = string(event?.user_transcript);
        if (text) {
          onEvent({ type: "user.transcript", itemId: `u-${turnCounter + 1}`, text, final: false });
        }
        break;
      }
      case "agent_response": {
        const event = object(message.agent_response_event);
        const text = string(event?.agent_response);
        const id = eventId(event?.event_id);
        const responseId = string(event?.response_id);
        if (text) {
          if ((id ?? Infinity) <= discardedThrough) break;
          const completed = lastOutput && ((responseId !== undefined && lastOutput.responseId === responseId) ||
            (id !== undefined && lastOutput.eventId === id && (activeOutput?.eventId ?? Infinity) > id))
            ? lastOutput : undefined;
          if (!completed && activeOutput?.responseId && responseId && activeOutput.responseId !== responseId) {
            finishOutput(false);
          }
          const output = completed ?? ensureOutputStarted(id);
          output.responseId = responseId;
          onEvent({ type: "assistant.transcript", outputId: output.id, text });
          if (output === activeOutput) scheduleOutputDone(output === lastAudioOutput ? 1200 : 3000);
        }
        break;
      }
      case "audio": {
        const event = object(message.audio_event);
        const b64 = string(event?.audio_base_64);
        const id = eventId(event?.event_id);
        if (!ready || (id ?? Infinity) <= discardedThrough) break;
        if (b64) {
          const output = ensureOutputStarted(id);
          lastAudioOutput = output;
          const buf = decodeAudio(Buffer.from(b64, "base64"));
          const CHUNK_BYTES = 3840;
          for (let off = 0; off < buf.length; off += CHUNK_BYTES) {
            const slice = buf.subarray(off, Math.min(off + CHUNK_BYTES, buf.length));
            const evenLen = slice.length - (slice.length % 2);
            if (evenLen > 0) onEvent({ type: "assistant.audio", outputId: output.id, pcm: slice.subarray(0, evenLen) });
          }
          scheduleOutputDone();
        }
        if (event?.is_final === true && (id ?? Infinity) >= (activeOutput?.eventId ?? -1)) finishOutput(false);
        break;
      }
      case "agent_response_complete": {
        const id = eventId(object(message.agent_response_complete_event)?.event_id);
        if ((id ?? Infinity) > discardedThrough && (id ?? Infinity) >= (activeOutput?.eventId ?? -1)) {
          finishOutput(false);
        }
        break;
      }
      case "interruption": {
        const id = eventId(object(message.interruption_event)?.event_id);
        const outputId = activeOutput?.eventId ?? lastAudioOutput?.eventId;
        if (id !== undefined) {
          if (id <= lastServerInterruption) break;
          lastServerInterruption = id;
          discardedThrough = Math.max(discardedThrough, id - 1);
          // ElevenLabs can use the interruption's event ID for the new reply.
          // Keep that reply and discard only events strictly before the boundary.
          if (outputId !== undefined && outputId >= id) break;
        }
        cutOutput(outputId ?? discardedThrough);
        break;
      }
      case "agent_response_correction": {
        const event = object(message.agent_response_correction_event);
        const corrected = string(event?.corrected_agent_response);
        const responseId = string(event?.response_id);
        const output = responseId
          ? [activeOutput, lastOutput].find((item) => item?.responseId === responseId)
          : activeOutput ?? lastOutput;
        if (corrected !== undefined && output) {
          onEvent({ type: "assistant.transcript", outputId: output.id, text: corrected });
        }
        break;
      }
      case "client_error": {
        const event = object(message.error_event);
        const code = string(event?.error_name) ?? "elevenlabs_client_error";
        const detail = string(event?.message) || code;
        if (ready) onEvent({ type: "error", code, message: detail, fatal: false });
        else {
          connected.reject(new Error(`ElevenLabs 实时语音：${detail}`));
          ws.close();
        }
        break;
      }
      case "client_tool_call": {
        const call = object(message.client_tool_call);
        if (call) handleClientToolCall(call);
        break;
      }
    }
  });

  ws.on("error", (err) => {
    if (!ready) {
      clearTimeout(connectTimer);
      connected.reject(new Error(`无法连接 ElevenLabs 实时语音：${err.message}`));
    } else if (!requested) {
      onEvent({ type: "error", code: "ws_error", message: err.message, fatal: false });
    }
  });

  ws.on("close", (code, rawReason) => {
    clearTimeout(connectTimer);
    signal?.removeEventListener("abort", abortListener);
    finishOutput(!requested);
    if (!ready) {
      const reason = rawReason?.toString("utf8");
      connected.reject(new Error(`ElevenLabs 实时语音连接在就绪前关闭${code ? `（${code}）` : ""}${reason ? `：${reason}` : ""}`));
    } else {
      onEvent({ type: "closed", reason: requested || code === 1000 ? "requested" : "lost" });
    }
    closed.resolve();
  });

  return connected.promise;
}
