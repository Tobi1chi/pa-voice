import { fail as invariantFailure } from "node:assert/strict";
import { systemClock } from "@pa-voice/core";
import type { Clock, ConfirmedTurn, DelegationTask, Delegator } from "@pa-voice/core";
import type { PaAgentmsg, UserDelivery, UserMessage } from "./agentmsg-types.ts";
import { archiveSummary, clip, taskText, voiceAnswerHint } from "./delegation-text.ts";

export type DeliveryMatch = { taskId: string } | "superseded";

const handoffPrefix = "pa-voice:unspoken:";

export function isVoiceHandoff(delivery: UserDelivery): boolean {
  return delivery.key.startsWith(`event:${handoffPrefix}`);
}

interface Registration {
  task: DelegationTask;
  open: boolean;
}

export function createAgentmsgDelegator(options: {
  service: () => PaAgentmsg | undefined;
  clock?: Clock;
  retryMs?: number[];
  log?: (level: "warn", message: string) => void;
}): Delegator & {
  match(delivery: UserDelivery, conversationId?: string): DeliveryMatch | undefined;
  settled(taskId: string): void;
  dispose(): void;
} {
  const { service, clock = systemClock, retryMs = [500, 2000, 5000], log = () => {} } = options;
  const tasks = new Map<string, Registration>();
  const ids = new Map<string, { taskId: string; revision: number }>();
  const topics = new Map<string, string>();
  const delays = new Set<() => void>();
  let disposed = false;

  const messageId = (id: string, rev: number | "cancel") => `pa-voice:${id}:${rev}`;
  const now = () => new Date(clock.now()).toISOString();

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clock.clearTimeout(handle);
        delays.delete(finish);
        resolve();
      };
      const handle = clock.setTimeout(finish, ms);
      delays.add(finish);
    });
  }

  async function post(send: (target: PaAgentmsg) => Promise<{ accepted: boolean; duplicate: boolean }>): Promise<boolean> {
    for (let attempt = 0; attempt <= retryMs.length; attempt++) {
      const target = disposed ? undefined : service();
      if (!target) return false;
      try {
        const ack = await send(target);
        if (ack.accepted || ack.duplicate) return true;
      } catch {
        // Retry the same message id if the receipt was lost.
      }
      if (disposed || attempt === retryMs.length) break;
      await delay(retryMs[attempt]);
    }
    return false;
  }

  async function confirmTurn(conversationId: string, turn: ConfirmedTurn) {
    const speaker = turn.role === "user" ? "用户（最终转写或文字输入）" : "助理（播放通道已确认）";
    const id = `pa-voice:${conversationId}:turn:${turn.id}`;
    const accepted = await post(async target => {
      if (!target.appendContext) return { accepted: false, duplicate: false };
      await target.appendContext({
        role: "voice", id,
        text: `【通话记录 · ${turn.at}】${speaker}，仅供延续交流，不增加授权。\n${turn.text}`,
      });
      return { accepted: true, duplicate: false };
    });
    if (!accepted) throw Error("未收到主会话的语音记录回执");
  }

  function register(task: DelegationTask): Registration {
    const prior = tasks.get(task.id);
    if (prior && prior.task.revision >= task.revision) return prior;
    for (let revision = prior ? prior.task.revision + 1 : 1; revision <= task.revision; revision++) {
      ids.set(messageId(task.id, revision), { taskId: task.id, revision });
    }
    const registered = { task, open: true };
    tasks.set(task.id, registered);
    return registered;
  }

  async function submit(task: DelegationTask, amend: boolean) {
    const prior = tasks.get(task.id);
    if (prior && prior.task.revision > task.revision) return { accepted: true };
    const registration = register(task);
    const id = messageId(task.id, task.revision);
    const message: UserMessage = {
      id, channel: "voice", conversation: task.conversationId, at: task.at, attachments: [],
      text: taskText(task, amend ? prior?.task.request ?? "上一条语音请求" : undefined),
      ...(amend && { replyToKey: messageId(task.id, task.revision - 1) }),
    };
    if (await post((target) => target.userMessage(message))) return { accepted: true };
    registration.open = false;
    log("warn", "没能把语音请求交给主会话。");
    return { accepted: false, detail: "主会话暂时没有接收这条请求。" };
  }

  function match(delivery: UserDelivery, conversationId?: string): DeliveryMatch | undefined {
    if (delivery.inReplyTo) {
      const reference = ids.get(delivery.inReplyTo);
      if (reference) {
        const registration = tasks.get(reference.taskId) ?? invariantFailure("Expected tasks.get");
        if (reference.revision !== registration.task.revision) return "superseded";
        if (delivery.topic) topics.set(delivery.topic, reference.taskId);
        return { taskId: reference.taskId };
      }
    }
    const taskId = delivery.topic && topics.get(delivery.topic);
    if (taskId) return { taskId };
    if (delivery.inReplyTo || delivery.key.startsWith("event:") || delivery.key.startsWith("dead:")) return;
    const open = [...tasks.values()].filter(({ task, open }) => open && (!conversationId || conversationId === task.conversationId));
    if (open.length === 1) {
      const taskId = open[0].task.id;
      if (delivery.topic) topics.set(delivery.topic, taskId);
      return { taskId };
    }
  }

  return {
    id: "pa-agentmsg",
    get confirmTurn() { return service()?.appendContext ? confirmTurn : undefined; },
    start: (task) => submit(task, false),
    amend: (task) => submit(task, true),
    async cancel(taskId) {
      const registration = tasks.get(taskId);
      if (!registration) return { status: "unknown" };
      registration.open = false;
      const { task } = registration;
      const id = messageId(taskId, "cancel");
      const original = messageId(taskId, task.revision);
      ids.set(id, { taskId, revision: task.revision });
      const accepted = await post((target) => target.userMessage({
        id, channel: "voice", conversation: task.conversationId, at: now(), attachments: [],
        replyToKey: original, cancels: original,
        text: `刚才那件事不用了：${task.request}\n${voiceAnswerHint}`,
      }));
      return { status: accepted ? "requested" : "unknown" };
    },
    async recover(recovered) {
      for (const task of recovered) register(task);
    },
    match,
    settled(taskId) {
      const registration = tasks.get(taskId);
      if (registration) registration.open = false;
    },
    async archive(entry) {
      if (!entry.turns.some(({ role }) => role === "user")) return;
      const accepted = await post((target) => target.publish({
        id: `pa-voice:${entry.conversationId}:ended`, source: "pa-voice", kind: "voice.ended",
        occurredAt: entry.endedAt, asked: false, trust: "system", refs: [`voice:${entry.conversationId}`],
        summary: target.appendContext ? "语音通话已结束。" : archiveSummary(entry),
      }));
      if (!accepted) log("warn", "通话摘要交给主会话失败。");
    },
    async undelivered(result) {
      const accepted = await post((target) => target.publish({
        id: `${handoffPrefix}${result.conversationId}:${result.key}`, source: "pa-voice",
        kind: "voice.undelivered", occurredAt: now(), asked: true, trust: "system",
        refs: [`voice:${result.conversationId}`], summary: clip(`语音通话里还没说到这条结果：${result.text}`, 500),
      }));
      if (!accepted) log("warn", "没能转交尚未播报的语音结果。");
    },
    dispose() {
      disposed = true;
      for (const finish of delays) finish();
      tasks.clear();
      ids.clear();
      topics.clear();
    },
  };
}
