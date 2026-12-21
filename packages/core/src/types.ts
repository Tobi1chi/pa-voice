// The three ports of pa-voice and the types shared by every package.
// Audio is always mono signed 16-bit little-endian PCM. Rates are declared by capabilities.

export type Role = "user" | "assistant";

// ---------- VoiceProvider ----------

export interface VoiceCapabilities {
  /** "native": listens while speaking and runs its own turns. "turn-based": VAD turns with barge-in. */
  duplex: "native" | "turn-based";
  /** "native": delegation event without task text. "tool": function call carrying the task. */
  delegation: "native" | "tool";
  /** Who decides that the user is taking the floor. */
  bargeIn: "model" | "server-vad";
  speak: "paraphrase" | "verbatim";
  silentContext: boolean;
  resume: "session-id" | "seed";
  inputRate: 16000 | 24000;
  outputRate: 16000 | 24000;
}

export interface HistoryTurn { role: Role; text: string; }

export interface VoiceBranch {
  reply(text: string, delta: (text: string) => void, signal: AbortSignal): Promise<undefined | { hangUp: true }>;
  end(transcript: string): Promise<void>;
}

export interface VoiceConnectOptions {
  branch?: VoiceBranch;
  instructions: string;
  history: HistoryTurn[];
  resumeId?: string;
  /** Called synchronously in arrival order. */
  onEvent(event: VoiceProviderEvent): void;
  signal?: AbortSignal;
}

export interface VoiceProvider {
  readonly id: string;
  readonly capabilities: VoiceCapabilities;
  connect(options: VoiceConnectOptions): Promise<VoiceProviderSession>;
}

export interface VoiceProviderSession {
  hasPendingSpeech?(): boolean;
  speakBackground?(text: string): void;
  readonly resumeId?: string;
  sendAudio(pcm: Uint8Array): void;
  sendText(text: string): void;
  /** Resolves when the provider accepted the update. It does not mean the user heard it. */
  inject(update: ContextUpdate): Promise<void>;
  /** Stop current generation. Idempotent. */
  interrupt(): void;
  /** Sync what the user actually heard of an assistant output (e.g. after interruption). */
  syncAssistantOutput?(outputId: string, heardText: string, interrupted: boolean): void;
  setMuted(muted: boolean): void;
  close(): Promise<void>;
}

export interface ContextUpdate {
  /** Idempotency key. A retry uses the same id. */
  id: string;
  mode: "speak" | "silent" | "instruct";
  text: string;
  delegationId?: string;
}

export type VoiceProviderEvent =
  | { type: "ready"; resumeId?: string }
  | { type: "user.speech.started"; atMs: number }
  | { type: "user.speech.stopped"; atMs: number }
  /** text is the whole item so far, not a delta. */
  | { type: "user.transcript"; itemId: string; text: string; final: boolean; startMs?: number; endMs?: number }
  /** injectId: the speak update that caused this output, when the provider knows. */
  | { type: "assistant.output.started"; outputId: string; injectId?: string }
  | { type: "assistant.audio"; outputId: string; pcm: Uint8Array }
  /** text is the whole output so far. */
  | { type: "assistant.transcript"; outputId: string; text: string }
  | { type: "assistant.output.done"; outputId: string; interrupted: boolean; hangUp?: true; spokenText?: string }
  | { type: "delegation.requested"; delegationId: string; task?: string; amends?: string }
  | { type: "delegation.cancel"; delegationId?: string; hint?: string }
  | { type: "usage"; seconds?: number; inputTokens?: number; outputTokens?: number }
  | { type: "error"; code: string; message: string; fatal: boolean }
  | { type: "closed"; reason: "requested" | "lost" | "expired" | "error" };

// ---------- AudioTransport ----------

export interface PeerHello { client: string; resumeToken?: string; inputRate: number; outputRate: number; invited?: { key: string; reason: string }; }

export interface AudioFrame { epoch: number; outputId: string; seq: number; pcm: Uint8Array; }

export interface AudioTransport {
  readonly id: string;
  start(onPeer: (peer: AudioPeer, hello: PeerHello) => void): Promise<{ url: string }>;
  stop(): Promise<void>;
}

export interface AudioPeer {
  readonly id: string;
  sendAudio(frame: AudioFrame): void;
  /** Drop everything queued or in flight with a smaller epoch, at once. */
  flush(epoch: number): void;
  /** Lower the volume without stopping. */
  duck(on: boolean): void;
  send(message: ServerMessage): void;
  /** One listener. A second call replaces the first. */
  onEvent(listener: (event: PeerEvent) => void): void;
  close(reason: string): void;
}

