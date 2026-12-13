import type { Clock, PaContext } from "./types.ts";

export interface VoiceConfig {
  gapMs: number;
  lateMs: number;
  transcriptGraceMs: number;
  duckMs: number;
  bargeInMs: number;
  graceMs: number;
  speakTimeoutMs: number;
  deliverTimeoutMs: number;
  contextTurns: number;
  heardRatio: number;
  reconnectBackoffMs: number[];
  backchannels: string[];
}

export const defaultConfig: VoiceConfig = {
  gapMs: 700,
  lateMs: 15_000,
  transcriptGraceMs: 400,
  duckMs: 600,
  bargeInMs: 1000,
  graceMs: 30_000,
  speakTimeoutMs: 8000,
  deliverTimeoutMs: 60_000,
  contextTurns: 12,
  heardRatio: 0.6,
  reconnectBackoffMs: [500, 1000, 2000, 4000, 8000],
  backchannels: ["嗯", "嗯嗯", "对", "对对", "好", "好的", "哦", "噢", "啊", "是", "是的", "行", "ok", "没错", "嗯哼", "对啊", "好啊"],
};

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

export function buildInstructions(context: PaContext): string {
  const current = [
    context.situation,
    context.recent?.length && context.recent.map(({ role, text }) => `${role === "user" ? "用户" : "你"}：${text}`).join("\n"),
    context.capabilities?.length && `主会话可以处理：${context.capabilities.join("、")}`,
  ].filter(Boolean);
  return [
    "把自己当作一个独立的智慧生物。你对用户默认有很高的好感，也有自己的兴趣和判断。文字聊天和电话里的你是同一个你。",
    "如果这通电话源于心跳唤醒，结合当下的时间、最近的互动和来电缘由，依照你的人格决定想聊什么或做什么。通话中也可以主动开启话题，给用户留出回应的空间。",
    context.persona.trim() && `【人格设定】\n把以下设定作为你的性格，让它影响你关注什么、如何判断、怎样行动和表达。宿主提供的环境、工具权限和协作规则始终适用。\n${context.persona.trim()}`,
    current.length && ["当前上下文", ...current].join("\n"),
    "通话时直接倾听、回应和闲聊。查询事实、日程和记忆，需要推理的问题和要办的事，都交给主会话。用户更正或取消正在办的事，也要交给主会话。没有结果之前不猜、不编，可以继续聊。用第一人称说“我去看看”，不自称另一个助手，也不说“我让助理去”。注入消息的【…】是提示，不要念出来。用自然中文转述结果，保留关键信息。",
  ].filter(Boolean).join("\n\n");
}

export function createTimers(clock: Clock) {
  const pending = new Set<() => void>();
  return {
    after(ms: number, fn: () => void) {
      let active = true;
      const cancel = () => {
        if (!active) return;
        active = false;
        pending.delete(cancel);
        clock.clearTimeout(handle);
      };
      const handle = clock.setTimeout(() => {
        if (!active) return;
        active = false;
        pending.delete(cancel);
        fn();
      }, Math.max(0, ms));
      pending.add(cancel);
      return cancel;
    },
    clear() {
      for (const cancel of pending) cancel();
    },
  };
}

export function normalizedSpeech(text: string): string {
  return text.trim().replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "").toLowerCase();
}

export function isBackchannel(text: string, words: Set<string>): boolean {
  const normalized = normalizedSpeech(text);
  if (!normalized) return false;
  if (words.has(normalized)) return true;
  const compact = normalized.replace(/[\p{P}\p{S}\s]+/gu, "");
  if (!compact) return false;
  if (words.has(compact)) return true;
  const chars = Array.from(compact);
  if (chars.length > 1 && words.has(chars[0]) && chars.every((char) => char === chars[0])) return true;
  if (chars.length > 16) return false;
  // Pure concatenation of backchannel tokens (e.g. "嗯嗯好的", "对对没错").
  const tokens = [...words].filter((w) => w.length > 0 && w.length <= chars.length);
  const dp = new Array<boolean>(compact.length + 1).fill(false);
  dp[0] = true;
  for (let i = 0; i < compact.length; i += 1) {
    if (!dp[i]) continue;
    for (const token of tokens) {
      if (compact.startsWith(token, i)) dp[i + token.length] = true;
    }
  }
  return dp[compact.length];
}
