import { fail as invariantFailure } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isBackchannel, normalizedSpeech, type createTimers, type VoiceConfig } from "./config.ts";
import type { PlaybackOutput } from "./playback.ts";
import { shortenSpeech, verbatimText } from "./speech-text.ts";
import type { StoredTask, VoiceStore } from "./store.ts";
import type { createTasks, TaskInsert } from "./tasks.ts";
import type { Clock, ContextUpdate, DeliveryResult, UserDelivery, VoiceProviderSession } from "./types.ts";

interface Insert {
  text: string;
  urgent: boolean;
  task?: TaskInsert;
  cuts: number;
  sharedRemainder?: boolean;
}

interface Speaking {
  item: Insert;
  update: ContextUpdate;
  fallback: boolean;
  output?: PlaybackOutput;
  attempt: number;
  cancelTimeout?: () => void;
}

interface PendingDelivery {
  promise: Promise<DeliveryResult>;
  resolve: (result: DeliveryResult) => void;
  cancelTimeout: () => void;
  item?: Insert;
}

const heard: DeliveryResult = { delivered: true, channel: "voice" };
const cancelledByUser: DeliveryResult = { ...heard, reason: "cancelled-by-user" };

export function createInserts(options: {
  store: VoiceStore;
  conversationId: string;
  clock: Clock;
  config: VoiceConfig;
  timers: ReturnType<typeof createTimers>;
  backchannels: Set<string>;
  verbatim: boolean;
  tasks: () => ReturnType<typeof createTasks>;
  now: () => string;
  live: () => VoiceProviderSession | undefined;
  canSpeak: () => boolean;
  attached: () => boolean;
  playing: () => boolean;
  interrupt: () => void;
  changed: () => void;
  ended: () => string | undefined;
  silent: (text: string) => void;
  log: (level: "warn", message: string) => void;
}) {
  const {
    store, conversationId, clock, config, timers, backchannels, verbatim,
    tasks, now, live, canSpeak, attached, playing, interrupt, changed, ended, silent, log,
  } = options;
  const queue: Insert[] = [];
  const deliveries = new Map<string, PendingDelivery>();
  const discardedInjects = new Set<string>();
  const handoffs: Promise<void>[] = [];
  let current: Speaking | undefined;
  let quietSince = clock.now();
  let cancelGap: (() => void) | undefined;

  function offer(task: TaskInsert): void {
    const { update, cuts } = task.item;
    const delivery = deliveries.get(update.updateId);
    if (store.isSpoken(null, update.updateId)) {
      tasks().settle(task, "heard");
      if (delivery) resolveDelivery(update.updateId, heard);
      return;
    }
    if (delivery?.item) {
      tasks().markDelivery(task);
      delivery.item.task = task;
      delivery.item.text = update.text;
      delivery.item.urgent ||= Boolean(update.urgent);
    } else {
      const item = { task, text: update.text, urgent: Boolean(update.urgent), cuts };
      if (delivery) delivery.item = item;
      queue.push(item);
    }
    changed();
  }

  function withdraw(task: StoredTask, reason: string): void {
    const result = task.locallyCancelled ? cancelledByUser : { delivered: false, reason };
    for (let index = queue.length - 1; index >= 0; index--) {
      if (queue[index].task?.task !== task) continue;
      resolveBound(queue[index], result);
      queue.splice(index, 1);
    }
    if (current?.item.task?.task === task) {
      const item = (takeCurrent() ?? invariantFailure("Expected takeCurrent")).item;
      quietSince = clock.now();
      resolveBound(item, result);
      interrupt();
    }
    changed();
  }

  function speakText(item: Insert): { text: string; rest: string[] } {
    const task = item.task?.item.supplement ? undefined : item.task?.task;
    const kind = item.task?.item.update.kind;
    const hints: string[] = [];
    let bridge = "";
    if (task) {
      const otherSpeech = store.readTurns(conversationId).some(({ role, id, text }) => {
        const spoken = normalizedSpeech(text);
        return role === "user" && id > task.requestTurn && spoken && !isBackchannel(text, backchannels)
          && !normalizedSpeech(task.task.request).includes(spoken);
      });
      if (clock.now() - task.startedMs >= config.lateMs || otherSpeech) {
        const phrase = `对了，刚才你让我处理“${verbatimText(task.task.request)}”这件事，有消息了。`;
        if (verbatim) bridge = phrase;
        const request = task.task.request.replaceAll("【", "（").replaceAll("】", "）");
        hints.push(`先用“对了”自然接回用户刚才的请求“${request}”。`);
      }
    }
    if (kind === "question") hints.push("自然地向用户确认下面的问题。");
    if (kind === "failed") hints.push("用自然的口吻说明这件事没办成。");
    if (!task) hints.push("自然地把这条消息告诉用户。");
    const prefix = hints.length ? `【${hints.join("")}】` : "";
    if (verbatim) return { text: prefix + bridge + verbatimText(item.text), rest: [] };
    return shortenSpeech(prefix, item.text);
  }

  function takeCurrent(): Speaking | undefined {
    const spoken = current;
    if (spoken) {
      current = undefined;
      spoken.cancelTimeout?.();
      discardedInjects.add(spoken.update.id);
    }
    return spoken;
  }

  function complete(item: Insert, outcome: "heard" | "undelivered", reason?: string): void {
    if (item.task) {
      if (outcome === "heard") store.markSpoken(null, item.task.item.update.updateId);
      const promise = tasks().settle(item.task, outcome, reason);
      if (promise && ended()) handoffs.push(promise);
    }
    resolveBound(item, outcome === "heard" && !ended() ? heard : { delivered: false, reason: ended() ?? reason ?? "undelivered" });
  }

  function settleCurrent(kind: "cut" | "loss"): void {
    const spoken = takeCurrent();
    if (!spoken) return;
    const { output, item } = spoken;
    const played = output?.playedMs ?? 0;
    const ratio = output?.totalMs ? played / output.totalMs : 0;
    quietSince = clock.now();
    const freeRetry = kind === "loss" && played === 0;
    if (output?.ended || ratio >= config.heardRatio || (!freeRetry && item.cuts >= 1)) {
      complete(item, "heard");
    } else if (ended()) {
      complete(item, "undelivered", ended());
    } else {
      if (!freeRetry) {
        item.cuts++;
        const preview = item.text.length > 1100 ? item.text.slice(0, 1100).replace(/[\uD800-\uDBFF]$/, "") + "…" : item.text;
        silent(`刚才这条消息被打断了，用户只听到一部分。等合适时再说：${preview}`);
      }
      if (item.task) tasks().requeue(item.task, !freeRetry);
      queue.push(item);
    }
  }

  async function injectSpeak(spoken: Speaking): Promise<void> {
    const target = live();
    if (!target || current !== spoken) return;
    const attempt = ++spoken.attempt;
    const missed = () => {
      if (current !== spoken || spoken.output || spoken.attempt !== attempt) return;
      spoken.cancelTimeout?.();
      if (attempt === 1) {
        void injectSpeak(spoken);
      } else {
        takeCurrent();
        quietSince = clock.now();
        complete(spoken.item, "undelivered", "speak-timeout");
        changed();
      }
    };
    spoken.cancelTimeout = timers.after(config.speakTimeoutMs, missed);
    try {
      await target.inject(spoken.update);
    } catch (error) {
      log("warn", `注入语音失败：${String(error)}`);
      missed();
    }
  }

  function pump(): void {
    cancelGap?.();
    cancelGap = undefined;
    if (!canSpeak() || !queue.length) return;
    const priority = (item: Insert) => item.urgent ? 2 : item.task?.item.update.kind === "question" ? 1 : 0;
    const next = queue.reduce((chosen, item) => priority(item) > priority(chosen) ? item : chosen);
    if (next.urgent && (playing() || current) && !current?.item.urgent) {
      interrupt();
      if (current && !current.output) settleCurrent("loss");
      if (!canSpeak() || !queue.includes(next)) return;
    } else {
      if (current || playing()) return;
      const remaining = quietSince + config.gapMs - clock.now();
      if (remaining > 0) {
        cancelGap = timers.after(remaining, changed);
        return;
      }
    }

    queue.splice(queue.indexOf(next), 1);
    const delegationId = next.task?.item.supplement ? undefined : next.task?.task.delegationIds.at(-1);
    const { text, rest } = speakText(next);
    const update = { id: randomUUID(), mode: "speak" as const, text, delegationId };
    const spoken: Speaking = { item: next, update, fallback: true, attempt: 0 };
    current = spoken;
    if (next.task) tasks().speaking(next.task);
    if (!next.sharedRemainder && rest.length) {
      next.sharedRemainder = true;
      for (const piece of rest) silent(piece);
    }
    void injectSpeak(spoken);
  }

  function resolveDelivery(key: string, result: DeliveryResult): void {
    const pending = deliveries.get(key);
    if (!pending) return;
    deliveries.delete(key);
    pending.cancelTimeout();
    if (result.delivered) store.markSpoken(null, key);
    store.settleDelivery(conversationId, key, result);
    pending.resolve(result);
  }

  function resolveBound(item: Insert, result: DeliveryResult): void {
    for (const [key, delivery] of deliveries) {
      if (delivery.item === item) resolveDelivery(key, result);
    }
  }

  function deliver(delivery: UserDelivery, { taskId }: { taskId?: string } = {}): Promise<DeliveryResult> {
    const { key } = delivery;
    const pending = deliveries.get(key);
    if (pending) return pending.promise;
    const matched = taskId ? tasks().find(taskId) : undefined;
    if (matched?.locallyCancelled) {
      return Promise.resolve(cancelledByUser);
    }
    if (!store.closed && store.isSpoken(null, key)) return Promise.resolve(heard);
    if (!attached() || ended()) return Promise.resolve({ delivered: false, reason: ended() ?? "no-peer" });

    const hasKey = (item: Insert | undefined) => item?.task?.item.update.updateId === key;
    const existing = hasKey(current?.item) ? current?.item : queue.find(hasKey);
    const task = matched?.view.state === "cancelled" ? undefined : matched;
    store.recordDelivery(conversationId, delivery);
    const { promise, resolve } = Promise.withResolvers<DeliveryResult>();
    const entry: PendingDelivery = {
      promise, resolve,
      cancelTimeout: timers.after(config.deliverTimeoutMs, () => {
        const item = entry.item;
        if (!item) {
          resolveDelivery(key, { delivered: false, reason: "delivery-timeout" });
          return;
        }
        const index = queue.indexOf(item);
        if (index >= 0) queue.splice(index, 1);
        if (current?.item === item) {
          takeCurrent();
          quietSince = clock.now();
          interrupt();
        }
        complete(item, "undelivered", "delivery-timeout");
        changed();
      }),
    };
    deliveries.set(key, entry);
    if (existing) {
      entry.item = existing;
      tasks().markDelivery((existing.task ?? invariantFailure("Expected existing.task")));
    } else if (task) {
      const update = { taskId: task.task.id, revision: task.task.revision, updateId: key, kind: "result" as const,
        text: delivery.text, urgent: delivery.urgent, at: now() };
      if (task.terminal) tasks().supplement(task, update);
      else tasks().update(update, true);
    } else {
      entry.item = { text: delivery.text, urgent: delivery.urgent, cuts: 0 };
      queue.push(entry.item);
    }
    changed();
    return promise;
  }

  return {
    offer, withdraw, deliver, pump,
    get queued() { return queue.length; },
    get hasOutput() { return Boolean(current?.output); },
    resetGap() { quietSince = clock.now(); },
    resetProvider() { discardedInjects.clear(); },
    shouldDrop(injectId?: string) { return Boolean(injectId && discardedInjects.has(injectId)); },
    blockFallback() {
      if (current) current.fallback = false;
    },
    outputStarted(output: PlaybackOutput) {
      if (current && !current.output &&
          (output.injectId === current.update.id || (!output.injectId && current.fallback))) {
        current.output = output;
        current.cancelTimeout?.();
      }
    },
    outputSettled(output: PlaybackOutput) {
      if (current?.output === output) settleCurrent("cut");
    },
    stop(kind: "cut" | "loss") {
      if (current && (kind === "loss" || current.output)) settleCurrent(kind);
    },
    close(reason: string) {
      for (const item of queue.splice(0)) complete(item, "undelivered", reason);
      for (const key of deliveries.keys()) resolveDelivery(key, { delivered: false, reason });
      return handoffs;
    },
  };
}
