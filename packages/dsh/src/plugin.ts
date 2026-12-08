import { closeSync, fchmodSync, fstatSync, ftruncateSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import Schema from "@deepseek-ai/schemastery";
import { createCallManager, defaultConfig, openVoiceStore } from "@pa-voice/core";
import type { DeliveryResult, PaContextSource, UserDelivery, VoiceProvider } from "@pa-voice/core";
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

export const name = "pa-voice";
export const inject = [];

export interface PaVoice {
  readonly active: boolean;
  readonly url: string | undefined;
  readonly providers: VoiceProviderRegistry;
  deliver(delivery: UserDelivery): Promise<DeliveryResult>;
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

function loadQwenElevenLabs(directory: string, warn: (message: string) => void): {
  llmApiKey: string;
  llmBaseUrl?: string;
  llmModel?: string;
  funasrUrl: string;
  elevenlabsApiKey: string;
  elevenlabsVoiceId: string;
  elevenlabsModelId?: string;
  elevenlabsBaseUrl?: string;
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
      elevenlabsBaseUrl?: unknown;
    };
  } | undefined;
  if (!config) return;
  const section = config.qwenElevenlabs;
  const llmApiKey = typeof section?.llmApiKey === "string" ? section.llmApiKey.trim() : "";
  const funasrUrl = typeof section?.funasrUrl === "string" ? section.funasrUrl.trim() : "";
  const elevenlabsApiKey = typeof section?.elevenlabsApiKey === "string" ? section.elevenlabsApiKey.trim() : "";
  const elevenlabsVoiceId = typeof section?.elevenlabsVoiceId === "string" ? section.elevenlabsVoiceId.trim() : "";
  if (!llmApiKey || !funasrUrl || !elevenlabsApiKey || !elevenlabsVoiceId) {
    warn(`Qwen+ElevenLabs 语音未启动。${join(directory, "config.json")} 需要填写 qwenElevenlabs.llmApiKey、funasrUrl、elevenlabsApiKey 和 elevenlabsVoiceId。`);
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
    providers,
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
        transport = createWsTransport({ host: config.host, port: config.port, token });
        manager = createCallManager({
          store, provider, context, config: config.timing, log,
          selectDelegator: () => service() ? agentmsg : sessionDelegator,
        });
        const listening = await transport.start(manager.attach);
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
