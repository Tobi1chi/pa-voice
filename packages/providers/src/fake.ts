import { fail as invariantFailure } from "node:assert/strict";
import { defaultConfig, systemClock } from "@pa-voice/core";
import type { Clock, ContextUpdate, VoiceProvider, VoiceProviderEvent, VoiceProviderSession } from "@pa-voice/core";

interface FakeProviderOptions {
  shape?: "native" | "tool";
  clock?: Clock;
  speakMsPerChar?: number;
  thinkMs?: number;
  connectFailures?: number;
}

interface FakeOutput {
  id: string;
  cancelFrame?: () => void;
}

type CloseReason = Extract<VoiceProviderEvent, { type: "closed" }>["reason"];

export interface FakeSession extends VoiceProviderSession {
  userSays(text: string, options?: { speechMs?: number }): void;
  drop(reason?: CloseReason): void;
  readonly injected: ContextUpdate[];
}

export interface FakeProvider extends VoiceProvider {
  readonly sessions: FakeSession[];
}

const sampleRate = 24_000;
const frameSamples = sampleRate * 0.04;
const backchannels = new Set(defaultConfig.backchannels);

function isBackchannel(text: string): boolean {
  const words = text.toLowerCase().replace(/[\p{P}\s]/gu, "");
  return backchannels.has(words) || (/^(.)\1+$/u.test(words) && backchannels.has(words[0]));
}

function voicedFrame(chars: string[], offset: number, charSamples: number): Uint8Array {
  const pcm = new Uint8Array(frameSamples * 2);
  const view = new DataView(pcm.buffer);
  for (let index = 0; index < frameSamples; index++) {
    const position = offset + index;
    const char = chars[Math.floor(position / charSamples)];
    if (!char || /^[\p{P}\p{Z}\s]$/u.test(char)) continue;
    const within = position % charSamples;
    const pitch = 150 + ((char.codePointAt(0) ?? invariantFailure("Expected char.codePointAt")) % 11) * 5;
    const phase = 2 * Math.PI * pitch * within / sampleRate;
    const envelope = Math.sin(Math.PI * within / charSamples) ** 1.5;
    const sample = 3800 * envelope * (Math.sin(phase) + 0.19 * Math.sin(phase * 2) + 0.08 * Math.sin(phase * 3));
    view.setInt16(index * 2, Math.round(sample), true);
  }
  return pcm;
}

function injectedSpeech(text: string, paraphrase: boolean): string {
  const speakable = text.replace(/【后面还有，用户想听再细说】$/u, "");
  const match = /^【((?:请|先|把|用|自然地|转述)[^】]*)】/u.exec(speakable);
  if (!match) return speakable;
  const result = speakable.slice(match[0].length);
  const request = /请求“(.+?)”/su.exec(match[1])?.[1];
  return paraphrase && request ? `对了，刚才你让我处理“${request}”这件事，有消息了。${result}` : result;
}

