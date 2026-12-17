import { fail as invariantFailure } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isoTime, normalizedSpeech, type createTimers, type VoiceConfig } from "./config.ts";
import type { StoredItem, StoredTask, StoredTurn, VoiceStore } from "./store.ts";
import type { Clock, DelegationSink, DelegationTask, DelegationUpdate, Delegator, TaskView, VoiceProviderEvent } from "./types.ts";

export interface TaskInsert {
  task: StoredTask;
  item: StoredItem;
}

type Log = (level: "info" | "warn" | "error", message: string) => void;
type Request = Extract<VoiceProviderEvent, { type: "delegation.requested" }>;
type Cancel = Extract<VoiceProviderEvent, { type: "delegation.cancel" }>;
type Outcome = "heard" | "undelivered";
interface Draft {
  atRequest: number;
  from?: number;
  through?: number;
  cancel: () => void;
  dispatch: () => void;
}

function nativeRequest(turns: StoredTurn[], user: StoredTurn[], from: number, assistantThrough: number): string {
  const latest = user.at(-1);
  if (!latest) return "";
  // Use the assistant turn before this utterance, even if an acknowledgement has already played.
  const assistant = turns.findLast(({ id, role, heardText }) =>
    role === "assistant" && id < latest.id && id <= assistantThrough && heardText.trim());
  const boundary = assistant?.id ?? 0;
  const unused = user.filter(({ id }) => id > from);
  const recent = unused.filter(({ id }) => id > boundary).map(({ text }) => text.trim()).join("\n");
  if (!recent) return latest.text.trim();
  if (assistant && /[?？]$/u.test(assistant.heardText.trimEnd()) && Array.from(recent.replace(/[\p{P}\s]/gu, "")).length < 6) {
    return unused.map(({ text }) => text.trim()).join("\n");
  }
  return recent;
}

