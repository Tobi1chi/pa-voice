import { fail as invariantFailure } from "node:assert/strict";
import type { TestContext } from "node:test";
import {
  createVoiceSession, defaultConfig, openVoiceStore, type AudioFrame, type AudioPeer, type ContextUpdate,
  type ConversationArchive, type DelegationSink, type DelegationTask, type DelegationUpdate, type Delegator, type PeerEvent,
  type ServerMessage, type UndeliveredResult, type VoiceCapabilities, type VoiceConfig, type VoiceConnectOptions,
  type VoiceProvider, type VoiceProviderEvent, type VoiceProviderSession, type VoiceStore,
} from "../src/index.ts";
import { VirtualClock } from "./clock.ts";

export function mockPeer(trace: string[] = []) {
  let listener: (event: PeerEvent) => void = () => {};
  const audio: AudioFrame[] = [];
  const messages: ServerMessage[] = [];
  const peer: AudioPeer = {
    id: "client",
    sendAudio(frame) { audio.push(frame); },
    flush(epoch) { trace.push(`flush:${epoch}`); },
    duck(on) { trace.push(`duck:${on}`); },
    send(message) { messages.push(message); },
    onEvent(fn) { listener = fn; },
    close(reason) { trace.push(`peer-close:${reason}`); },
  };
  return { peer, audio, messages, send: (event: PeerEvent) => listener(event) };
}

export const hello = { client: "test", inputRate: 16_000, outputRate: 24_000 };

export function harness(t: TestContext, options: {
  store?: VoiceStore;
  clock?: VirtualClock;
  config?: Partial<VoiceConfig>;
  capabilities?: Partial<VoiceCapabilities>;
  conversationId?: string;
  attached?: boolean;
} = {}) {
  const clock = options.clock ?? new VirtualClock();
  const store = options.store ?? openVoiceStore(":memory:");
  const config = { ...defaultConfig, ...options.config };
  const trace: string[] = [];
  const receivedAudio: Uint8Array[] = [];
  const receivedText: string[] = [];
  const connections: VoiceConnectOptions[] = [];
  const injected: ContextUpdate[] = [];
  const started: DelegationTask[] = [];
  const amended: DelegationTask[] = [];
  const cancelled: string[] = [];
  const recovered: DelegationTask[][] = [];
  const archives: ConversationArchive[] = [];
  const handedOff: UndeliveredResult[] = [];
  const endings: string[] = [];
  const logs: string[] = [];
  let contextLoads = 0;
  const hooks: {
    connect?: (index: number) => void | Promise<void>;
    inject?: VoiceProviderSession["inject"];
    start?: Delegator["start"];
    amend?: Delegator["amend"];
    cancel?: Delegator["cancel"];
    archive?: Delegator["archive"];
    close?: VoiceProviderSession["close"];
  } = {};
  const client = mockPeer(trace);
  let sink: DelegationSink | undefined;
  const provider: VoiceProvider = {
    id: "test",
    capabilities: {
      duplex: "native", delegation: "native", bargeIn: "model", speak: "paraphrase", silentContext: true,
      resume: "session-id", inputRate: 16_000, outputRate: 24_000, ...options.capabilities,
    },
    async connect(connection) {
      connections.push(connection);
      await hooks.connect?.(connections.length);
      const resumeId = `provider-${connections.indexOf(connection) + 1}`;
      connection.onEvent({ type: "ready", resumeId });
      return {
        resumeId,
        sendAudio(pcm) { receivedAudio.push(pcm); },
        sendText(text) { receivedText.push(text); },
        async inject(update) {
          injected.push(update);
          await hooks.inject?.(update);
        },
        interrupt() { trace.push("interrupt"); },
        setMuted(muted) { trace.push(`mute:${muted}`); },
        async close() {
          trace.push("provider-close");
          await hooks.close?.();
        },
      };
    },
  };
  const delegator: Delegator = {
    id: "test",
    start(task, next) {
      sink = next;
      started.push(task);
      return hooks.start?.(task, next) ?? Promise.resolve({ accepted: true });
    },
    amend(task, next) {
      sink = next;
      amended.push(task);
      return hooks.amend?.(task, next) ?? Promise.resolve({ accepted: true });
    },
    async cancel(id, reason) {
      cancelled.push(id);
      return hooks.cancel?.(id, reason) ?? { status: "cancelled" };
    },
    async recover(tasks, next) {
      sink = next;
      recovered.push(tasks);
    },
    async archive(entry) {
      archives.push(entry);
      await hooks.archive?.(entry);
    },
    async undelivered(result) { handedOff.push(result); },
  };
  const session = createVoiceSession({
    clock, store, provider, delegator, config, conversationId: options.conversationId,
    context: { load: async () => ({ persona: "我是小白。", situation: ++contextLoads === 1 ? "正在喝茶。" : "喝完茶了。" }) },
    onEnded: (reason) => endings.push(reason),
    log: (_, message) => logs.push(message),
  });
  if (options.attached !== false) session.attach(client.peer, hello);
  t.after(async () => {
    if (!store.closed) {
      await session.close();
      if (!options.store) store.close();
    }
  });

  const emit = (event: VoiceProviderEvent, index = connections.length - 1) => connections[index].onEvent(event);
  const output = (id: string, settings: { ms?: number; text?: string; injectId?: string; done?: boolean } = {}) => {
    const { ms = 100, text = "甲乙丙丁戊己庚辛壬癸", injectId, done = true } = settings;
    emit({ type: "assistant.output.started", outputId: id, injectId });
    emit({ type: "assistant.audio", outputId: id, pcm: new Uint8Array(ms * provider.capabilities.outputRate / 500) });
    emit({ type: "assistant.transcript", outputId: id, text });
    if (done) emit({ type: "assistant.output.done", outputId: id, interrupted: false });
  };
  const request = (delegationId = "job", task: string | null = "帮我查天气", amends?: string) =>
    emit({ type: "delegation.requested", delegationId, task: task ?? undefined, amends });
  const speech = (speaking: boolean) => emit({ type: speaking ? "user.speech.started" : "user.speech.stopped", atMs: clock.now() });
  const transcript = (itemId: string, text: string, final = true) => emit({ type: "user.transcript", itemId, text, final });
  const playback = (outputId: string, playedMs = 100, ended = true, epoch = session.snapshot().epoch) =>
    client.send({ type: "playback", epoch, outputId, playedMs, ended });
  const update = (text = "结果", extra: Partial<DelegationUpdate> = {}) => {
    const taskId = ((amended.at(-1) ?? started.at(-1) ?? recovered.at(-1)?.at(-1)) ?? invariantFailure("Expected value")).id;
    (sink ?? invariantFailure("Expected sink")).update({ taskId, updateId: `update:${text}`, kind: "result", text, at: new Date(clock.now()).toISOString(), ...extra });
  };

  return {
    clock, store, config, trace, client, hooks, session, receivedAudio, receivedText, connections, injected,
    started, amended, cancelled, recovered, archives, handedOff, endings, logs,
    emit, output, request, speech, transcript, playback, update,
    spoken: () => injected.filter(({ mode }) => mode === "speak"),
    silent: () => injected.filter(({ mode }) => mode === "silent"),
    tasks: () => session.snapshot().tasks,
    start: () => session.start(),
  };
}
