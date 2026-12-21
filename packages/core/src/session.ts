import { fail as invariantFailure } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildInstructions, createTimers, defaultConfig, isBackchannel, isoTime, normalizedSpeech, systemClock, type VoiceConfig } from "./config.ts";
import { createInserts } from "./inserts.ts";
import { createPlayback } from "./playback.ts";
import { createTasks } from "./tasks.ts";
import type { StoredTurn, VoiceStore } from "./store.ts";
import type {
  AudioPeer, CaptionView, Clock, ConfirmedTurn, ConnectionState, ContextUpdate, Delegator, DeliveryResult, Floor, PaContextSource,
  PeerEvent, PeerHello, TaskView, UserDelivery, VoiceProvider, VoiceProviderEvent, VoiceProviderSession,
} from "./types.ts";

interface SessionOptions {
  openBranch?(id: string, reason: string | undefined, background: (text: string) => void): Promise<import("./types.ts").VoiceBranch>;
  reason?: string;
  provider: VoiceProvider;
  delegator: Delegator;
  store: VoiceStore;
  context?: PaContextSource;
  config?: Partial<VoiceConfig>;
  clock?: Clock;
  conversationId?: string;
  onEnded?: (reason: string) => void;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface VoiceSession {
  readonly conversationId: string;
  readonly resumeToken: string;
  start(): Promise<void>;
  attach(peer: AudioPeer, hello: PeerHello): void;
  snapshot(): { connection: ConnectionState; floor: Floor; epoch: number; tasks: TaskView[]; queued: number; attached: boolean };
  deliver(delivery: UserDelivery, options?: { taskId?: string }): Promise<DeliveryResult>;
  close(reason?: string): Promise<void>;
}

export function createVoiceSession(options: SessionOptions): VoiceSession {
  const { provider, delegator, store, clock = systemClock, log = () => {} } = options;
  const config = { ...defaultConfig, ...options.config };
  const conversationId = options.conversationId ?? randomUUID();
  const resumeToken = randomUUID();
  const capabilities = provider.capabilities;
  const backchannels = new Set(config.backchannels.map(normalizedSpeech));
  const timers = createTimers(clock);
  const now = () => isoTime(clock.now());
  const startedAt = store.startConversation(conversationId, now());
  const captions = new Map<string, CaptionView>();
  const userItems = new Map<string, StoredTurn>();
  const transcriptVersions = new Map<string, number>();
  const pendingText: StoredTurn[] = [];
  const pendingSilent: ContextUpdate[] = [];
  const textEchoes = new Map<string, StoredTurn[]>();
  let connection: ConnectionState = "idle";
  let floor: Floor = "quiet";
  let epoch = 0;
  let peer: AudioPeer | undefined;
  let session: VoiceProviderSession | undefined;
  let branch: ReturnType<NonNullable<SessionOptions["openBranch"]>> | undefined;
  let controller: AbortController | undefined;
  let resumeId: string | undefined;
  let providerGeneration = 0;
  let backoffIndex = 0;
  let providerReportedError = false;
  let opening: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let ended: string | undefined;
  let farewell: string | undefined;
  let cancelHangUp: (() => void) | undefined;
  function keepCallOpen() {
    farewell = undefined;
    cancelHangUp?.();
    cancelHangUp = undefined;
  }
  let muted = false;
  let ducked = false;
  let explicitSpeech = false;
  let speechStartedAt = 0;
  let sawSpeechEvents = false;
  let inferredSpeech: string | undefined;
  let cancelDuck: (() => void) | undefined;
  let cancelTranscript: (() => void) | undefined;
  let cancelBargeIn: (() => void) | undefined;
  let cancelSpeechIdle: (() => void) | undefined;
  let cancelGrace: (() => void) | undefined;
  let cancelSilence: (() => void) | undefined;
  let lastState = "";
  let transition = 0;
  let stopping = false;
  let refreshRequested = false;

  function history(excluding = new Set<number>()) {
    if (config.contextTurns <= 0) return [];
    return store.readTurns(conversationId)
      .filter(({ id }) => !excluding.has(id))
      .map(({ role, heardText, at }) => ({ role, text: heardText, at }))
      .filter(({ text }) => text.trim())
      .slice(-config.contextTurns);
  }

  function publishCaption(caption: CaptionView): void {
    captions.set(caption.id, caption);
    if (captions.size > Math.max(16, config.contextTurns * 2)) {
      captions.delete((captions.keys().next().value ?? invariantFailure("Expected captions.keys")));
    }
    peer?.send({ type: "caption", ...caption });
  }

  function rememberedCaptions(): CaptionView[] {
    if (config.contextTurns <= 0) return [];
    return [...captions.values()].slice(-config.contextTurns);
  }

  if (config.contextTurns > 0) {
    for (const turn of store.readTurns(conversationId).filter(({ heardText }) => heardText).slice(-config.contextTurns)) {
      const id = turn.role === "user" ? `user:${turn.id}` : `turn:${turn.id}`;
      captions.set(id, {
        role: turn.role, id, text: turn.heardText, final: true, ...(turn.interrupted && { interrupted: true }),
      });
    }
  }

  const confirmTurn = delegator.confirmTurn;
  function deliverTurn(turn: ConfirmedTurn): void {
    if (!confirmTurn) return;
    void safely("同步通话记录", async () => {
      await confirmTurn(conversationId, turn);
      store.deliveredTurn(turn.id);
    });
  }
  if (confirmTurn) for (const turn of store.confirmedTurns(conversationId, true)) deliverTurn(turn);

  function confirm(turn: StoredTurn, text: string): void {
    if ((!confirmTurn && !branch) || !text.trim() || !store.confirmTurn(turn.id, text)) return;
    deliverTurn({ id: turn.id, role: turn.role, text, at: turn.at });
  }

  function recordUser(text: string): StoredTurn {
    const turn = { role: "user" as const, text, heardText: text, interrupted: false, at: now() };
    return { ...turn, id: store.addTurn(conversationId, turn) };
  }

  function userTakesFloor(): boolean {
    return explicitSpeech || inferredSpeech !== undefined;
  }

  function clearUserSpeech(): void {
    explicitSpeech = false;
    inferredSpeech = undefined;
    cancelTranscript?.();
    cancelTranscript = undefined;
    cancelBargeIn?.();
    cancelBargeIn = undefined;
    cancelSpeechIdle?.();
    cancelSpeechIdle = undefined;
  }

  function renewSpeechIdle(): void {
    if (!explicitSpeech) return;
    cancelSpeechIdle?.();
    cancelSpeechIdle = timers.after(90_000, () => {
      clearUserSpeech();
      unduck();
      refresh();
    });
  }

  function publishState(): void {
    const user = userTakesFloor();
    const assistant = playback.playing;
    const next = user
      ? (assistant && !(explicitSpeech && capabilities.bargeIn === "model") ? "both" : "user")
      : (assistant ? "assistant" : "quiet");
    if (next === "quiet" && floor !== "quiet") inserts.resetGap();
    floor = next;
    const state = `${connection}/${floor}`;
    if (state !== lastState) {
      lastState = state;
      peer?.send({ type: "state", connection, floor });
    }
  }

  function refresh(): void {
    refreshRequested = true;
    if (transition) return;
    do {
      refreshRequested = false;
      transition++;
      try {
        publishState();
        inserts.pump();
        publishState();
      } finally {
        transition--;
      }
    } while (refreshRequested);
  }

  async function safely(action: string, fn: () => Promise<void> | void | undefined): Promise<void> {
    try {
      await fn();
    } catch (error) {
      log("warn", `${action}失败：${String(error)}`);
    }
  }

  function silent(text: string, delegationId?: string): void {
    if (ended || !capabilities.silentContext) return;
    pendingSilent.push({ id: randomUUID(), mode: "silent", text, delegationId });
    sendPendingSilent();
  }

  function sendPendingSilent(): void {
    while (connection === "live" && session && pendingSilent.length) {
      const target = session;
      const update = pendingSilent.shift() ?? invariantFailure("Expected pendingSilent.shift");
      void safely("同步语音上下文", () => target.inject(update));
    }
  }

  function unduck(target = peer): void {
    cancelDuck?.();
    cancelDuck = undefined;
    if (!ducked) return;
    ducked = false;
    target?.duck(false);
  }

  function duck(): void {
    if (ducked || !peer) return;
    ducked = true;
    peer.duck(true);
  }

  function halt(kind: "cut" | "loss", target = peer, interrupt = true): void {
    keepCallOpen();
    const previous = stopping;
    stopping = true;
    transition++;
    try {
      epoch++;
      target?.flush(epoch);
      playback.stop();
      if (interrupt) session?.interrupt();
      unduck(target);
      inserts.stop(kind);
    } finally {
      transition--;
      stopping = previous;
    }
  }

  function confirmSpeech(): void {
    inserts.blockFallback();
    if (playback.playing || inserts.hasOutput) halt("cut");
    else unduck();
  }

  function userTranscript(event: Extract<VoiceProviderEvent, { type: "user.transcript" }>): void {
    const text = event.text.trim();
    if (text) keepCallOpen();
    const normalized = normalizedSpeech(text);
    const meaningful = Boolean(normalized && !isBackchannel(text, backchannels));
    const itemId = `provider:${event.itemId}`;
    const playbackVersion = playback.version;
    const firstSeen = transcriptVersions.get(itemId) ?? playbackVersion ?? 0;
    transcriptVersions.set(itemId, firstSeen);
    renewSpeechIdle();
    let turn = userItems.get(itemId);
    let echoed = false;
    if (!turn && text) {
      const echoes = event.final && !userTakesFloor() ? textEchoes.get(text) : undefined;
      if (echoes?.length) {
        turn = echoes[0];
        echoes.shift();
        if (!echoes.length) textEchoes.delete(text);
        echoed = true;
      } else {
        turn = recordUser(text);
      }
      userItems.set(itemId, turn);
    }
    if (turn) {
      if (turn.text !== text) {
        turn.text = turn.heardText = text;
        store.saveTurn(turn);
      }
      if (event.final) confirm(turn, text);
      if (!echoed) publishCaption({ role: "user", id: `user:${turn.id}`, text, final: event.final });
    }
    if (echoed) return;
    const confirmsExplicit = explicitSpeech && (event.startMs === undefined || event.startMs >= speechStartedAt);
    const newDuringPlayback = playbackVersion !== undefined && firstSeen === playbackVersion;
    if (normalized && confirmsExplicit) {
      cancelBargeIn?.();
      cancelBargeIn = undefined;
    }
    if (text && (confirmsExplicit || (!sawSpeechEvents && (!playback.playing || newDuringPlayback)))) inserts.blockFallback();
    if (!sawSpeechEvents && capabilities.duplex === "native") {
      if (event.final && inferredSpeech === itemId) {
        inferredSpeech = undefined;
        cancelTranscript?.();
      } else if (!event.final && text && (!playback.playing || newDuringPlayback)) {
        inferredSpeech = itemId;
        cancelTranscript?.();
        cancelTranscript = timers.after(config.gapMs, () => {
          inferredSpeech = undefined;
          refresh();
        });
      }
    }
    if (meaningful && capabilities.bargeIn === "model" &&
        (confirmsExplicit || (!sawSpeechEvents && newDuringPlayback))) confirmSpeech();
  }

  function playStart(event: Extract<VoiceProviderEvent, { type: "assistant.output.started" }>): void {
    if (inserts.shouldDrop(event.injectId)) return;
    keepCallOpen();
    const output = playback.start(event.outputId, epoch, peer, event.injectId);
    if (output && peer) inserts.outputStarted(output);
  }

  const playback = createPlayback({
    store, conversationId, clock, timers, outputRate: capabilities.outputRate,
    caption: publishCaption, changed: refresh, confirmed: confirm,
    heard(output, heardText) {
      session?.syncAssistantOutput?.(output.id, heardText, output.interrupted);
    },
    settled(output) {
      if (stopping) return;
      if (!playback.playing && !explicitSpeech) unduck();
      inserts.outputSettled(output);
    },
  });

  const tasks = createTasks({
    conversationId, store, delegator, clock, config, timers,
    turns: () => store.readTurns(conversationId), history,
    publish: (task) => peer?.send({ type: "task", task }), silent,
    offer: (insert) => inserts.offer(insert), withdraw: (task, reason) => inserts.withdraw(task, reason), ended: () => ended, log,
  });

  const inserts = createInserts({
    store, conversationId, clock, config, timers, backchannels, verbatim: capabilities.speak === "verbatim",
    tasks: () => tasks, now, live: () => connection === "live" ? session : undefined,
    canSpeak: () => Boolean(peer) && connection === "live" && !userTakesFloor(), attached: () => Boolean(peer),
    playing: () => playback.playing, interrupt: () => halt("cut"), changed: refresh, ended: () => ended, silent, log,
  });

  function onProvider(event: VoiceProviderEvent): void {
    transition++;
    try {
      switch (event.type) {
        case "ready": resumeId = event.resumeId ?? resumeId; break;
        case "user.speech.started":
          keepCallOpen();
          if (explicitSpeech) {
            renewSpeechIdle();
            break;
          }
          sawSpeechEvents = explicitSpeech = true;
          speechStartedAt = event.atMs;
          renewSpeechIdle();
          inferredSpeech = undefined;
          cancelTranscript?.();
          if (capabilities.bargeIn === "server-vad") {
            confirmSpeech();
          } else {
            inserts.blockFallback();
            cancelDuck?.();
            if (playback.playing) duck();
            cancelBargeIn = timers.after(config.bargeInMs, () => {
              if (playback.playing || inserts.hasOutput) confirmSpeech();
              refresh();
            });
          }
          break;
        case "user.speech.stopped":
          sawSpeechEvents = true;
          clearUserSpeech();
          unduck();
          break;
        case "user.transcript": userTranscript(event); break;
        case "assistant.output.started": playStart(event); break;
        case "assistant.audio":
          playback.audio(event.outputId, event.pcm);
          if (explicitSpeech && capabilities.bargeIn === "model" && playback.playing) duck();
          break;
        case "assistant.transcript": playback.transcript(event.outputId, event.text); break;
        case "assistant.output.done":
          if (event.hangUp && !event.interrupted && playback.isPlaying(event.outputId)) farewell = event.outputId;
          if (event.interrupted && playback.isPlaying(event.outputId)) halt("cut", peer, capabilities.bargeIn === "model");
          else playback.done(event.outputId, event.interrupted, event.spokenText);
          break;
        case "delegation.requested": tasks.request(event); break;
        case "delegation.cancel": tasks.cancelFromProvider(event); break;
        case "error":
          log(event.fatal ? "error" : "warn", event.message);
          if (event.fatal) endWithNotice("provider-error", "语音连接出了问题，通话已结束。");
          else providerReportedError = true;
          break;
        case "closed":
          if (event.reason === "requested" && !providerReportedError) void close("provider-closed");
          else providerLost();
          break;
      }
    } finally {
      transition--;
      refresh();
    }
  }

  function onPeer(source: AudioPeer, event: PeerEvent): void {
    if (ended) return;
    if (event.type !== "playback" && peer !== source) return;
    transition++;
    try {
      switch (event.type) {
        case "playback": {
          const drained = playback.report(source, event, epoch);
          if (drained && drained.id === farewell && source === peer) {
            // Only the client's end acknowledgement can end a call. Allow the VAD to catch a last interjection.
            const finishFarewell = () => {
              if (ended || peer !== source || farewell !== drained.id || userTakesFloor() || playback.playing) return;
              if (session?.hasPendingSpeech?.()) {
                cancelHangUp = timers.after(150, finishFarewell);
                return;
              }
              void close("agent-hangup");
            };
            cancelHangUp = timers.after(350, finishFarewell);
          }
          break;
        }
        case "audio":
          if (connection === "live" && !muted) session?.sendAudio(event.pcm);
          break;
        case "text": {
          const text = event.text.trim();
          const key = `peer:${event.id}`;
          if (!text || userItems.has(key)) break;
          keepCallOpen();
          const turn = recordUser(text);
          userItems.set(key, turn);
          confirm(turn, text);
          publishCaption({ role: "user", id: `user:${turn.id}`, text, final: true });
          inserts.blockFallback();
          if (playback.playing) halt("cut");
          inserts.resetGap();
          pendingText.push(turn);
          sendPendingText();
          break;
        }
        case "local-speech":
          if (event.speaking) keepCallOpen();
          if (capabilities.bargeIn === "model" && event.speaking && playback.playing && !explicitSpeech) {
            duck();
            cancelDuck?.();
            cancelDuck = timers.after(config.duckMs, unduck);
          }
          break;
        case "interrupt":
          keepCallOpen();
          inserts.blockFallback();
          if (playback.playing || inserts.hasOutput) halt("cut");
          else unduck();
          break;
        case "mute":
          muted = event.muted;
          if (connection === "live") session?.setMuted(muted);
          break;
        case "task.cancel": tasks.cancelById(event.taskId); break;
        case "hangup": void close("hangup"); break;
        case "closed": detach(source); break;
      }
    } finally {
      transition--;
      refresh();
    }
  }

  function sendPendingText(): void {
    while (connection === "live" && session && pendingText.length) {
      const turn = pendingText.shift() ?? invariantFailure("Expected pendingText.shift");
      const { text } = turn;
      const echoes = textEchoes.get(text) ?? [];
      echoes.push(turn);
      textEchoes.set(text, echoes);
      timers.after(config.transcriptGraceMs, () => {
        const remaining = textEchoes.get(text)?.filter((echo) => echo !== turn);
        if (remaining?.length) textEchoes.set(text, remaining);
        else textEchoes.delete(text);
      });
      session.sendText(text);
    }
  }

  function detach(source: AudioPeer): void {
    peer = undefined;
    halt("loss", source);
    clearUserSpeech();
    lastState = "";
    cancelGrace = timers.after(config.graceMs, () => { void close("client-gone"); });
    const silence = new Uint8Array(capabilities.inputRate / 25);
    const keepAlive = () => {
      if (ended || peer) return;
      if (connection === "live") session?.sendAudio(silence);
      cancelSilence = timers.after(20, keepAlive);
    };
    cancelSilence = timers.after(20, keepAlive);
  }

  function attach(next: AudioPeer, _hello: PeerHello): void {
    if (ended) {
      next.close(ended);
      return;
    }
    if (peer) {
      const previous = peer;
      peer = undefined;
      halt("loss", previous);
      clearUserSpeech();
      if (previous !== next) previous.close("replaced");
    } else epoch++;
    cancelGrace?.();
    cancelSilence?.();
    inserts.resetGap();
    peer = next;
    lastState = "";
    next.send({
      type: "hello.ok", conversationId, resumeToken, epoch,
      inputRate: capabilities.inputRate, outputRate: capabilities.outputRate, tasks: tasks.views(), captions: rememberedCaptions(),
    });
    next.onEvent((event) => onPeer(next, event));
    refresh();
  }

  async function connect(): Promise<void> {
    const generation = ++providerGeneration;
    const abort = new AbortController();
    controller = abort;
    const buffered: VoiceProviderEvent[] = [];
    let connected = false;
    let next: VoiceProviderSession;
    try {
      branch ??= options.openBranch?.(conversationId, options.reason, text => session?.speakBackground?.(text));
      const voice = await branch;
      const context = !voice && options.context ? await options.context.load() : { persona: "" };
      if (ended || generation !== providerGeneration) return;
      next = await provider.connect({
        branch: voice,
        instructions: voice ? "" : buildInstructions(context),
        history: history(new Set(pendingText.map(({ id }) => id))).map(({ role, text }) => ({ role, text })),
        resumeId: capabilities.resume === "session-id" ? resumeId : undefined,
        signal: abort.signal,
        onEvent(event) {
          if (abort.signal.aborted || ended || generation !== providerGeneration) return;
          if (!connected) buffered.push(event);
          else onProvider(event);
        },
      });
    } catch (error) {
      abort.abort();
      throw error;
    }
    if (ended || generation !== providerGeneration) {
      await safely("关闭语音连接", () => next.close());
      return;
    }

    const reconnected = connection === "reconnecting";
    session = next;
    resumeId = next.resumeId ?? resumeId;
    sawSpeechEvents = false;
    providerReportedError = false;
    playback.reset();
    textEchoes.clear();
    transcriptVersions.clear();
    for (const key of userItems.keys()) {
      if (key.startsWith("provider:")) userItems.delete(key);
    }
    inserts.resetProvider();
    connection = "live";
    next.setMuted(muted);
    transition++;
    try {
      for (const event of buffered) {
        if (ended || generation !== providerGeneration) break;
        onProvider(event);
      }
      buffered.length = 0;
      connected = true;
      sendPendingSilent();
      sendPendingText();
      if (reconnected && session === next) {
        const running = tasks.running();
        silent(running.length ? `还在办理的任务：${running.join("、")}。` : "目前没有正在办理的任务。");
      }
    } finally {
      transition--;
      refresh();
    }
  }

  function providerLost(): void {
    ++providerGeneration;
    controller?.abort();
    const previous = session;
    session = undefined;
    connection = "reconnecting";
    backoffIndex = 0;
    clearUserSpeech();
    halt("loss", peer, false);
    if (previous) void safely("关闭断开的语音连接", () => previous.close());
    reconnect();
  }

  function reconnect(): void {
    const delay = config.reconnectBackoffMs[backoffIndex++];
    if (delay === undefined) {
      endWithNotice("provider-lost", "语音连接暂时恢复不了，通话已结束。");
      return;
    }
    timers.after(delay, () => {
      void connect().catch((error) => {
        if (ended) return;
        log("warn", `语音重连失败：${String(error)}`);
        reconnect();
      });
    });
  }

  function endWithNotice(reason: string, text: string): void {
    peer?.send({ type: "notice", level: "error", text });
    void close(reason);
  }

  function start(): Promise<void> {
    if (opening) return opening;
    if (ended) return Promise.reject(new Error(ended));
    connection = "connecting";
    refresh();
    opening = (async () => {
      try {
        if (ended) return;
        tasks.restore();
        await connect();
      } catch (error) {
        if (!ended) {
          log("error", `语音连接失败：${String(error)}`);
          endWithNotice("provider-connect-failed", "语音连接没能建立，请稍后再试。");
        }
        throw error;
      }
    })();
    return opening;
  }

  function close(reason = "requested"): Promise<void> {
    if (closing) return closing;
    reason ||= "requested";
    const { promise, resolve } = Promise.withResolvers<void>();
    closing = promise;
    ended = reason;
    connection = "ended";
    ++providerGeneration;
    controller?.abort();
    clearUserSpeech();
    const previous = session;
    session = undefined;
    halt("loss", peer, false);
    tasks.dispatchDrafts();
    timers.clear();
    pendingSilent.length = 0;
    const handoffs = inserts.close(reason);
    const endedAt = now();
    store.endConversation(conversationId, endedAt, reason);
    const archive = {
      conversationId, startedAt, endedAt, reason, tasks: tasks.views(),
      turns: branch || confirmTurn
        ? store.confirmedTurns(conversationId).map(({ role, text, at }) => ({ role, text, at, interrupted: false }))
        : store.getTurns(conversationId).filter(({ heardText }) => heardText)
        .map(({ role, heardText: text, at, interrupted }) => ({ role, text, at, interrupted })),
    };
    publishState();
    const target = peer;
    peer = undefined;
    target?.close(reason);
    void Promise.all([
      ...handoffs,
      safely("关闭语音连接", () => previous?.close()),
      safely("存档通话", async () => {
        if (!branch) return delegator.archive?.(archive);
        const voice = await branch;
        await voice.end(archive.turns.map(t => t.role + ": " + t.text + (t.interrupted ? "（被打断）" : "")).join("\n"));
      }),
      safely("通知通话结束", () => options.onEnded?.(reason)),
    ]).then(() => resolve());
    return closing;
  }

  return {
    conversationId, resumeToken, start, attach, deliver: inserts.deliver, close,
    snapshot: () => ({ connection, floor, epoch, tasks: tasks.views(), queued: inserts.queued, attached: Boolean(peer) }),
  };
}
