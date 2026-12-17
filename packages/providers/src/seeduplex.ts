import { fail as invariantFailure } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type {
  ContextUpdate, HistoryTurn, VoiceConnectOptions, VoiceProvider, VoiceProviderSession,
} from "@pa-voice/core";

const defaultUrl = "wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue";
const defaultVoice = "zh_female_vv_jupiter_bigtts";
const audioChunkBytes = 640;
const placeholder = "已经交给后面去办了。先别猜结果，可以继续聊，办好了会告诉你。";
const tools = [
  {
    type: "function",
    name: "delegate_to_pa",
    description: "把要查、要办或需要仔细想的事情交给 PA。",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "用户要办的事" },
        amends: { type: "string", description: "要补充或修改的上一次调用编号" },
      },
      required: ["task"],
    },
  },
  {
    type: "function",
    name: "cancel_task",
    description: "用户明确要求取消正在办理的事项时调用。",
    parameters: {
      type: "object",
      properties: { hint: { type: "string", description: "用户想取消哪件事" } },
      required: ["hint"],
    },
  },
];

interface Options {
  apiKey: string;
  url?: string;
  voice?: string;
  connectTimeoutMs?: number;
  WebSocketImpl?: typeof WebSocket;
  now?: () => number;
}

interface Output {
  id: string;
  responseId?: string;
  text: string;
  started: boolean;
  done: boolean;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function parse(text: string): Record<string, unknown> | undefined {
  try {
    return object(JSON.parse(text));
  } catch {
    // Ignore malformed vendor events or tool arguments.
  }
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function content(text: string) {
  return [{ type: "input_text", text }];
}

function historyItem({ role, text }: HistoryTurn) {
  return { id: randomUUID(), type: "message", role, content: content(text) };
}

function pairedHistory(history: HistoryTurn[]): HistoryTurn[] {
  const result: HistoryTurn[] = [];
  for (let index = 0; index + 1 < history.length; index++) {
    const user = history[index];
    const assistant = history[index + 1];
    if (user.role === "user" && assistant.role === "assistant") {
      result.push(user, assistant);
      index++;
    }
  }
  return result.slice(-40);
}

function verbatimText(text: string): string {
  let result = "";
  let start = 0;
  let opening = 0;
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "【") {
      if (depth++ === 0) opening = index;
    } else if (text[index] === "】" && depth > 0 && --depth === 0) {
      result += text.slice(start, opening);
      start = index + 1;
    }
  }
  return (result + text.slice(start)).trim();
}

export function createSeeduplexProvider(options: Options): VoiceProvider {
  return {
    id: "seeduplex",
    capabilities: {
      duplex: "native", delegation: "tool", bargeIn: "model", speak: "verbatim",
      silentContext: true, resume: "session-id", inputRate: 16000, outputRate: 24000,
    },
    connect(connectOptions) {
      return connectSession(options, connectOptions);
    },
  };
}