export function createFakeProvider(options: FakeProviderOptions = {}): FakeProvider {
  const { shape = "native", clock = systemClock, speakMsPerChar = 75, thinkMs = 120 } = options;
  let failures = options.connectFailures ?? 0;
  let sequence = 0;
  const unique = (label: string) => `fake-${label}-${++sequence}`;
  const native = shape === "native";
  const sessions: FakeSession[] = [];
  const latestByResumeId = new Map<string, string>();

  return {
    id: "fake",
    capabilities: {
      duplex: native ? "native" : "turn-based",
      delegation: shape,
      bargeIn: native ? "model" : "server-vad",
      speak: native ? "paraphrase" : "verbatim",
      silentContext: true,
      resume: native ? "session-id" : "seed",
      inputRate: 16_000,
      outputRate: sampleRate,
    },
    sessions,
    async connect({ onEvent, resumeId, signal }) {
      if (signal?.aborted) throw signal.reason;
      if (failures > 0) {
        failures--;
        throw new Error("假语音连接失败。");
      }

      const id = resumeId ?? unique("session");
      const injected: ContextUpdate[] = [];
      const injectIds = new Set<string>();
      const timers = new Set<unknown>();
      const thoughts = new Set<() => void>();
      let closed = false;
      let muted = false;
      let listening = false;
      let cancelHangover: (() => void) | undefined;
      let cancelSpeech: (() => void) | undefined;
      let output: FakeOutput | undefined;

      function emit(event: VoiceProviderEvent): void {
        if (!closed) onEvent(event);
      }

      function later(delay: number, fn: () => void): () => void {
        if (closed) return () => {};
        const timer = clock.setTimeout(() => {
          timers.delete(timer);
          if (!closed) fn();
        }, delay);
        timers.add(timer);
        return () => {
          if (timers.delete(timer)) clock.clearTimeout(timer);
        };
      }

      function interrupt(): void {
        for (const cancel of thoughts) cancel();
        thoughts.clear();
        const playing = output;
        if (!playing) return;
        output = undefined;
        playing.cancelFrame?.();
        emit({ type: "assistant.output.done", outputId: playing.id, interrupted: true });
      }

      function speak(text: string, injectId?: string): void {
        const chars = Array.from(text);
        if (!chars.length) return;
        let cancel: () => void;
        cancel = later(thinkMs, () => {
          thoughts.delete(cancel);
          if (output) {
            const playing = output;
            output = undefined;
            playing.cancelFrame?.();
            emit({ type: "assistant.output.done", outputId: playing.id, interrupted: true });
          }
          if (closed) return;
          const item: FakeOutput = { id: unique("output") };
          output = item;
          emit({ type: "assistant.output.started", outputId: item.id, injectId });
          const charSamples = Math.max(1, Math.round(speakMsPerChar * sampleRate / 1000));
          const totalSamples = chars.length * charSamples;
          let offset = 0;
          let transcriptLength = 0;

          function frame(): void {
            if (closed || output !== item) return;
            const pcm = voicedFrame(chars, offset, charSamples);
            offset += frameSamples;
            emit({ type: "assistant.audio", outputId: item.id, pcm });
            if (output !== item) return;
            const length = Math.min(chars.length, Math.ceil(offset / charSamples));
            if (length > transcriptLength) {
              transcriptLength = length;
              emit({ type: "assistant.transcript", outputId: item.id, text: chars.slice(0, length).join("") });
            }
            if (output !== item) return;
            if (offset < totalSamples) {
              item.cancelFrame = later(8, frame);
            } else {
              output = undefined;
              emit({ type: "assistant.output.done", outputId: item.id, interrupted: false });
            }
          }

          frame();
        });
        thoughts.add(cancel);
      }

      function reply(text: string): void {
        if (native && isBackchannel(text)) return;
        const latest = latestByResumeId.get(id);
        if (/算了|取消|不用了/u.test(text)) {
          const hint = text.replace(/算了|取消|不用了/gu, "").replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");
          emit({ type: "delegation.cancel", hint: hint || undefined });
          speak("好，我看看能不能停下来。");
        } else if (/查|帮我|找|订|提醒|改成/u.test(text)) {
          const delegationId = unique("delegation");
          emit({ type: "delegation.requested", delegationId, task: native ? undefined : text, amends: text.includes("改成") ? latest : undefined });
          latestByResumeId.set(id, delegationId);
          speak("好，我去看看。");
        } else {
          speak(/你好|在吗/u.test(text) ? "你好，我在。今天过得怎么样？" : "我在听。你想接着聊什么？");
        }
      }

      function startSpeech(): void {
        if (listening) return;
        listening = true;
        emit({ type: "user.speech.started", atMs: clock.now() });
      }

      function endSpeech(): void {
        if (!listening) return;
        listening = false;
        emit({ type: "user.speech.stopped", atMs: clock.now() });
      }

      function drop(reason: CloseReason = "lost"): void {
        if (closed) return;
        closed = true;
        signal?.removeEventListener("abort", abort);
        for (const timer of timers) clock.clearTimeout(timer);
        timers.clear();
        thoughts.clear();
        output = undefined;
        const index = sessions.indexOf(fake);
        if (index >= 0) sessions.splice(index, 1);
        if (!native || reason === "requested") latestByResumeId.delete(id);
        onEvent({ type: "closed", reason });
      }

      const abort = () => drop("requested");
      const fake: FakeSession = {
        resumeId: id,
        injected,
        sendAudio(pcm) {
          if (closed || muted || cancelSpeech) return;
          const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
          const count = Math.floor(view.byteLength / 2);
          if (!count) return;
          let energy = 0;
          for (let sample = 0; sample < count; sample++) energy += view.getInt16(sample * 2, true) ** 2;
          if (energy / count < 500 ** 2) return;
          startSpeech();
          cancelHangover?.();
          cancelHangover = later(200, () => {
            cancelHangover = undefined;
            endSpeech();
            speak("我听到你说话了，不过我是假语音，听不懂内容。可以在下面打字。");
          });
        },
        sendText(text) {
          if (closed || !text.trim()) return;
          emit({ type: "user.transcript", itemId: unique("text"), text, final: true });
          reply(text);
        },
        userSays(text, { speechMs = 180 } = {}) {
          if (closed || muted) return;
          cancelHangover?.();
          cancelSpeech?.();
          startSpeech();
          const itemId = unique("speech");
          emit({ type: "user.transcript", itemId, text, final: false });
          cancelSpeech = later(speechMs, () => {
            cancelSpeech = undefined;
            emit({ type: "user.transcript", itemId, text, final: true });
            endSpeech();
            reply(text);
          });
        },
        async inject(update) {
          if (closed) throw new Error("假语音连接已关闭。");
          if (injectIds.has(update.id)) return;
          injectIds.add(update.id);
          injected.push(update);
          if (update.mode === "speak") speak(injectedSpeech(update.text, native), update.id);
        },
        interrupt,
        setMuted(value) {
          muted = value;
          if (muted) {
            cancelHangover?.();
            cancelSpeech?.();
            cancelSpeech = undefined;
            endSpeech();
          }
        },
        async close() { drop("requested"); },
        drop,
      };
      sessions.push(fake);
      signal?.addEventListener("abort", abort, { once: true });
      emit({ type: "ready", resumeId: id });
      return fake;
    },
  };
}
