import { fail as invariantFailure } from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 2000;
const MAX_OUTPUT_CHARS = 800;

export type JsonSchema = Record<string, unknown>;

export interface VoiceToolContext {
  signal?: AbortSignal;
}

export interface VoiceTool {
  name: string;
  description: string;
  parameters?: JsonSchema;
  timeoutMs?: number;
  run(args: Record<string, unknown>, ctx: VoiceToolContext): Promise<string>;
}

export interface ExecToolSpec {
  bin: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface HttpToolSpec {
  url: string;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  bodyTemplate?: unknown;
}

export interface ScriptToolSpec {
  command: string;
  args?: string[];
  cwd?: string;
}

export interface VoiceToolSpec {
  name: string;
  description: string;
  parameters?: JsonSchema;
  timeoutMs?: number;
  exec?: ExecToolSpec;
  http?: HttpToolSpec;
  script?: ScriptToolSpec;
}

export interface ToolRegistry {
  has(name: string): boolean;
  list(): VoiceTool[];
  execute(name: string, args: Record<string, unknown>, ctx?: VoiceToolContext): Promise<string>;
}

function interpolateString(template: string, args: Record<string, unknown>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const value = args[key];
    return value === undefined || value === null ? "" : String(value);
  });
}

function interpolateValue(value: unknown, args: Record<string, unknown>): unknown {
  if (typeof value === "string") return interpolateString(value, args);
  if (Array.isArray(value)) return value.map((item) => interpolateValue(item, args));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = interpolateValue(item, args);
    }
    return result;
  }
  return value;
}

function truncateOutput(text: string): string {
  const cleaned = text.trim();
  if (!cleaned) return "已完成，无输出。";
  if (cleaned.length <= MAX_OUTPUT_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_OUTPUT_CHARS)}…`;
}

function combineSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([external, timer]) : timer;
}

async function runExecSpec(spec: ExecToolSpec, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const resolvedArgs = (spec.args ?? []).map((item) => interpolateString(item, args));
  const { stdout, stderr } = await execFileAsync(spec.bin, resolvedArgs, {
    cwd: spec.cwd,
    env: spec.env ? { ...process.env, ...spec.env } : process.env,
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
    signal,
  });
  return truncateOutput(stdout || stderr);
}

async function runHttpSpec(spec: HttpToolSpec, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const url = interpolateString(spec.url, args);
  const method = spec.method ?? "GET";
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(spec.headers ?? {})) {
    headers[key] = interpolateString(value, args);
  }
  let body: string | undefined;
  if (spec.bodyTemplate !== undefined && method !== "GET") {
    const resolved = interpolateValue(spec.bodyTemplate, args);
    body = typeof resolved === "string" ? resolved : JSON.stringify(resolved);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
  }
  const response = await fetch(url, {
    method,
    headers,
    body,
    signal: combineSignal(timeoutMs, signal),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${truncateOutput(text)}`);
  }
  return truncateOutput(text);
}

async function runScriptSpec(spec: ScriptToolSpec, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      spec.command,
      spec.args ?? [],
      { cwd: spec.cwd, timeout: timeoutMs, maxBuffer: 256 * 1024, signal },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr?.trim() || error.message));
          return;
        }
        resolve(truncateOutput(stdout));
      },
    );
    child.stdin?.end(`${JSON.stringify(args)}\n`);
  });
}

export function compileToolSpec(spec: VoiceToolSpec): VoiceTool {
  if (!spec.name || !spec.description) {
    throw new Error("DIY 工具定义缺少 name 或 description");
  }
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const kinds = [spec.exec, spec.http, spec.script].filter(Boolean).length;
  if (kinds !== 1) {
    throw new Error(`工具 ${spec.name} 必须且只能声明 exec、http、script 中的一种`);
  }
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    timeoutMs,
    run(args, ctx) {
      if (spec.exec) return runExecSpec(spec.exec, args, timeoutMs, ctx.signal);
      if (spec.http) return runHttpSpec(spec.http, args, timeoutMs, ctx.signal);
      return runScriptSpec((spec.script ?? invariantFailure("Expected spec.script")), args, timeoutMs, ctx.signal);
    },
  };
}

export function loadToolSpecsFromFile(path: string): VoiceTool[] {
  const raw = readFileSync(path, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === "object" && Array.isArray((parsed as { tools?: unknown }).tools))
      ? (parsed as { tools: unknown[] }).tools
      : [];
  return list.map((item) => compileToolSpec(item as VoiceToolSpec));
}

export function createToolRegistry(initial: VoiceTool[] = []): ToolRegistry {
  const tools = new Map<string, VoiceTool>();
  for (const tool of initial) {
    tools.set(tool.name, tool);
  }
  return {
    has(name) {
      return tools.has(name);
    },
    list() {
      return [...tools.values()];
    },
    async execute(name, args, ctx = {}) {
      const tool = tools.get(name);
      if (!tool) {
        throw new Error(`未找到工具：${name}`);
      }
      const timeoutMs = tool.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`工具 ${name} 执行超时（>${timeoutMs}ms）`)), timeoutMs);
      const onExternalAbort = () => controller.abort(ctx.signal?.reason);
      ctx.signal?.addEventListener("abort", onExternalAbort, { once: true });
      try {
        const output = await tool.run(args, { signal: controller.signal });
        return truncateOutput(output);
      } finally {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}
