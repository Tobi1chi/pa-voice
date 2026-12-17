import { fail as invariantFailure } from "node:assert/strict";
import type { ConversationArchive, DelegationTask } from "@pa-voice/core";

export const voiceAnswerHint = "主人正在语音通话，请用一两句口语直接给出答案，别先说要去查，也别用 Markdown。缺少信息时简短问一句。";

export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export function taskText(task: DelegationTask, correction?: string): string {
  const request = correction === undefined
    ? task.request
    : `更正一下刚才的请求“${clip(correction, 140)}”。${task.request}`;
  const current = task.request.replace(/\s+/gu, "");
  const recent = task.context.slice(-4)
    .filter(({ role, text }) => text.trim() && !(role === "user" && current.includes(text.replace(/\s+/gu, ""))))
    .map(({ role, text }) => `${role === "user" ? "主人" : "你"}说“${clip(text.replace(/\s+/gu, " "), 100)}”`);
  const context = recent.length ? `\n（正在语音通话。刚才聊到：${recent.join("；")}。）` : "";
  return `${request}${context}\n${voiceAnswerHint}`;
}

export function archiveSummary(entry: ConversationArchive): string {
  const seconds = Math.max(0, Math.round((Date.parse(entry.endedAt) - Date.parse(entry.startedAt)) / 1000));
  const duration = seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  const requests = entry.tasks.map(({ request }) => clip(request, 70));
  const answers = entry.tasks.filter(({ result }) => result).map(({ request, result }) => `${clip(request, 45)}：${clip((result ?? invariantFailure("Expected result")), 75)}`);
  const user = entry.turns.filter(({ role }) => role === "user").map(({ text }) => clip(text, 90)).slice(-2);
  const discussion = requests.length ? `主人请我处理${clip(requests.join("、"), 180)}。` : `和主人聊了这些：${user.join("、")}。`;
  const finished = answers.length ? `已有结果：${clip(answers.join("；"), 220)}。` : requests.length ? "通话结束时还没有结果。" : "";
  return clip(`语音通话约 ${duration}。${discussion}${finished}`, 500);
}

export function archiveTranscript(entry: ConversationArchive): string {
  const recent = entry.turns.slice(-12).map(({ role, text }) => `${role === "user" ? "主人" : "助理"}：${clip(text, 180)}`);
  return [archiveSummary(entry), ...recent].join("\n");
}
