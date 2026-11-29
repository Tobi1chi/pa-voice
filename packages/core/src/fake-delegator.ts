import { isoTime, systemClock } from "./config.ts";
import type { Clock, DelegationSink, DelegationTask, DelegationUpdate, Delegator } from "./types.ts";

export interface FakeDelegationReply {
  text: string;
  kind?: "result" | "question" | "failed";
  progress?: string;
  urgent?: boolean;
}

interface FakeDelegatorOptions {
  clock?: Clock;
  delayMs?: number;
  script?: (task: DelegationTask) => string | FakeDelegationReply;
}

interface Job {
  task: DelegationTask;
  sink: DelegationSink;
  timers: unknown[];
  done: boolean;
  cancelled: boolean;
}

function cannedReply({ request }: DelegationTask): FakeDelegationReply {
  if (/提醒/u.test(request)) return { text: `好，演示里已经记下这条提醒：“${request}”。` };
  if (/天气/u.test(request)) return { text: "演示天气是晴到多云，气温二十四度。出门可以带一件薄外套。" };
  if (/预订|订票|订餐/u.test(request)) return { text: "演示里找到了可选的预订时段。你想选上午十点还是下午两点？", kind: "question" };
  return { text: `“${request}”的演示结果出来了。可以先看第一项，它最符合你刚才说的条件。` };
}

export function createFakeDelegator(options: FakeDelegatorOptions = {}): Delegator & { dispose(): void } {
  const { clock = systemClock, delayMs = 2400, script = cannedReply } = options;
  const jobs = new Map<string, Job>();

  function emit(job: Job, kind: DelegationUpdate["kind"], text: string, urgent?: boolean): void {
    const { id, revision } = job.task;
    job.sink.update({ taskId: id, revision, updateId: `fake:${id}:${revision}:${kind}`, kind, text, urgent, at: isoTime(clock.now()) });
  }

  function clear(job: Job): void {
    for (const timer of job.timers) clock.clearTimeout(timer);
    job.timers = [];
  }

  async function submit(task: DelegationTask, sink: DelegationSink): Promise<{ accepted: boolean }> {
    const previous = jobs.get(task.id);
    if (previous && previous.task.revision >= task.revision) {
      if (previous.task.revision === task.revision) previous.sink = sink;
      return { accepted: true };
    }
    const reply = script(task);
    const plan = typeof reply === "string" ? { text: reply } : reply;
    if (previous) clear(previous);
    const job: Job = { task, sink, timers: [], done: false, cancelled: false };
    jobs.set(task.id, job);
    job.timers.push(
      clock.setTimeout(() => emit(job, "progress", plan.progress ?? "正在处理，稍等一下。"), delayMs / 2),
      clock.setTimeout(() => {
        clear(job);
        job.done = plan.kind !== "question";
        emit(job, plan.kind ?? "result", plan.text, plan.urgent);
      }, delayMs),
    );
    return { accepted: true };
  }

  return {
    id: "fake",
    start: submit,
    amend: submit,
    async cancel(taskId) {
      const job = jobs.get(taskId);
      if (!job) return { status: "unknown" };
      if (job.cancelled) return { status: "cancelled" };
      if (job.done) return { status: "too-late" };
      job.cancelled = job.done = true;
      clear(job);
      emit(job, "cancelled", "已取消。");
      return { status: "cancelled" };
    },
    async recover(tasks, sink) {
      for (const task of tasks) {
        const job = jobs.get(task.id);
        if (job?.task.revision === task.revision) job.sink = sink;
      }
    },
    dispose() {
      for (const job of jobs.values()) clear(job);
      jobs.clear();
    },
  };
}
