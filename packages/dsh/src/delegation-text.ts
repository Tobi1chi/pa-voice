import type { DelegationTask } from "@pa-voice/core";

export const voiceAnswerHint = "【通话转交·正文用一两句口语作答】";

export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export function taskText(task: DelegationTask, correction?: string): string {
  const changed = correction === undefined ? "" : `更正“${clip(correction, 80)}”。`;
  return voiceAnswerHint + changed + task.request;
}
