import { closeSync, fchmodSync, fstatSync, ftruncateSync, openAsBlob, openSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import Schema from "@deepseek-ai/schemastery";
import { createCallManager, defaultConfig, openVoiceStore } from "@pa-voice/core";
import type { DeliveryResult, PaContextSource, PeerHello, UserDelivery, VoiceProvider } from "@pa-voice/core";
import { createElevenLabsAgentProvider } from "@pa-voice/providers/elevenlabs";
import { createFakeProvider } from "@pa-voice/providers/fake";
import { createHotwordTool, HotwordStore } from "@pa-voice/providers/hotwords";
import { createQwenElevenLabsProvider } from "@pa-voice/providers/qwen-elevenlabs";
import { createProviderRegistry, type VoiceProviderRegistry } from "@pa-voice/providers/registry";
import { createSeeduplexProvider } from "@pa-voice/providers/seeduplex";
import { createToolRegistry, loadToolSpecsFromFile, type VoiceTool } from "@pa-voice/providers/tools";
import { createWsTransport, loadOrCreateTokenIn } from "@pa-voice/transport-ws";
import { createAgentmsgDelegator, isVoiceHandoff } from "./agentmsg-delegator.ts";
import type { PaAgentmsg } from "./agentmsg-types.ts";
import { createSessionDelegator, recentSessionTurns } from "./session-delegator.ts";
import { voiceNote } from "./voice-note.ts";

export const name = "pa-voice";
export const inject = [];

export interface PaVoice {
  readonly active: boolean;
  readonly url: string | undefined;
  readonly webCallAvailable: boolean;
  readonly providers: VoiceProviderRegistry;
  deliver(delivery: UserDelivery): Promise<DeliveryResult>;
  callUser(key: string, reason: string, tone?: "urgent" | "gentle", checkIn?: CheckIn): Promise<boolean>;
  startAppCall(): string | undefined;
  startWebCall(): string | undefined;
  synthesizeNote(text: string, signal?: AbortSignal): ReturnType<typeof voiceNote>;
}

interface CheckIn { opener?: string; questions?: string[] }

interface AppCalls {
  ring(offer: CheckIn & { key: string; text: string; expiresAt: number; tone?: "urgent" | "gentle"; accept(): string | undefined; decline(): void }): Promise<boolean>;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    paVoice: PaVoice;
    paAgentmsg: PaAgentmsg;
  }
}

function defaultDataDir(): string {
  return join(process.env.PA_DATA_DIR || process.env.DSH_HOME || join(homedir(), ".dsh"), "pa-voice");
}

const milliseconds = Schema.number().min(0);
const timing = Schema.object({
  gapMs: milliseconds,
  lateMs: milliseconds,
  transcriptGraceMs: milliseconds,
  duckMs: milliseconds,
  bargeInMs: milliseconds,
  graceMs: milliseconds,
  speakTimeoutMs: milliseconds,
  deliverTimeoutMs: milliseconds,
  contextTurns: Schema.natural(),
  heardRatio: Schema.number().min(0).max(1),
  reconnectBackoffMs: Schema.array(milliseconds).default(defaultConfig.reconnectBackoffMs),
  backchannels: Schema.array(Schema.string()).default(defaultConfig.backchannels),
});

export const Config = Schema.object({
  provider: Schema.string().default("fake"),
  host: Schema.string().default("127.0.0.1"),
  port: Schema.natural().max(65_535).default(8787),
  publicUrl: Schema.string(),
  dataDir: Schema.string().default(defaultDataDir()),
  mainSessionId: Schema.string().default("pa-main"),
  personaFile: Schema.string(),
  situation: Schema.string(),
  capabilities: Schema.array(Schema.string()).default([]),
  requireToken: Schema.boolean().default(true),
  timing,
});

export type Config = ReturnType<typeof Config>;

