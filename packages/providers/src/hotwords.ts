import { fail as invariantFailure } from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { VoiceTool } from "./tools.ts";

function normalizeWords(words: Iterable<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of words) {
    const word = typeof item === "string" ? item.trim() : "";
    if (!word || seen.has(word)) continue;
    seen.add(word);
    result.push(word);
  }
  return result;
}

export class HotwordStore {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private read(optional = false): { words: string[]; aliases: Record<string, string> } {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return { words: normalizeWords(parsed), aliases: {} };
      }
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as { hotwords?: unknown }).hotwords)) {
        const data = parsed as { hotwords: string[]; aliases?: Record<string, string> };
        return { words: normalizeWords(data.hotwords), aliases: data.aliases ?? {} };
      }
      return { words: [], aliases: {} };
    } catch (error) {
      if (optional || (error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { words: [], aliases: {} };
      }
      throw error;
    }
  }

  list(): string[] { return this.read(true).words; }

  correct(text: string): string {
    const { words, aliases } = this.read(true);
    const replacements = new Map(Object.entries(aliases).filter(([key, word]) => key.length >= 2 && words.includes(word)));
    for (const word of words) {
      if (/^[a-z0-9]{3,}$/i.test(word) && /[a-z]/i.test(word)) {
        const pattern = word.split("").join("[ .-]*");
        text = text.replace(new RegExp("(?<![a-z0-9])" + pattern + "(?![a-z0-9])", "gi"), word);
      }
    }
    if (!replacements.size) return text;
    const pattern = [...replacements.keys()].sort((a,b) => b.length - a.length)
      .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    return text.replace(new RegExp(pattern, "g"), match => (replacements.get(match) ?? invariantFailure("Expected replacements.get")));
  }

  set(words: string[], aliases = this.read().aliases): string[] {
    const normalized = normalizeWords(words);
    const entries = Object.entries(aliases).filter(([key, word]) => normalized.includes(word) && !normalized.includes(key));
    const data = entries.length ? { hotwords: normalized, aliases: Object.fromEntries(entries) } : normalized;
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    return normalized;
  }

  add(word: string, misheard?: string): string[] {
    const trimmed = word.trim();
    const { words: current, aliases } = this.read();
    if (!trimmed) return current;
    if (misheard && misheard.length >= 2) return this.set([...current, trimmed], { ...aliases, [misheard]: trimmed });
    if (current.includes(trimmed)) return current;
    return this.set([...current, trimmed]);
  }

  remove(word: string): string[] {
    const trimmed = word.trim();
    const current = this.read().words;
    if (!trimmed) return current;
    const next = current.filter((item) => item !== trimmed);
    if (next.length === current.length) return current;
    return this.set(next);
  }
}

export interface HotwordToolOptions {
  store: HotwordStore;
  funasrUrl?: string;
  fetchImpl?: typeof fetch;
  onUpdated?: (words: string[], action: "add" | "remove", word: string) => void | Promise<void>;
}

export function createHotwordTool(options: HotwordToolOptions): VoiceTool {
  const { store, funasrUrl, fetchImpl = fetch, onUpdated } = options;

  return {
    name: "update_asr_hotword",
    description: "当用户要求记住某个专有名词、人名、术语以便语音识别更准确，或要求移除某个热词时调用。",
    timeoutMs: 3000,
    parameters: {
      type: "object",
      properties: {
        word: { type: "string", description: "需要添加或移除的词汇或专有名词" },
        misheard: { type: "string", description: "仅在用户明确纠正固定误听时填写原误听词，至少两个字，避免常用词" },
        action: { type: "string", enum: ["add", "remove"], description: "操作类型：add 添加，remove 移除" },
      },
      required: ["word", "action"],
    },
    async run(args, ctx) {
      const rawWord = typeof args.word === "string" ? args.word.trim() : "";
      const action = args.action === "remove" ? "remove" : args.action === "add" ? "add" : undefined;
      if (!rawWord) {
        throw new Error("缺少有效的热词 word 参数");
      }
      if (!action) {
        throw new Error("action 必须是 add 或 remove");
      }

      const misheard = typeof args.misheard === "string" ? args.misheard.trim() : undefined;
      const words = action === "add" ? store.add(rawWord, misheard) : store.remove(rawWord);

      if (funasrUrl) {
        const endpoint = `${funasrUrl.replace(/\/+$/, "")}/hotwords`;
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // FunASR 服务要 action 字段；用 set 让它和本地列表完全一致。
          body: JSON.stringify({ action: "set", words }),
          signal: ctx.signal,
        });
        if (!response.ok) {
          throw new Error(`FunASR 热词更新失败（HTTP ${response.status}）`);
        }
      }

      if (onUpdated) {
        await onUpdated(words, action, rawWord);
      }

      return action === "add"
        ? `已经把「${rawWord}」加进语音识别热词了，后面会听得更准。`
        : `已经把「${rawWord}」从语音识别热词里移除了。`;
    },
  };
}