async function connectSession(
  { apiKey, url = defaultUrl, voice = defaultVoice, connectTimeoutMs = 5_000, WebSocketImpl = WebSocket, now = Date.now }: Options,
  { history, resumeId: previousId, onEvent, signal, instructions: initialInstructions }: VoiceConnectOptions,
): Promise<VoiceProviderSession> {
  signal?.throwIfAborted();
  const ws = new WebSocketImpl(url, { headers: { "X-Api-Key": apiKey } });
  const connected = Promise.withResolvers<VoiceProviderSession>();
  const closed = Promise.withResolvers<void>();
  const historyItems = previousId ? [] : pairedHistory(history).map(historyItem);
  const transcripts = new Map<string, { text: string; startMs: number }>();
  const outputs = new Map<string, Output>();
  const outputsByQuestion = new Map<string, Output>();
  const injections = new Map<string, Promise<void>>();
  const speaks: { text: string; id: string; submitted: PromiseWithResolvers<void> }[] = [];
  let instructions = initialInstructions;
  let resumeId: string | undefined;
  let ready = false;
  let requested = false;
  let muted = false;
  let pendingAudio = Buffer.alloc(0);
  let audioQueue: Buffer[] = [];
  let audioTimer: ReturnType<typeof setTimeout> | undefined;
  let nextAudioAt = -Infinity;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let activeAudio: Output | undefined;
  let activeText: Output | undefined;
  let activeSpeak: typeof speaks[number] | undefined;
  let speakOutput: Output | undefined;
  let cancelPending = false;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelTimedOut = false;
  let canceledOutput: Output | undefined;
  let canceledSpeak: typeof activeSpeak;

  const connectTimer = setTimeout(() => {
    connected.reject(new Error("豆包实时语音握手超时"));
    ws.terminate();
  }, connectTimeoutMs);

  function send(type: string, fields: Record<string, unknown> = {}) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, ...fields }));
  }

  function resetAudio() {
    clearTimeout(audioTimer);
    audioTimer = undefined;
    pendingAudio = Buffer.alloc(0);
    audioQueue = [];
    nextAudioAt = -Infinity;
  }

  function sendNextAudio() {
    if (!audioQueue.length || audioTimer || requested || ws.readyState !== WebSocket.OPEN) return;
    const time = performance.now();
    const delay = nextAudioAt - time;
    if (delay > 1) {
      audioTimer = setTimeout(() => {
        audioTimer = undefined;
        sendNextAudio();
      }, delay);
      return;
    }
    nextAudioAt = time - nextAudioAt > 10 ? time + 20 : nextAudioAt + 20;
    send("input_audio_buffer.append", { audio: (audioQueue.shift() ?? invariantFailure("Expected audioQueue.shift")).toString("base64") });
    if (audioQueue.length) sendNextAudio();
  }

  function sendNextSpeak() {
    if (activeSpeak || requested || cancelPending || ws.readyState !== WebSocket.OPEN) return;
    activeSpeak = speaks.shift();
    if (!activeSpeak) return;
    send("speech_text_buffer.replacement.append", { text: activeSpeak.text });
    send("speech_text_buffer.replacement.commit");
    activeSpeak.submitted.resolve();
  }

  function releaseSpeak() {
    activeSpeak = undefined;
    speakOutput = undefined;
    sendNextSpeak();
  }

  function finishCancel(output = canceledOutput ?? (canceledSpeak && speakOutput)): void {
    clearTimeout(cancelTimer);
    cancelTimer = undefined;
    finishOutput(output, true);
    if (canceledSpeak && activeSpeak === canceledSpeak) releaseSpeak();
    canceledOutput = undefined;
    canceledSpeak = undefined;
    cancelPending = false;
    sendNextSpeak();
  }

  const session: VoiceProviderSession = {
    get resumeId() { return resumeId; },
    sendAudio(pcm) {
      if (muted || requested || ws.readyState !== WebSocket.OPEN || pcm.length === 0) return;
      const bytes = Buffer.concat([pendingAudio, pcm]);
      let offset = 0;
      for (; offset + audioChunkBytes <= bytes.length; offset += audioChunkBytes) {
        audioQueue.push(bytes.subarray(offset, offset + audioChunkBytes));
      }
      pendingAudio = bytes.subarray(offset);
      sendNextAudio();
    },
    sendText(text) {
      if (requested) return;
      // Sending standalone user text in audio mode is unverified.
      send("conversation.item.create", { items: [historyItem({ role: "user", text })] });
    },
    inject(update: ContextUpdate) {
      const previous = injections.get(update.id);
      if (previous) return previous;
      if (requested || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("豆包实时语音连接已关闭"));
      const submitted = Promise.withResolvers<void>();
      injections.set(update.id, submitted.promise);
      switch (update.mode) {
        case "silent":
          // Mid-call injection is unverified. The documented paired-item form is for history.
          send("conversation.item.create", { items: [
            historyItem({ role: "user", text: `【系统上下文】${update.text}` }),
            historyItem({ role: "assistant", text: "知道了。" }),
          ] });
          submitted.resolve();
          break;
        case "instruct":
          instructions += `\n${update.text}`;
          send("session.update", { session: { instructions } });
          submitted.resolve();
          break;
        case "speak": {
          const text = verbatimText(update.text);
          if (text) {
            speaks.push({ text, id: update.id, submitted });
            sendNextSpeak();
          } else {
            submitted.resolve();
          }
          break;
        }
      }
      return submitted.promise;
    },
    interrupt() {
      if (requested || cancelPending || ws.readyState !== WebSocket.OPEN) return;
      cancelPending = true;
      canceledOutput = activeAudio?.done ? undefined : activeAudio;
      canceledSpeak = !canceledOutput || speakOutput === canceledOutput ? activeSpeak : undefined;
      cancelTimer = setTimeout(() => {
        cancelTimedOut = true;
        finishCancel();
      }, 2000);
      send("response.cancel");
    },
    setMuted(value) {
      if (muted === value || requested || ws.readyState !== WebSocket.OPEN) return;
      muted = value;
      resetAudio();
      send(muted ? "input_audio_mute.commit" : "input_audio_unmute.commit");
    },
    close() {
      if (requested || ws.readyState === WebSocket.CLOSED) return closed.promise;
      requested = true;
      clearTimeout(connectTimer);
      clearTimeout(cancelTimer);
      resetAudio();
      if (ws.readyState === WebSocket.OPEN && resumeId) {
        send("session.close");
        closeTimer = setTimeout(() => ws.terminate(), connectTimeoutMs);
      } else {
        ws.terminate();
      }
      return closed.promise;
    },
  };

  function markReady() {
    if (ready || requested) return;
    ready = true;
    clearTimeout(connectTimer);
    connected.resolve(session);
    onEvent({ type: "ready", resumeId });
  }

  function receiveTranscript(type: string, message: Record<string, unknown>) {
    const itemId = string(message.item_id);
    if (!itemId) return;
    let item = transcripts.get(itemId);
    if (!item && type !== "failed") {
      item = { text: "", startMs: now() };
      transcripts.set(itemId, item);
      onEvent({ type: "user.speech.started", atMs: item.startMs });
    }
    if (!item || type === "started") return;
    if (type === "delta") {
      item.text += string(message.delta) ?? "";
      onEvent({ type: "user.transcript", itemId, text: item.text, final: false, startMs: item.startMs });
    } else if (type === "completed" || type === "failed") {
      const endMs = now();
      transcripts.delete(itemId);
      if (type === "completed") {
        onEvent({ type: "user.transcript", itemId, text: string(message.transcript) ?? item.text,
          final: true, startMs: item.startMs, endMs });
      }
      onEvent({ type: "user.speech.stopped", atMs: endMs });
    }
  }

  function findOutput(message: Record<string, unknown>, starting = false, fallback = activeAudio) {
    const responseId = string(message.response_id) || undefined;
    const questionId = string(message.question_id) || undefined;
    const recent = questionId ? outputsByQuestion.get(questionId) : fallback;
    let output = responseId ? outputs.get(responseId) : undefined;
    if (!output && recent && (!responseId || (!recent.responseId && (!recent.done || questionId))) &&
        (!starting || !recent.started)) output = recent;
    if (!output) output = { id: responseId ?? `seeduplex-${randomUUID()}`, text: "", started: false, done: false };
    if (responseId) {
      output.responseId = responseId;
      outputs.set(responseId, output);
    }
    if (questionId) outputsByQuestion.set(questionId, output);
    return output;
  }

  function startOutput(output: Output, verbatim = false) {
    if (output.started) return;
    output.started = true;
    const injectId = verbatim && !speakOutput ? activeSpeak?.id : undefined;
    if (injectId) speakOutput = output;
    onEvent({ type: "assistant.output.started", outputId: output.id,
      ...(injectId ? { injectId } : {}) });
    if (output.text) onEvent({ type: "assistant.transcript", outputId: output.id, text: output.text });
  }

  function finishOutput(output: Output | undefined, interrupted: boolean) {
    if (!output?.started || output.done) return;
    output.done = true;
    onEvent({ type: "assistant.output.done", outputId: output.id, interrupted });
    if (speakOutput === output) releaseSpeak();
  }

  function receiveToolCalls(value: unknown) {
    if (!Array.isArray(value)) return;
    const calls = value.flatMap((item) => {
      const call = object(item);
      const callId = string(call?.call_id);
      return call?.type === "function_call" && callId ? [{ callId, name: call.name, arguments: call.arguments }] : [];
    });
    if (!calls.length) return;
    send("conversation.item.create", { items: calls.map((call) => ({
      call_id: call.callId, role: "tool", content: content(placeholder),
    })) });
    for (const call of calls) {
      const args = parse(string(call.arguments) ?? "");
      if (call.name === "delegate_to_pa") {
        onEvent({ type: "delegation.requested", delegationId: call.callId,
          task: string(args?.task), amends: string(args?.amends) });
      } else if (call.name === "cancel_task") {
        onEvent({ type: "delegation.cancel", delegationId: call.callId, hint: string(args?.hint) });
      }
    }
  }

  function reportError(message: Record<string, unknown>) {
    const detail = object(message.error);
    const status = detail?.status ?? message.status ?? detail?.code ?? message.code;
    const code = typeof status === "number" || typeof status === "string" ? String(status) : "seeduplex";
    const vendorMessage = string(detail?.message ?? message.message) ?? "豆包实时语音返回错误";
    const description = apiKey ? vendorMessage.replaceAll(apiKey, "[已隐藏]") : vendorMessage;
    const fatal = /^4\d\d(?:\D|$)|auth|param/i.test(code);
    onEvent({ type: "error", code, message: description, fatal });
    if (!ready) {
      connected.reject(new Error(description));
      ws.terminate();
    }
  }

  ws.once("open", () => send("session.create", {
    session: {
      ...(previousId ? { id: previousId } : {}),
      model: "1.2.6.1", instructions,
      audio: {
        input: { format: { type: "pcm", rate: 16000 } },
        output: { format: { type: "pcm_s16le", rate: 24000 }, voice },
      },
      tools,
    },
    extension: { asr: {}, tts: {}, dialog: {} },
  }));
  ws.on("message", (data, binary) => {
    if (binary) return;
    const message = parse(data.toString());
    const type = string(message?.type);
    if (!type || !message) return;
    if (type === "session.closed") {
      ws.close();
      return;
    }
    if (requested) return;
    const transcriptionPrefix = "conversation.item.input_audio_transcription.";
    if (type.startsWith(transcriptionPrefix)) {
      const suffix = type.slice(transcriptionPrefix.length);
      if (["started", "delta", "completed", "failed"].includes(suffix)) receiveTranscript(suffix, message);
      return;
    }
    switch (type) {
      case "session.created":
        if (resumeId) break;
        resumeId = string(object(message.session)?.id);
        if (!resumeId) break;
        if (historyItems.length) send("conversation.item.create", { items: historyItems });
        else markReady();
        break;
      case "conversation.item.added":
        if (resumeId) markReady();
        break;
      case "response.output_text.delta":
      case "response.output_text.done": {
        const output = findOutput(message, false, activeText ?? activeAudio);
        activeText = output;
        output.text = type.endsWith(".delta") ? output.text + (string(message.delta) ?? "") : string(message.text) ?? output.text;
        if (output.started) onEvent({ type: "assistant.transcript", outputId: output.id, text: output.text });
        break;
      }
      case "response.output_audio.started":
        activeAudio = findOutput(message, true);
        startOutput(activeAudio, message.tts_type === "chat_tts_text");
        break;
      case "response.output_audio.delta": {
        const output = findOutput(message);
        if (output.done || output === canceledOutput) break;
        activeAudio = output;
        startOutput(output);
        const delta = string(message.delta);
        if (delta) onEvent({ type: "assistant.audio", outputId: output.id, pcm: Buffer.from(delta, "base64") });
        break;
      }
      case "response.output_audio.done": {
        const output = findOutput(message);
        finishOutput(output, output === canceledOutput);
        break;
      }
      case "response.done": {
        const output = findOutput(message, false, activeAudio && !activeAudio.done ? activeAudio : activeText ?? activeAudio);
        if (output.text) startOutput(output);
        finishOutput(output, output === canceledOutput);
        const usage = object(message.usage ?? object(message.response)?.usage);
        if (usage) onEvent({ type: "usage", seconds: number(usage.seconds),
          inputTokens: number(usage.input_tokens), outputTokens: number(usage.output_tokens) });
        break;
      }
      case "response.canceled": {
        const responseId = string(message.response_id);
        if (!responseId && cancelTimedOut) {
          // A late untagged acknowledgement cannot identify the output it cancelled.
          cancelTimedOut = false;
          break;
        }
        if (!cancelPending) {
          finishOutput(responseId ? findOutput(message) : activeAudio, true);
          break;
        }
        const output = responseId ? findOutput(message) : undefined;
        const expected = canceledOutput ?? (canceledSpeak && speakOutput);
        if (output && output !== expected && (expected || output.done)) {
          finishOutput(output, true);
          break;
        }
        finishCancel(output);
        break;
      }
      case "response.function_call_arguments.done":
        receiveToolCalls(message.items);
        break;
      case "error":
        reportError(message);
        break;
    }
  });
  ws.once("unexpected-response", (_request, response) => {
    response.resume();
    reportError({ status: response.statusCode, message: "豆包实时语音拒绝了连接" });
  });
  ws.on("error", () => {
    if (!requested) connected.reject(new Error("无法连接豆包实时语音"));
  });
  ws.once("close", () => {
    clearTimeout(connectTimer);
    clearTimeout(closeTimer);
    clearTimeout(cancelTimer);
    resetAudio();
    signal?.removeEventListener("abort", abort);
    const error = new Error("豆包实时语音连接已关闭");
    connected.reject(error);
    for (const speak of speaks) speak.submitted.reject(error);
    speaks.length = 0;
    closed.resolve();
    onEvent({ type: "closed", reason: requested ? "requested" : "lost" });
  });

  function abort() {
    connected.reject(signal?.reason);
    void session.close();
  }
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  return connected.promise;
}