function readPrivateConfigJson(directory: string, label: string, warn: (message: string) => void): Record<string, unknown> | undefined {
  const path = join(directory, "config.json");
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    warn(`${label}未启动。请创建 ${path}（权限 0600）。`);
    return;
  }
  try {
    if ((fstatSync(fd).mode & 0o777) !== 0o600) {
      warn(`${label}未启动。请把 ${path} 的权限设为 0600。`);
      return;
    }
    const parsed = JSON.parse(readFileSync(fd, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    warn(`${label}未启动。无法读取 ${path} 中的配置。`);
  } finally {
    closeSync(fd);
  }
}

function loadSeeduplex(directory: string, warn: (message: string) => void): { apiKey: string; voice?: string } | undefined {
  const config = readPrivateConfigJson(directory, "豆包语音", warn) as { seeduplex?: { apiKey?: unknown; voice?: unknown } } | undefined;
  if (!config) return;
  const apiKey = config.seeduplex?.apiKey;
  const voice = config.seeduplex?.voice;
  if (typeof apiKey === "string" && apiKey.trim()) {
    return { apiKey: apiKey.trim(), voice: typeof voice === "string" ? voice : undefined };
  }
  warn(`豆包语音未启动。${join(directory, "config.json")} 需要填写 seeduplex.apiKey。`);
}

function loadElevenLabs(directory: string, warn: (message: string) => void): {
  agentId: string;
  apiKey?: string;
  voiceId?: string;
  overrideConfig?: boolean;
} | undefined {
  const config = readPrivateConfigJson(directory, "ElevenLabs 语音", warn) as {
    elevenlabs?: { agentId?: unknown; apiKey?: unknown; voiceId?: unknown; overrideConfig?: unknown };
  } | undefined;
  if (!config) return;
  const agentId = config.elevenlabs?.agentId;
  if (typeof agentId !== "string" || !agentId.trim()) {
    warn(`ElevenLabs 语音未启动。${join(directory, "config.json")} 需要填写 elevenlabs.agentId。`);
    return;
  }
  const apiKey = config.elevenlabs?.apiKey;
  const voiceId = config.elevenlabs?.voiceId;
  const overrideConfig = config.elevenlabs?.overrideConfig;
  return {
    agentId: agentId.trim(),
    apiKey: typeof apiKey === "string" && apiKey.trim() ? apiKey.trim() : undefined,
    voiceId: typeof voiceId === "string" && voiceId.trim() ? voiceId.trim() : undefined,
    overrideConfig: typeof overrideConfig === "boolean" ? overrideConfig : undefined,
  };
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function unitNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

function loadQwenElevenLabs(directory: string, warn: (message: string) => void): {
  llmApiKey: string;
  llmBaseUrl?: string;
  llmModel?: string;
  funasrUrl: string;
  elevenlabsApiKey: string;
  elevenlabsVoiceId: string;
  elevenlabsModelId?: string;
  elevenlabsLanguageCode?: string;
  elevenlabsStability?: number;
  elevenlabsSimilarity?: number;
  elevenlabsBaseUrl?: string;
  delegationAck?: string;
  cancelAck?: string;
  vadEnergyThreshold?: number;
  vadHangoverMs?: number;
  vadMinSpeechMs?: number;
} | undefined {
  const config = readPrivateConfigJson(directory, "Qwen+ElevenLabs 语音", warn) as {
    qwenElevenlabs?: {
      llmApiKey?: unknown;
      llmBaseUrl?: unknown;
      llmModel?: unknown;
      funasrUrl?: unknown;
      elevenlabsApiKey?: unknown;
      elevenlabsVoiceId?: unknown;
      elevenlabsModelId?: unknown;
      elevenlabsLanguageCode?: unknown;
      elevenlabsStability?: unknown;
      elevenlabsSimilarity?: unknown;
      elevenlabsBaseUrl?: unknown;
      delegationAck?: unknown;
      cancelAck?: unknown;
      vadEnergyThreshold?: unknown;
      vadHangoverMs?: unknown;
      vadMinSpeechMs?: unknown;
    };
  } | undefined;
  if (!config) return;
  const section = config.qwenElevenlabs;
  // 没写 llmApiKey 时用环境变量 OPENAI_API_KEY（默认模型是 gpt-6.1-terra）。
  const llmApiKey = typeof section?.llmApiKey === "string" && section.llmApiKey.trim()
    ? section.llmApiKey.trim()
    : process.env.OPENAI_API_KEY?.trim() ?? "";
  const funasrUrl = typeof section?.funasrUrl === "string" ? section.funasrUrl.trim() : "";
  const elevenlabsApiKey = typeof section?.elevenlabsApiKey === "string" ? section.elevenlabsApiKey.trim() : "";
  const elevenlabsVoiceId = typeof section?.elevenlabsVoiceId === "string" ? section.elevenlabsVoiceId.trim() : "";
  if (!llmApiKey || !funasrUrl || !elevenlabsApiKey || !elevenlabsVoiceId) {
    warn(`Qwen+ElevenLabs 语音未启动。${join(directory, "config.json")} 需要填写 qwenElevenlabs.llmApiKey（或设置环境变量 OPENAI_API_KEY）、funasrUrl、elevenlabsApiKey 和 elevenlabsVoiceId。`);
    return;
  }
  return {
    llmApiKey,
    llmBaseUrl: typeof section?.llmBaseUrl === "string" && section.llmBaseUrl.trim() ? section.llmBaseUrl.trim() : undefined,
    llmModel: typeof section?.llmModel === "string" && section.llmModel.trim() ? section.llmModel.trim() : undefined,
    funasrUrl,
    elevenlabsApiKey,
    elevenlabsVoiceId,
    elevenlabsModelId: typeof section?.elevenlabsModelId === "string" && section.elevenlabsModelId.trim() ? section.elevenlabsModelId.trim() : undefined,
    elevenlabsLanguageCode: typeof section?.elevenlabsLanguageCode === "string" && section.elevenlabsLanguageCode.trim() ? section.elevenlabsLanguageCode.trim() : undefined,
    elevenlabsStability: unitNumber(section?.elevenlabsStability),
    elevenlabsSimilarity: unitNumber(section?.elevenlabsSimilarity),
    delegationAck: typeof section?.delegationAck === "string" && section.delegationAck.trim() ? section.delegationAck.trim() : undefined,
    cancelAck: typeof section?.cancelAck === "string" && section.cancelAck.trim() ? section.cancelAck.trim() : undefined,
    vadEnergyThreshold: positiveNumber(section?.vadEnergyThreshold),
    vadHangoverMs: positiveNumber(section?.vadHangoverMs),
    vadMinSpeechMs: positiveNumber(section?.vadMinSpeechMs),
    elevenlabsBaseUrl: typeof section?.elevenlabsBaseUrl === "string" && section.elevenlabsBaseUrl.trim() ? section.elevenlabsBaseUrl.trim() : undefined,
  };
}

function loadOptionalTools(directory: string, warn: (message: string) => void): VoiceTool[] {
  const path = join(directory, "tools.json");
  try {
    return loadToolSpecsFromFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    const message = error instanceof Error ? error.message : String(error);
    warn(`未能加载 DIY 工具配置 ${path}：${message}`);
    return [];
  }
}

function writePrivateUrl(path: string, url: string): void {
  const fd = openSync(path, "a", 0o600);
  try {
    fchmodSync(fd, 0o600);
    ftruncateSync(fd, 0);
    writeFileSync(fd, `${url}\n`);
  } finally {
    closeSync(fd);
  }
}

export function apply(ctx: Context, config: Config): void {
  const dataDir = config.dataDir ?? defaultDataDir();
  const logger = ctx.logger(name);
  const getAgent = () => ctx.get("agents")?.get(SessionId(config.mainSessionId));
  const service = () => ctx.get("paAgentmsg");
  let token: string | null = null;
  let apiKey: string | undefined;
  let url: string | undefined;
  let manager: ReturnType<typeof createCallManager> | undefined;
  let invitation: { key: string; reason: string; expiresAt: number; ticket: string; accepted: boolean; resumeToken?: string } | undefined;
  const publicUrl = URL.parse(config.publicUrl ?? "");
  const callAddress = publicUrl?.protocol === "https:" && publicUrl.pathname === "/" &&
    !publicUrl.username && !publicUrl.password && !publicUrl.search && !publicUrl.hash ? publicUrl : undefined;

  function authorize(ticket: string, hello: PeerHello): PeerHello | undefined {
    const call = invitation;
    if (!call?.accepted) return;
    if (call.resumeToken) {
      const resuming = call.resumeToken === hello.resumeToken && manager?.current?.session.resumeToken === hello.resumeToken;
      if (resuming && (ticket === call.resumeToken || ticket === call.ticket)) return hello;
    } else if (call.ticket === ticket && !manager?.current && call.expiresAt > Date.now()) {
      return { ...hello, resumeToken: undefined, invited: { key: call.key, reason: call.reason } };
    }
  }

  function callUrl(address: URL, ticket: string): string {
    const target = new URL(address);
    target.hash = new URLSearchParams({ token: ticket, call: "1" }).toString();
    return target.href;
  }

  function webCallAddress(): URL | undefined {
    if (!url) return;
    if (callAddress) return callAddress;
    const local = new URL(url);
    if (["localhost", "127.0.0.1", "[::1]"].includes(local.hostname)) return local;
  }

  function startCall(address: URL | undefined): string | undefined {
    if (!url || !address || !token || manager?.current || invitation && invitation.expiresAt > Date.now()) return;
    const ticket = randomBytes(32).toString("base64url");
    invitation = { key: randomUUID(), reason: "", expiresAt: Date.now() + 60_000, ticket, accepted: true };
    return callUrl(address, ticket);
  }

  function noteConfig() {
    const file = readPrivateConfigJson(dataDir, "语音消息", message => log("warn", message));
    const notes = file?.voiceNotes as { apiKey?: string; voiceId?: string; modelId?: string } | undefined;
    const agent = file?.elevenlabs as { apiKey?: string; voiceId?: string } | undefined;
    const diy = file?.qwenElevenlabs as { elevenlabsApiKey?: string; elevenlabsVoiceId?: string; elevenlabsModelId?: string } | undefined;
    return {
      apiKey: notes?.apiKey || agent?.apiKey || diy?.elevenlabsApiKey || process.env.ELEVENLABS_API_KEY,
      voiceId: notes?.voiceId || agent?.voiceId || diy?.elevenlabsVoiceId,
      modelId: notes?.modelId || diy?.elevenlabsModelId || "eleven_v4_turbo",
    };
  }

  function log(level: "info" | "warn" | "error", message: string): void {
    for (const secret of [token, apiKey]) {
      if (secret) message = message.replaceAll(secret, "[已隐藏]");
    }
    logger[level](message);
  }

  const agentmsg = createAgentmsgDelegator({ service, log });
  const sessionDelegator = createSessionDelegator({ ctx, agent: getAgent, log });
  const context: PaContextSource = {
    async load() {
      let persona = "你是用户的个人助理。";
      let recent;
      if (config.personaFile) {
        try {
          persona = (await readFile(config.personaFile, "utf8")).trim() || persona;
        } catch {
          log("warn", "无法读取语音人设文件，已使用默认人设。");
        }
      }
      try {
        const agent = getAgent();
        if (agent) recent = recentSessionTurns(agent);
      } catch {
        log("warn", "暂时无法读取主会话最近的对话。");
      }
      return { persona, situation: config.situation, capabilities: config.capabilities, recent };
    },
  };

  const hotwordStore = new HotwordStore(join(dataDir, "hotwords.json"));
  const providers = createProviderRegistry({
    fake: () => createFakeProvider(),
    seeduplex: () => {
      const secrets = loadSeeduplex(dataDir, (message) => log("warn", message));
      if (!secrets) throw new Error("seeduplex-unconfigured");
      apiKey = secrets.apiKey;
      return createSeeduplexProvider(secrets);
    },
    elevenlabs: () => {
      const secrets = loadElevenLabs(dataDir, (message) => log("warn", message));
      if (!secrets) throw new Error("elevenlabs-unconfigured");
      apiKey = secrets.apiKey;
      const diyTools = loadOptionalTools(dataDir, (message) => log("warn", message));
      const tools = createToolRegistry([...diyTools, createHotwordTool({ store: hotwordStore })]);
      return createElevenLabsAgentProvider({ ...secrets, tools });
    },
    "qwen-elevenlabs": () => {
      const secrets = loadQwenElevenLabs(dataDir, (message) => log("warn", message));
      if (!secrets) throw new Error("qwen-elevenlabs-unconfigured");
      apiKey = secrets.llmApiKey;
      const diyTools = loadOptionalTools(dataDir, (message) => log("warn", message));
      const tools = createToolRegistry([
        ...diyTools,
        createHotwordTool({ store: hotwordStore, funasrUrl: secrets.funasrUrl }),
      ]);
      return createQwenElevenLabsProvider({ ...secrets, hotwords: hotwordStore, tools });
    },
  });

  const voice: PaVoice = {
    get active() { return Boolean(manager?.current); },
    get url() { return url; },
    get webCallAvailable() { return Boolean(token && webCallAddress()); },
    providers,
    startAppCall: () => startCall(callAddress),
    startWebCall: () => startCall(webCallAddress()),
    async callUser(key, reason, tone, checkIn) {
      const app = ctx.get("paAppCalls") as AppCalls | undefined;
      if (!app || !url || !callAddress || !token || manager?.current) return false;
      if (invitation && invitation.expiresAt > Date.now()) return invitation.key === key;
      const call = {
        key, reason, expiresAt: Date.now() + 60_000,
        ticket: randomBytes(32).toString("base64url"), accepted: false,
      };
      invitation = call;
      const delivered = await app.ring({
        key, text: reason, expiresAt: call.expiresAt, tone,
        opener: checkIn?.opener?.trim() || undefined,
        questions: checkIn?.questions?.map(question => question.trim()).filter(Boolean).slice(0, 2),
        accept() {
          if (invitation !== call || call.expiresAt <= Date.now() || manager?.current) return;
          call.accepted = true;
          return callUrl(callAddress, call.ticket);
        },
        decline() { if (invitation === call) invitation = undefined; },
      });
      if (!delivered && invitation === call && !call.accepted) invitation = undefined;
      return delivered || call.accepted;
    },
    async synthesizeNote(text, signal) {
      const { apiKey, voiceId, modelId } = noteConfig();
      if (!apiKey || !voiceId) throw new Error("尚未配置语音消息的 ElevenLabs 密钥或音色");
      return voiceNote(dataDir, text, { apiKey, voiceId, modelId }, signal);
    },
    async deliver(delivery) {
      const call = manager?.current;
      if (!call) return { delivered: false, reason: "no-call" };
      if (isVoiceHandoff(delivery)) return { delivered: false, reason: "fallback-channel" };
      const match = call.delegator === agentmsg ? agentmsg.match(delivery, call.session.conversationId) : undefined;
      if (match === "superseded") return { delivered: true, reason: "superseded" };
      try {
        const urgent = delivery.urgent && !match && delivery.inReplyTo === undefined;
        return await call.session.deliver({ ...delivery, urgent }, match);
      } finally {
        if (match) agentmsg.settled(match.taskId);
      }
    },
  };
  ctx.provide("paVoice", voice);
  if (!ctx.get("paTranscriber")) ctx.provide("paTranscriber", {
    async transcribe(attachment: { path: string; mime: string; name?: string }) {
      const { apiKey } = noteConfig();
      if (!apiKey) return;
      const audio = await openAsBlob(attachment.path, { type: attachment.mime });
      const form = new FormData();
      form.set("file", audio, attachment.name ?? "voice");
      form.set("model_id", "scribe_v2");
      const response = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
        method: "POST", body: form, headers: { "xi-api-key": apiKey }, signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`语音消息转写失败（HTTP ${response.status}）`);
      const result = await response.json() as { text?: string };
      return result.text?.trim() || undefined;
    },
  });
  const recipient = { id: "voice", priority: 100, deliver: voice.deliver };
  void ctx.inject(["paAgentmsg"], (scope) => {
    scope.effect(() => scope.get("paAgentmsg")!.setUserRecipient(recipient));
  });

  ctx.effect(async () => {
    let provider: VoiceProvider | undefined;
    if (!providers.has(config.provider)) {
      log("warn", `未注册的语音 Provider：${config.provider}（已注册：${providers.list().join(", ")}）`);
    } else {
      try {
        const diyTools = loadOptionalTools(dataDir, (message) => log("warn", message));
        provider = providers.create(config.provider, {
          config: config as unknown as Record<string, unknown>,
          tools: createToolRegistry([...diyTools, createHotwordTool({ store: hotwordStore })]),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!msg.endsWith("-unconfigured")) {
          log("warn", `初始化语音 Provider (${config.provider}) 失败：${msg}`);
        }
      }
    }

    let store: ReturnType<typeof openVoiceStore> | undefined;
    let transport: ReturnType<typeof createWsTransport> | undefined;
    async function stopTransport() {
      const closing = manager?.close();
      manager = undefined;
      invitation = undefined;
      url = undefined;
      await Promise.all([closing, transport?.stop()]);
      store?.close();
      store = undefined;
      transport = undefined;
    }

    if (provider) {
      try {
        store = openVoiceStore(join(dataDir, "voice.sqlite"));
        token = config.requireToken ? loadOrCreateTokenIn(dataDir) : null;
        transport = createWsTransport({
          host: config.host, port: config.port, token, authorize,
          allowedOrigins: callAddress ? [callAddress.origin] : [],
        });
        manager = createCallManager({
          store, provider, context, config: config.timing, log,
          selectDelegator: () => service() ? agentmsg : sessionDelegator,
          onEnded() { if (invitation?.resumeToken) invitation = undefined; },
        });
        const listening = await transport.start((peer, hello) => {
          manager?.attach(peer, hello);
          if (hello.invited && invitation?.key === hello.invited.key) {
            invitation.resumeToken = manager?.current?.session.resumeToken;
          }
        });
        const urlFile = join(dataDir, "url.txt");
        writePrivateUrl(urlFile, token ? `${listening.url}#token=${encodeURIComponent(token)}` : listening.url);
        url = listening.url;
        log("info", `语音通话已就绪。打开 ${url}，完整访问地址见 ${urlFile}。`);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        const detail = typeof code === "string" ? `（${code}）` : "";
        log("error", `语音服务未能启动${detail}。请检查监听地址、端口和数据目录权限。`);
        await stopTransport();
      }
    }
    return async () => {
      const stopping = stopTransport();
      agentmsg.dispose();
      await stopping;
      await sessionDelegator.dispose();
    };
  });
}
import { randomBytes, randomUUID } from "node:crypto";
