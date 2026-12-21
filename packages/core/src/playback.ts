import { isoTime, type createTimers } from "./config.ts";
import type { StoredTurn, VoiceStore } from "./store.ts";
import type { AudioPeer, CaptionView, Clock, PeerEvent } from "./types.ts";

export interface PlaybackOutput {
  id: string;
  epoch: number;
  injectId?: string;
  peer?: AudioPeer;
  turn?: StoredTurn;
  at: string;
  firstFrame?: number;
  totalMs: number;
  playedMs: number;
  seq: number;
  ended: boolean;
  acknowledged?: boolean;
  spokenText?: string;
  done: boolean;
  interrupted: boolean;
  settled: boolean;
  progressAt?: number;
  previousEndedAt?: number;
}

export function createPlayback(options: {
  store: VoiceStore;
  conversationId: string;
  clock: Clock;
  timers: ReturnType<typeof createTimers>;
  outputRate: number;
  caption: (caption: CaptionView) => void;
  settled: (output: PlaybackOutput) => void;
  confirmed?: (turn: StoredTurn, text: string) => void;
  heard?: (output: PlaybackOutput, heardText: string) => void;
  changed: () => void;
}) {
  const { store, conversationId, clock, timers, outputRate, caption, settled, heard, changed } = options;
  let outputs = new Map<string, PlaybackOutput>();
  const retired = new Map<number, Map<string, PlaybackOutput>>();
  const pending = new Set<PlaybackOutput>();
  const playing = new Set<PlaybackOutput>();
  let current: PlaybackOutput | undefined;
  let playbackVersion = 0;
  let cancelFallback: (() => void) | undefined;
  const head = () => pending.values().next().value;

  function updatePlaybackVersion(): void {
    const first = head();
    const next = first?.firstFrame === undefined ? undefined : first;
    if (current === next) return;
    current = next;
    playbackVersion++;
  }

  function start(id: string, epoch: number, peer: AudioPeer | undefined, injectId?: string): PlaybackOutput | undefined {
    if (outputs.has(id)) return;
    const output: PlaybackOutput = {
      id, epoch, peer, injectId, at: isoTime(clock.now()), totalMs: 0, playedMs: 0, seq: 0,
      ended: false, done: false, interrupted: false, settled: false,
    };
    outputs.set(id, output);
    if (peer) pending.add(output);
    peer?.send({ type: "output.start", epoch, outputId: id });
    return output;
  }

  function updateTurn(output: PlaybackOutput, generated?: string, show = true): void {
    if (!output.turn && generated) {
      const turn = { role: "assistant" as const, text: generated, heardText: "", interrupted: false, at: output.at };
      output.turn = { ...turn, id: store.addTurn(conversationId, turn) };
    }
    const turn = output.turn;
    if (!turn) return;
    if (generated !== undefined) turn.text = generated;
    const chars = Array.from(turn.text);
    const ratio = output.totalMs ? Math.min(1, output.playedMs / output.totalMs) : 0;
    turn.heardText = output.ended ? turn.text : chars.slice(0, Math.floor(chars.length * ratio)).join("");
    turn.interrupted = output.interrupted;
    store.saveTurn(turn);
    if (show && output.peer) {
      caption({
        role: "assistant", id: `assistant:${output.epoch}:${output.id}`, text: output.interrupted ? turn.heardText : turn.text,
        final: output.done || output.settled, ...(output.interrupted && { interrupted: true }),
      });
    }
  }

  // A local timeout can release the playback queue. Only an explicit
  // complete peer receipt confirms a transcript for the parent session.
  function confirm(output: PlaybackOutput): void {
    const text = output.spokenText ?? output.turn?.text;
    if (output.acknowledged && output.turn && text && !output.interrupted)
      options.confirmed?.(output.turn, text);
  }

  function endFrames(output: PlaybackOutput): void {
    if (output.done) return;
    output.done = true;
    output.peer?.send({ type: "output.end", epoch: output.epoch, outputId: output.id, totalMs: output.totalMs });
  }

  function finish(output: PlaybackOutput, interrupted: boolean, ended = false): void {
    if (output.settled) return;
    output.settled = true;
    const wasFirst = head() === output;
    pending.delete(output);
    playing.delete(output);
    if (wasFirst) {
      const next = head();
      if (next) next.previousEndedAt = clock.now();
      updatePlaybackVersion();
    }
    output.ended = ended;
    output.interrupted = interrupted;
    updateTurn(output);
    heard?.(output, output.turn?.heardText ?? "");
    if (interrupted && output.peer) {
      let epoch = retired.get(output.epoch);
      if (!epoch) { epoch = new Map(); retired.set(output.epoch, epoch); }
      epoch.set(output.id, output);
    }
    settled(output);
  }

  function scheduleFallback(): void {
    cancelFallback?.();
    cancelFallback = undefined;
    const first = head();
    if (!first?.done || first.firstFrame === undefined) return;
    // Only the head can drain. A later output's first frame can arrive while it is still queued.
    const predictedStart = Math.max(first.firstFrame, first.previousEndedAt ?? -Infinity);
    const base = first.progressAt === undefined ? predictedStart : first.progressAt - first.playedMs;
    const remaining = base + first.totalMs + 1500 - clock.now();
    const expire = () => {
      finish(first, false, true);
      scheduleFallback();
      changed();
    };
    if (remaining <= 0) expire();
    else cancelFallback = timers.after(remaining, expire);
  }

  return {
    start,
    audio(id: string, pcm: Uint8Array): void {
      const output = outputs.get(id);
      if (!output?.peer || output.settled || output.done || pcm.byteLength === 0) return;
      if (output.firstFrame === undefined) {
        output.firstFrame = clock.now();
        playing.add(output);
        updatePlaybackVersion();
      }
      output.totalMs += pcm.byteLength / (2 * outputRate / 1000);
      output.peer.sendAudio({ outputId: id, epoch: output.epoch, seq: output.seq++, pcm });
    },
    transcript(id: string, text: string): void {
      const output = outputs.get(id);
      if (output) {
        updateTurn(output, text, !output.interrupted);
        if (output.settled) heard?.(output, output.turn?.heardText ?? "");
        confirm(output);
      }
    },
    done(id: string, interrupted: boolean, spokenText?: string): void {
      const output = outputs.get(id);
      if (!output || output.done) return;
      output.spokenText = spokenText;
      endFrames(output);
      if (output.settled) return;
      if (interrupted || output.firstFrame === undefined) {
        finish(output, true);
        scheduleFallback();
        return;
      }
      updateTurn(output);
      scheduleFallback();
    },
    report(peer: AudioPeer, event: Extract<PeerEvent, { type: "playback" }>, epoch: number): PlaybackOutput | undefined {
      const output = event.epoch === epoch
        ? outputs.get(event.outputId)
        : retired.get(event.epoch)?.get(event.outputId) ?? outputs.get(event.outputId);
      if (!output || output.peer !== peer || output.epoch !== event.epoch) return;
      if (event.epoch !== epoch && output.settled && !output.interrupted) return;
      const previous = output.playedMs;
      output.playedMs = Math.max(previous, Math.min(event.playedMs, output.totalMs));
      if (event.epoch === epoch && event.ended && output.done && output.totalMs > 0 &&
          Math.round(output.playedMs * outputRate / 1000) >= Math.round(output.totalMs * outputRate / 1000)) {
        output.acknowledged = true;
        confirm(output);
      }
      if (event.epoch === epoch && event.ended && output.firstFrame !== undefined && !output.settled) {
        finish(output, false, true);
        scheduleFallback();
        if (output.done) return output;
      } else if (previous !== output.playedMs) {
        updateTurn(output, undefined, false);
        if (output.settled && output.interrupted) {
          heard?.(output, output.turn?.heardText ?? "");
        }
        if (event.epoch === epoch && !output.settled) {
          output.progressAt = clock.now();
          scheduleFallback();
        }
      }
    },
    stop(): void {
      cancelFallback?.();
      cancelFallback = undefined;
      for (const output of outputs.values()) {
        if (output.settled) continue;
        endFrames(output);
        finish(output, true);
      }
    },
    reset(): void {
      cancelFallback?.();
      cancelFallback = undefined;
      outputs = new Map();
      pending.clear();
      playing.clear();
      updatePlaybackVersion();
    },
    isPlaying(id: string): boolean {
      const output = outputs.get(id);
      return Boolean(output && playing.has(output));
    },
    get playing(): boolean {
      return playing.size > 0;
    },
    get version(): number | undefined {
      return current && playbackVersion;
    },
  };
}
