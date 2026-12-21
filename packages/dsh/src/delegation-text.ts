import type { DelegationTask } from "@pa-voice/core";

export const voiceAnswerHint = "主人正在语音通话，请用一两句口语直接给出答案，别先说要去查，也别用 Markdown。缺少信息时简短问一句。";

export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export function taskText(task: DelegationTask, correction?: string): string {
  const request = correction === undefined
    ? task.request
    : `更正一下刚才的请求“${clip(correction, 140)}”。${task.request}`;
  return `${request}\n${voiceAnswerHint}`;
}