export function createTasks(options: {
  conversationId: string;
  store: VoiceStore;
  delegator: Delegator;
  clock: Clock;
  config: VoiceConfig;
  timers: ReturnType<typeof createTimers>;
  turns: () => StoredTurn[];
  history: () => DelegationTask["context"];
  publish: (view: TaskView) => void;
  silent: (text: string, delegationId?: string) => void;
  offer: (insert: TaskInsert) => void;
  withdraw: (task: StoredTask, reason: string) => void;
  ended: () => string | undefined;
  log: Log;
}) {
  const { conversationId, store, delegator, clock, config, timers, turns, history, publish, silent, offer, withdraw, ended, log } = options;
  const tasks = new Map(store.readTasks(conversationId).map((task) => [task.task.id, task]));
  const delegationIds = new Map<string, StoredTask>();
  const drafts = new Map<string, Draft>();
  const seen = new Set<string>();
  const processed = new Set<string>();
  let requestCursor = 0;
  let enqueueOrder = 0;
  for (const task of tasks.values()) {
    requestCursor = Math.max(requestCursor, task.requestTurn);
    for (const item of task.pending) enqueueOrder = Math.max(enqueueOrder, item.order ?? 0);
    for (const id of task.delegationIds) {
      seen.add(id);
      delegationIds.set(id, task);
    }
  }

  function save(task: StoredTask, update?: DelegationUpdate): void {
    if (!store.closed) store.saveTask(task, update);
    if (!ended()) publish({ ...task.view });
  }

  function notifyUndelivered(task: StoredTask, update: DelegationUpdate, reason: string): Promise<void> {
    return attempt("转交未播报结果", () => delegator.undelivered?.({
      taskId: task.task.id, key: update.updateId, conversationId, request: task.task.request, text: update.text, reason,
    }));
  }

  async function attempt(action: string, fn: () => Promise<void> | undefined): Promise<void> {
    try {
      await fn();
    } catch (error) {
      log("warn", `${action}失败：${String(error)}`);
    }
  }

  function active(task: StoredTask): boolean {
    return ["requested", "running", "question"].includes(task.view.state)
      || (task.view.state === "speaking" && !task.terminal);
  }

  function canCancel(task: StoredTask): boolean {
    return active(task) || (task.pending.length > 0 && !["cancelling", "cancelled"].includes(task.view.state));
  }

  function update(incoming: DelegationUpdate, fromDelivery = false): void {
    const { updateId, taskId, kind, text } = incoming;
    if (processed.has(updateId) || (!store.closed && store.hasUpdate(conversationId, updateId))) return;
    processed.add(updateId);
    const task = tasks.get(taskId);
    const revision = incoming.revision ?? task?.task.revision;
    const update = { ...incoming, revision };
    const record = () => {
      if (!store.closed) store.recordUpdate(conversationId, update);
    };
    if (task?.locallyCancelled && revision === task.task.revision) {
      if (task.view.state === "cancelling" && (kind === "result" || kind === "failed") && !task.cancellingResult) {
        task.cancellingResult = text;
        save(task, update);
      } else {
        record();
      }
      return;
    }
    if (!task || revision !== task.task.revision || task.view.state === "cancelled" || task.view.state === "cancelling") {
      record();
      return;
    }

    const delegationId = task.delegationIds.at(-1);
    if (kind === "result" || kind === "failed") {
      if (task.terminal) {
        record();
        if (!ended()) silent(text, delegationId);
        return;
      }
      task.terminal = update;
      task.view.result = text;
      task.view.state = kind === "failed" ? "failed" : "ready";
    } else if (!active(task)) {
      record();
      return;
    } else if (kind === "progress") {
      task.view.progress = text;
      if (task.view.state === "requested") task.view.state = "running";
      save(task, update);
      if (!ended()) silent(text, delegationId);
      return;
    } else if (kind === "cancelled") {
      task.view.state = "cancelled";
      task.pending = [];
      save(task, update);
      withdraw(task, "cancelled");
      return;
    } else {
      task.view.state = "question";
    }

    const reason = ended();
    if (reason) {
      task.view.state = "undelivered";
      save(task, update);
      if (!fromDelivery) void notifyUndelivered(task, update, reason);
      return;
    }

    const item = { update, cuts: 0, order: ++enqueueOrder, fromDelivery };
    task.pending.push(item);
    save(task, update);
    offer({ task, item });
  }

  const sink: DelegationSink = { update };

  async function dispatch(task: StoredTask, amend: boolean): Promise<void> {
    const requested = task.task;
    let detail: string | undefined;
    try {
      const answer = amend ? await delegator.amend(requested, sink) : await delegator.start(requested, sink);
      if (answer.accepted) {
        if (task.task === requested && task.view.state === "requested") {
          task.view.state = "running";
          save(task);
        }
        return;
      }
      detail = answer.detail;
    } catch (error) {
      log("warn", `委派失败：${String(error)}`);
    }
    if (task.task !== requested || !active(task)) return;
    update({
      taskId: requested.id, revision: requested.revision, updateId: randomUUID(),
      kind: "failed", text: detail ? `这件事没办成。${detail}` : "这件事暂时没办成，你可以稍后再让我试一次。",
      at: isoTime(clock.now()),
    });
  }

  function request(event: Request): void {
    const { delegationId, amends } = event;
    if (ended() || seen.has(delegationId)) return;
    seen.add(delegationId);
    const startedMs = clock.now();
    const observed = turns();
    const usersAtRequest = observed.filter((turn) => turn.role === "user" && turn.text.trim());
    const atRequest = usersAtRequest.at(-1)?.id ?? 0;
    const assistantThrough = observed.at(-1)?.id ?? 0;
    const explicit = event.task?.trim();
    // An explicit request can dispatch ahead of a draft without consuming the draft's transcripts.
    const previousDraft = [...drafts.values()].at(-1);
    if (previousDraft && previousDraft.through === undefined && atRequest > requestCursor) {
      const beforeLatest = usersAtRequest.at(-2)?.id ?? 0;
      previousDraft.through = Math.max(previousDraft.atRequest, beforeLatest) || atRequest;
      previousDraft.from ??= requestCursor;
    }

    function send(through?: number, from = requestCursor): void {
      const scoped = turns().filter(({ id }) => through === undefined || id <= through);
      const user = scoped.filter((turn) => turn.role === "user" && turn.text.trim());
      const requestTurn = user.at(-1)?.id ?? 0;
      const request = explicit || nativeRequest(scoped, user, from, assistantThrough);
      requestCursor = Math.max(requestCursor, requestTurn);
      const previous = amends ? delegationIds.get(amends) ?? tasks.get(amends) : undefined;
      const amending = previous && active(previous) && !previous.terminal ? previous : undefined;
      const taskId = amending?.task.id ?? randomUUID();
      const revision = (amending?.task.revision ?? 0) + 1;
      const at = isoTime(startedMs);
      const task: StoredTask = amending ?? {
        task: { id: taskId, conversationId, revision, request, context: [], at },
        view: { id: taskId, revision, request, state: "requested", at },
        delegationIds: [], requestTurn, startedMs, pending: [],
      };
      if (amending) {
        withdraw(task, "amended");
        task.pending = [];
      }
      task.task = { id: taskId, conversationId, revision, request, context: history(), at };
      task.view = { id: taskId, revision, request, state: "requested", at };
      task.requestTurn = requestTurn;
      task.startedMs = startedMs;
      task.delegationIds.push(delegationId);
      delegationIds.set(delegationId, task);
      tasks.set(taskId, task);
      save(task);
      void dispatch(task, Boolean(amending));
    }

    if (explicit) {
      send();
    } else {
      const dispatch = () => {
        draft.cancel();
        drafts.delete(delegationId);
        send(draft.through, draft.from);
      };
      const draft: Draft = {
        atRequest,
        from: previousDraft?.through,
        cancel: timers.after(config.transcriptGraceMs, dispatch),
        dispatch,
      };
      drafts.set(delegationId, draft);
    }
  }

  async function cancel(task: StoredTask, reason: string): Promise<void> {
    if (!canCancel(task) || ended()) return;
    task.view.state = "cancelling";
    task.locallyCancelled = true;
    task.pending = [];
    save(task);
    withdraw(task, "cancelled");
    try {
      const answer = await delegator.cancel(task.task.id, reason);
      if (answer.status === "too-late") {
        task.view.state = "undelivered";
        const detail = answer.detail || task.terminal?.text || task.cancellingResult;
        silent(detail ? `用户想取消“${task.task.request}”，但这件事已经办完了：${detail}` : `“${task.task.request}”已经办完了，来不及取消。`);
      } else {
        task.view.state = "cancelled";
      }
    } catch (error) {
      task.view.state = "cancelled";
      log("warn", `取消委派失败：${String(error)}`);
    }
    save(task);
  }

  function cancelFromProvider(event: Cancel): void {
    if (event.delegationId) {
      if (cancelDraft(event.delegationId)) return;
      const task = delegationIds.get(event.delegationId) ?? tasks.get(event.delegationId);
      if (task) {
        void cancel(task, "用户说要取消");
        return;
      }
    }
    const candidates = [...tasks.values()].filter(canCancel);
    const running = candidates.filter(active);
    const hint = normalizedSpeech(event.hint ?? "").replace(/^(?:请|帮我|取消|算了|不用了)+/u, "").trim();
    let target: StoredTask | undefined;
    if (hint) {
      const chars = new Set(Array.from(hint));
      const ranked = candidates.map((task) => {
        const request = normalizedSpeech(task.task.request);
        const score = request.includes(hint) ? 1 + chars.size : [...chars].filter((char) => request.includes(char)).length;
        return { task, score };
      }).sort((a, b) => b.score - a.score);
      if (ranked[0]?.score > (ranked[1]?.score ?? 0)) target = ranked[0].task;
    }
    target ??= running.length === 1 ? running[0] : undefined;
    if (target) void cancel(target, "用户说要取消");
    else if (candidates.length) silent(`请问用户想取消哪件事：${candidates.map(({ task }) => task.request).join("、")}。`);
    else if (drafts.size === 1) cancelDraft((drafts.keys().next().value ?? invariantFailure("Expected drafts.keys")));
  }

  function cancelDraft(delegationId: string): boolean {
    const draft = drafts.get(delegationId);
    if (!draft) return false;
    draft.cancel();
    drafts.delete(delegationId);
    const lastUser = turns().findLast((turn) => turn.role === "user");
    requestCursor = Math.max(requestCursor, draft.through ?? lastUser?.id ?? 0);
    return true;
  }

  function settle(insert: TaskInsert, outcome: Outcome, reason?: string): Promise<void> | undefined {
    const { task, item } = insert;
    if (!task.pending.includes(item)) return;
    task.pending = task.pending.filter((pending) => pending !== item);
    if (outcome === "heard") store.markSpoken(conversationId, item.update.updateId);
    if (isShownResult(task, item)) {
      task.view.state = outcome;
    } else if (!task.terminal) {
      task.view.state = "question";
    }
    save(task);
    if (outcome === "undelivered" && !item.fromDelivery) return notifyUndelivered(task, item.update, reason ?? outcome);
  }

  function isShownResult(task: StoredTask, item: StoredItem): boolean {
    return (task.latestResultId ?? task.terminal?.updateId) === item.update.updateId;
  }

  function restore(): void {
    const recover: DelegationTask[] = [];
    const pending: TaskInsert[] = [];
    for (const task of tasks.values()) {
      for (const item of [...task.pending]) {
        if (store.isSpoken(conversationId, item.update.updateId)) settle({ task, item }, "heard");
        else pending.push({ task, item });
      }
      if (active(task) || task.pending.length > 0) recover.push(task.task);
    }
    pending.sort((a, b) => (a.item.order ?? 0) - (b.item.order ?? 0));
    for (const item of pending) offer(item);
    if (recover.length) void attempt("恢复委派", () => delegator.recover(recover, sink));
  }

  return {
    request, update, cancelFromProvider, settle, restore,
    cancelById(id: string) {
      const task = tasks.get(id);
      if (task) void cancel(task, "用户在通话中取消了任务");
    },
    views: () => [...tasks.values()].map(({ view }) => ({ ...view })),
    running: () => [...tasks.values()].filter(active).map(({ task }) => task.request),
    speaking({ task, item }: TaskInsert) {
      if (task.terminal && !isShownResult(task, item)) return;
      task.view.state = "speaking";
      save(task);
    },
    requeue({ task, item }: TaskInsert, count: boolean) {
      if (count) item.cuts++;
      item.order = ++enqueueOrder;
      if (!task.terminal || isShownResult(task, item)) {
        task.view.state = item.update.kind === "question" ? "question" : item.update.kind === "failed" ? "failed" : "ready";
      }
      save(task);
    },
    find: (id: string) => tasks.get(id),
    supplement(task: StoredTask, update: DelegationUpdate) {
      const item = { update, cuts: 0, order: ++enqueueOrder, fromDelivery: true, supplement: true };
      task.latestResultId = update.updateId;
      task.view.result = update.text;
      task.view.state = "ready";
      task.pending.push(item);
      processed.add(update.updateId);
      save(task, update);
      offer({ task, item });
    },
    markDelivery({ task, item }: TaskInsert) {
      item.fromDelivery = true;
      save(task);
    },
    dispatchDrafts() {
      for (const draft of drafts.values()) draft.dispatch();
    },
  };
}
