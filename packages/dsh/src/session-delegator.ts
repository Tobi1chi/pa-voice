import { createRequire } from "node:module";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { SessionSeq } from "@deepseek-ai/dsh-session";
import type { Session, TurnEndReason, UserMessage } from "@deepseek-ai/dsh-session";
import { systemClock } from "@pa-voice/core";
import type { Clock, DelegationSink, DelegationTask, DelegationUpdate, Delegator, HistoryTurn } from "@pa-voice/core";
import { clip, taskText } from "./delegation-text.ts";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap { "pa-voice": { kind: "pa-voice"; form: "notice"; summary: string } }
}

// Resolve from the DSH host so pnpm's isolated layout uses the message factory from its agent.
const hostRequire = createRequire(import.meta.resolve("@deepseek-ai/dsh-agent"));
const { createUserMessage } = hostRequire("@deepseek-ai/dsh-llm/message") as {
  createUserMessage(input: Pick<UserMessage, "content" | "source">): UserMessage;
};

function requestId(task: DelegationTask): UserMessage["id"] {
  return `pa-voice:${task.id}:${task.revision}` as UserMessage["id"];
}

function userMessage(text: string, id?: UserMessage["id"]): UserMessage {
  const message = createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
  return id ? Object.freeze({ ...message, id }) : message;
}

function messageText(message: { content: readonly { type: string }[] }): string {
  return message.content.filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map(({ text }) => text.trim()).filter(Boolean).join("\n");
}

export function recentSessionTurns(agent: Agent, limit = 8): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  for (const message of agent.session.deriveMessages().reverse()) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = messageText(message);
    if (!text) continue;
    turns.push({ role: message.role, text });
    if (turns.length >= limit) break;
  }
  return turns.reverse();
}

interface Job {
  task: DelegationTask;
  sink: DelegationSink;
  agent: Agent;
  turn?: number;
  lastText?: string;
  active: boolean;
}

function answerInLog(session: Session, id: UserMessage["id"]): { text?: string; end?: TurnEndReason } {
  let currentTurn: number | undefined;
  let turn: number | undefined;
  let text: string | undefined;
  for (let index = 0; index < session.seq; index++) {
    const event = session.eventAt(SessionSeq(index));
    if (!event) continue;
    if (event.type === "turn/start") currentTurn = event.data.turn;
    if (event.type === "user/message" && event.data.id === id) turn = currentTurn;
    if (event.type === "assistant/message" && turn === event.data.turn && !event.data.interrupted) {
      text = messageText(event.data.message) || text;
    }
    if (event.type === "turn/end") {
      if (turn === event.data.turn) return { text, end: event.data.reason };
      currentTurn = undefined;
    }
  }
  return { text };
}

function isCancelled(reason?: TurnEndReason): boolean {
  return reason?.kind === "aborted";
}

export function createSessionDelegator(options: {
  ctx: Pick<Context, "on">;
  agent: () => Agent | undefined;
  clock?: Clock;
  log?: (level: "warn", message: string) => void;
}): Delegator & { dispose(): Promise<void> } {
  const { ctx, agent: getAgent, clock = systemClock, log = () => {} } = options;
  const jobs = new Map<string, Job>();
  const unclaimed = new Map<UserMessage["id"], Job>();
  let disposed = false;

  function update(task: DelegationTask, sink: DelegationSink, kind: DelegationUpdate["kind"], text: string): void {
    sink.update({
      taskId: task.id, revision: task.revision, updateId: `dsh:${requestId(task)}:answer`,
      kind, text, at: new Date(clock.now()).toISOString(),
    });
  }

  const stopClaimed = ctx.on("agent/inbox/claimed", ({ agent, message, turn }) => {
    const job = unclaimed.get(message.id);
    if (!job || job.agent !== agent) return;
    unclaimed.delete(message.id);
    if (job.active) job.turn = turn;
  });

  const stopSession = ctx.on("session/event", (session, event) => {
    if (event.type !== "assistant/message" && event.type !== "turn/end") return;
    for (const job of jobs.values()) {
      if (!job.active || job.agent.session !== session || job.turn !== event.data.turn) continue;
      if (event.type === "assistant/message") {
        if (!event.data.interrupted) job.lastText = messageText(event.data.message) || job.lastText;
        continue;
      }
      job.active = false;
      const reason = event.data.reason;
      if (isCancelled(reason)) update(job.task, job.sink, "cancelled", "刚才那件事取消了。");
      else if (reason.kind === "completed" && job.lastText) update(job.task, job.sink, "result", job.lastText);
      else update(job.task, job.sink, "failed", "刚才那件事没做完，要我再试一次吗？");
    }
  });

  async function submit(task: DelegationTask, sink: DelegationSink, amend: boolean) {
    const previous = jobs.get(task.id);
    if (previous && previous.task.revision >= task.revision) {
      if (task.revision === previous.task.revision) previous.sink = sink;
      return { accepted: true };
    }
    const agent = disposed ? undefined : getAgent();
    if (!agent) return { accepted: false, detail: "主会话还没启动，暂时办不了这件事。" };
    const steer = amend && previous?.active && previous.agent === agent && previous.turn !== undefined && agent.status === "running";
    const message = userMessage(taskText(task, amend ? previous?.task.request ?? "上一条语音请求" : undefined), requestId(task));
    const job: Job = { task, sink, agent, active: true };
    if (previous) {
      previous.active = false;
      unclaimed.delete(requestId(previous.task));
    }
    jobs.set(task.id, job);
    unclaimed.set(message.id, job);
    try {
      if (steer) agent.steer(message);
      else agent.followup(message);
    } catch {
      jobs.delete(task.id);
      unclaimed.delete(message.id);
      log("warn", "主会话没能接收语音请求。");
      return { accepted: false, detail: "主会话暂时无法接收这条语音请求。" };
    }
    return { accepted: true };
  }

  function inject(text: string): void {
    try {
      if (!disposed) getAgent()?.inject(createUserMessage({
        source: { kind: "pa-voice", form: "notice", summary: "通话未播结果" },
        content: [{ type: "text", text }],
      }));
    } catch {
      log("warn", "语音通话内容没能存入主会话。");
    }
  }

  return {
    id: "dsh-session",
    start: (task, sink) => submit(task, sink, false),
    amend: (task, sink) => submit(task, sink, true),
    async cancel(taskId) {
      const job = jobs.get(taskId);
      if (!job) return { status: "unknown" };
      if (!job.active) return { status: "too-late", detail: job.lastText };
      job.active = false;
      unclaimed.delete(requestId(job.task));
      return { status: "requested" };
    },
    async recover(tasks, sink) {
      for (const task of tasks) {
        const job = jobs.get(task.id);
        if (job?.active && job.task.revision === task.revision) {
          job.sink = sink;
          continue;
        }
        const agent = getAgent();
        const answer = agent && answerInLog(agent.session, requestId(task));
        if (isCancelled(answer?.end)) update(task, sink, "cancelled", "刚才那件事取消了。");
        else if (answer?.text) update(task, sink, "result", answer.text);
        else update(task, sink, "failed", "刚才重启了一下，那件事没做完，要我重新来吗？");
      }
    },
    async undelivered(result) {
      const request = result.request ? clip(result.request, 80) + "\n" : "";
      inject("【通话未播结果】" + request + clip(result.text, 500));
    },
    async dispose() {
      disposed = true;
      jobs.clear();
      unclaimed.clear();
      await Promise.all([stopClaimed(), stopSession()]);
    },
  };
}
