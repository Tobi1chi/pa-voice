import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type {
  ContextUpdate, HistoryTurn, VoiceConnectOptions, VoiceProvider, VoiceProviderSession,
} from "@pa-voice/core";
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
    overrideConfig = true,
    connectTimeoutMs = 10_000,
    tools,
    WebSocketImpl = WebSocket,
    now = () => Date.now(),
  } = options;

  return {
    id: "elevenlabs",
    capabilities: {
      duplex: "native",
      delegation: "tool",
      bargeIn: "model",
      speak: "paraphrase",
      silentContext: true,
      resume: "seed",
      inputRate: 16000,
      outputRate: 16000,
    },
    connect(connectOptions) {
      return openSession(
        { agentId, apiKey, voiceId, url, overrideConfig, connectTimeoutMs, tools, WebSocketImpl, now },
        connectOptions,
      );
    },
  };
}

async function openSession(
  config: Required<Pick<ElevenLabsAgentOptions, "agentId" | "url" | "overrideConfig" | "connectTimeoutMs" | "WebSocketImpl" | "now">> &
    Pick<ElevenLabsAgentOptions, "apiKey" | "voiceId" | "tools">,
  options: VoiceConnectOptions,
): Promise<VoiceProviderSession> {
  const { agentId, apiKey, voiceId, url, overrideConfig, connectTimeoutMs, tools, WebSocketImpl, now } = config;
  const { instructions, history, onEvent, signal } = options;

  const target = new URL(url);
  if (!target.searchParams.has("agent_id")) {
    target.searchParams.set("agent_id", agentId);
  }
  const headers = apiKey ? { "xi-api-key": apiKey } : undefined;
  const ws = new WebSocketImpl(target.toString(), headers ? { headers } : undefined);

  const connected = Promise.withResolvers<VoiceProviderSession>();
  const closed = Promise.withResolvers<void>();
  let ready = false;
  let requested = false;
  let muted = false;
  let resumeId = options.resumeId;
  let pendingAudio: Buffer = Buffer.alloc(0);
  let activeOutputId: string | undefined;
  let activeOutputText = "";
  let turnCounter = 0;

  const connectTimer = setTimeout(() => {
    if (!ready) {
      ws.terminate();
      connected.reject(new Error("ElevenLabs 实时语音连接超时"));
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
    if (!activeOutputId) return;
    const outputId = activeOutputId;
    activeOutputId = undefined;
    activeOutputText = "";
    onEvent({ type: "assistant.output.done", outputId, interrupted });
  }

  function ensureOutputStarted(): string {
    if (activeOutputId) return activeOutputId;
    activeOutputId = randomUUID();
    activeOutputText = "";
    onEvent({ type: "assistant.output.started", outputId: activeOutputId });
    return activeOutputId;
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
      if (muted || requested || ws.readyState !== WebSocket.OPEN || pcm.length === 0) return;
      const bytes = Buffer.concat([pendingAudio, pcm]);
      let offset = 0;
      for (; offset + audioChunkBytes <= bytes.length; offset += audioChunkBytes) {
        const chunk = bytes.subarray(offset, offset + audioChunkBytes);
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
      finishOutput(true);
    },
    setMuted(value) {
      muted = value;
      if (muted) pendingAudio = Buffer.alloc(0);
    },
    close() {
      if (requested || ws.readyState === WebSocket.CLOSED) return closed.promise;
      requested = true;
      clearTimeout(connectTimer);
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
          const atMs = now();
          turnCounter += 1;
          onEvent({ type: "user.speech.started", atMs });
          onEvent({ type: "user.transcript", itemId: `u-${turnCounter}`, text, final: true });
          onEvent({ type: "user.speech.stopped", atMs });
        }
        break;
      }
      case "tentative_user_transcript": {
        const event = object(message.tentative_user_transcription_event);
        const text = string(event?.user_transcript);
        if (text) {
          onEvent({ type: "user.transcript", itemId: `u-tentative-${turnCounter + 1}`, text, final: false });
        }
        break;
      }
      case "agent_response": {
        const event = object(message.agent_response_event);
        const text = string(event?.agent_response);
        if (text) {
          const outputId = ensureOutputStarted();
          activeOutputText = text;
          onEvent({ type: "assistant.transcript", outputId, text: activeOutputText });
        }
        break;
      }
      case "audio": {
        const event = object(message.audio_event);
        const b64 = string(event?.audio_base_64);
        if (b64) {
          const outputId = ensureOutputStarted();
          onEvent({ type: "assistant.audio", outputId, pcm: new Uint8Array(Buffer.from(b64, "base64")) });
        }
        break;
      }
      case "interruption": {
        finishOutput(true);
        break;
      }
      case "agent_response_correction": {
        const event = object(message.agent_response_correction_event);
        const corrected = string(event?.corrected_agent_response);
        if (corrected && activeOutputId) {
          activeOutputText = corrected;
          onEvent({ type: "assistant.transcript", outputId: activeOutputId, text: corrected });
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

  ws.on("close", () => {
    clearTimeout(connectTimer);
    signal?.removeEventListener("abort", abortListener);
    finishOutput(!requested);
    if (!ready) {
      connected.reject(new Error("ElevenLabs 实时语音连接在就绪前关闭"));
    } else {
      onEvent({ type: "closed", reason: requested ? "requested" : "lost" });
    }
    closed.resolve();
  });

  return connected.promise;
}