export type PeerEvent =
  | { type: "audio"; pcm: Uint8Array }
  /** playedMs is the total heard so far of this output in this epoch. */
  | { type: "playback"; epoch: number; outputId: string; playedMs: number; ended: boolean }
  | { type: "local-speech"; speaking: boolean }
  | { type: "text"; id: string; text: string }
  | { type: "interrupt" }
  | { type: "mute"; muted: boolean }
  | { type: "task.cancel"; taskId: string }
  | { type: "hangup" }
  | { type: "closed" };

export type ServerMessage =
  | { type: "hello.ok"; conversationId: string; resumeToken: string; epoch: number; inputRate: number; outputRate: number; tasks: TaskView[]; captions: CaptionView[] }
  | { type: "state"; connection: ConnectionState; floor: Floor }
  | ({ type: "caption" } & CaptionView)
  | { type: "task"; task: TaskView }
  | { type: "output.start"; epoch: number; outputId: string }
  /** All audio of this output has been sent. totalMs is its full duration. */
  | { type: "output.end"; epoch: number; outputId: string; totalMs: number }
  | { type: "notice"; level: "info" | "warn" | "error"; text: string };

export interface CaptionView { role: Role; id: string; text: string; final: boolean; interrupted?: boolean; }

// ---------- Delegator ----------

export interface DelegationTask {
  id: string;
  conversationId: string;
  revision: number;
  request: string;
  context: Array<{ role: Role; text: string; at: string }>;
  at: string;
}

export interface DelegationUpdate {
  taskId: string;
  /** Missing means the current revision. */
  revision?: number;
  /** Idempotency key. */
  updateId: string;
  kind: "progress" | "question" | "result" | "failed" | "cancelled";
  text: string;
  urgent?: boolean;
  at: string;
}

export interface DelegationSink { update(update: DelegationUpdate): void; }

export interface UndeliveredResult { taskId?: string; key: string; conversationId: string; request?: string; text: string; reason: string; }

export interface ConversationArchive {
  conversationId: string;
  startedAt: string;
  endedAt: string;
  reason: string;
  /** Assistant text is what the user heard. */
  turns: Array<{ role: Role; text: string; at: string; interrupted: boolean }>;
  tasks: TaskView[];
}

export interface ConfirmedTurn extends HistoryTurn {
  id: number;
  at: string;
}

export interface Delegator {
  /** Final user utterance or output with an explicit complete playback receipt. */
  confirmTurn?(conversationId: string, turn: ConfirmedTurn): Promise<void>;
  readonly id: string;
  /** Idempotent on task.id + task.revision. */
  start(task: DelegationTask, sink: DelegationSink): Promise<{ accepted: boolean; detail?: string }>;
  /** task.revision has already been increased. */
  amend(task: DelegationTask, sink: DelegationSink): Promise<{ accepted: boolean; detail?: string }>;
  cancel(taskId: string, reason: string): Promise<{ status: "cancelled" | "requested" | "too-late" | "unknown"; detail?: string }>;
  /** Re-attach after a restart. Must not run the work again. */
  recover(tasks: DelegationTask[], sink: DelegationSink): Promise<void>;
  archive?(entry: ConversationArchive): Promise<void>;
  /** A result that could not be spoken. Hand it to another channel. */
  undelivered?(result: UndeliveredResult): Promise<void>;
}

// ---------- Session views ----------

export type ConnectionState = "idle" | "connecting" | "live" | "reconnecting" | "ended";
export type Floor = "quiet" | "user" | "assistant" | "both";
export type TaskState =
  | "requested" | "running" | "question" | "ready" | "speaking" | "heard"
  | "cancelling" | "cancelled" | "failed" | "undelivered";

export interface TaskView {
  id: string;
  revision: number;
  request: string;
  state: TaskState;
  at: string;
  progress?: string;
  result?: string;
}

// ---------- Host-side delivery (same shape as parallel-build.md §5) ----------

export interface Attachment { kind: "image" | "voice" | "file"; path: string; mime: string; name?: string; transcript?: string; }
export interface Button { id: string; label: string; style?: "primary" | "danger" | "default"; }
export interface UserDelivery {
  key: string; text: string; buttons?: Button[]; topic?: string;
  urgent: boolean; preferChannel?: string; attachments?: Attachment[];
  /** Proposed addition: UserMessage.id this answers. */
  inReplyTo?: string;
}
export interface DeliveryResult { delivered: boolean; channel?: string; reason?: string; }

// ---------- Context from the main PA ----------

export interface PaContext {
  /** The same persona text the main PA uses. */
  persona: string;
  /** Short facts about what is going on now. */
  situation?: string;
  /** Recent turns of the main session. */
  recent?: HistoryTurn[];
  /** What the main PA can do; tells the voice model when to delegate. */
  capabilities?: string[];
}
export interface PaContextSource { load(): Promise<PaContext>; }

// ---------- Clock ----------

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
