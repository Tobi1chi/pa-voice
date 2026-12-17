import { fail as invariantFailure } from "node:assert/strict";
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
import { createOpenAiLlmAdapter, createPipelineVoiceProvider } from "@pa-voice/providers/pipeline";
import { createProviderRegistry, type VoiceProviderRegistry } from "@pa-voice/providers/registry";
import { createSeeduplexProvider } from "@pa-voice/providers/seeduplex";
import {
  createAsrRegistry,
  createTtsRegistry,
  readSpeechSpec,
  type AsrRegistry,
  type SpeechSpec,
  type TtsRegistry,
} from "@pa-voice/providers/speech";
import { createToolRegistry, loadToolSpecsFromFile, type VoiceTool } from "@pa-voice/providers/tools";
import { createWsTransport, loadOrCreateTokenIn } from "@pa-voice/transport-ws";
import { createAgentmsgDelegator, isVoiceHandoff } from "./agentmsg-delegator.ts";
import { decodeToPcm16k } from "./audio-decode.ts";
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
  /** 可替换的识别组件，配置里按 type 选用；别的插件可以注册新类型。 */
  readonly asr: AsrRegistry;
  /** 可替换的合成组件，配置里按 type 选用；别的插件可以注册新类型。 */
  readonly tts: TtsRegistry;
  deliver(delivery: UserDelivery): Promise<DeliveryResult>;
  callUser(key: string, reason: string, tone?: "urgent" | "gentle", checkIn?: CheckIn): Promise<boolean>;
  startAppCall(): string | undefined;
  startRemoteAppCall(): { url: string } | { error: "busy" | "unavailable" };
  startWebCall(): string | undefined;
  synthesizeNote(text: string, signal?: AbortSignal): ReturnType<typeof voiceNote>;
}

interface CheckIn { opener?: string; questions?: string[] }

interface AppCalls {
  ring(offer: CheckIn & { key: string; text: string; expiresAt: number; tone?: "urgent" | "gentle"; remoteOnly?: boolean; accept(remote: boolean): string | undefined; decline(): void }): Promise<boolean>;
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

/** 自建流水线（ASR + LLM + TTS）的设置。asr / tts 交给注册表按 type 创建。 */
interface PipelineSettings {
  asr: SpeechSpec;
  tts: SpeechSpec;
  llm: { apiKey: string; baseUrl?: string; model?: string };
  tuning: PipelineTuning;
}

interface PipelineTuning {
  delegationAck?: string;
  cancelAck?: string;
  vadMode: "auto" | "silero" | "energy";
  sileroModelPath?: string;
  vadThreshold?: number;
  smartTurn: boolean;
  smartTurnModelPath?: string;
  smartTurnThreshold?: number;
  smartTurnSilenceMs?: number;
  smartTurnMaxSilenceMs?: number;
  vadEnergyThreshold?: number;
  vadHangoverMs?: number;
  vadMinSpeechMs?: number;
}

type Section = Record<string, unknown> | undefined;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function section(value: unknown): Section {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readTuning(s: Section): PipelineTuning {
  return {
    delegationAck: text(s?.delegationAck),
    cancelAck: text(s?.cancelAck),
    vadMode: s?.vadMode === "silero" || s?.vadMode === "energy" ? s.vadMode : "auto",
    sileroModelPath: text(s?.sileroModelPath),
    vadThreshold: unitNumber(s?.vadThreshold),
    smartTurn: typeof s?.smartTurn === "boolean" ? s.smartTurn : true,
    smartTurnModelPath: text(s?.smartTurnModelPath),
    smartTurnThreshold: unitNumber(s?.smartTurnThreshold),
    smartTurnSilenceMs: positiveNumber(s?.smartTurnSilenceMs),
    smartTurnMaxSilenceMs: positiveNumber(s?.smartTurnMaxSilenceMs),
    vadEnergyThreshold: positiveNumber(s?.vadEnergyThreshold),
    vadHangoverMs: positiveNumber(s?.vadHangoverMs),
    vadMinSpeechMs: positiveNumber(s?.vadMinSpeechMs),
  };
}

/**
 * `pipeline` 配置段：
 * `{ "asr": { "type": "funasr", "url": ... }, "tts": { "type": "elevenlabs", ... },
 *    "llm": { "apiKey", "baseUrl", "model" }, ...VAD 等调节项 }`
 */
function loadPipeline(directory: string, warn: (message: string) => void): PipelineSettings | undefined {
  const config = readPrivateConfigJson(directory, "自建语音流水线", warn);
  if (!config) return;
  const s = section(config.pipeline);
  const llm = section(s?.llm);
  // 没写 llm.apiKey 时用环境变量 OPENAI_API_KEY（默认模型是 gpt-6.1-terra）。
  const llmApiKey = text(llm?.apiKey) ?? text(process.env.OPENAI_API_KEY) ?? "";
  const asr = readSpeechSpec(s?.asr);
  const tts = readSpeechSpec(s?.tts);
  if (!asr || !tts) {
    warn(`自建语音流水线未启动。${join(directory, "config.json")} 的 pipeline 段需要填写 asr.type 和 tts.type。`);
    return;
  }
  return { asr, tts, llm: { apiKey: llmApiKey, baseUrl: text(llm?.baseUrl), model: text(llm?.model) }, tuning: readTuning(s) };
}

/** 旧的 qwenElevenlabs 配置段：固定 FunASR + ElevenLabs，换算成同样的设置。 */
function loadQwenElevenLabs(directory: string, warn: (message: string) => void): PipelineSettings | undefined {
  const config = readPrivateConfigJson(directory, "Qwen+ElevenLabs 语音", warn);
  if (!config) return;
  const s = section(config.qwenElevenlabs);
  const llmApiKey = text(s?.llmApiKey) ?? text(process.env.OPENAI_API_KEY) ?? "";
  const funasrUrl = text(s?.funasrUrl);
  const elevenlabsApiKey = text(s?.elevenlabsApiKey);
  const elevenlabsVoiceId = text(s?.elevenlabsVoiceId);
  if (!funasrUrl || !elevenlabsApiKey || !elevenlabsVoiceId) {
    warn(`Qwen+ElevenLabs 语音未启动。${join(directory, "config.json")} 需要填写 funasrUrl、elevenlabsApiKey 和 elevenlabsVoiceId。`);
    return;
  }
  return {
    asr: { type: "funasr", url: funasrUrl },
    tts: {
      type: "elevenlabs",
      apiKey: elevenlabsApiKey,
      voiceId: elevenlabsVoiceId,
      modelId: text(s?.elevenlabsModelId),
      languageCode: text(s?.elevenlabsLanguageCode),
      stability: unitNumber(s?.elevenlabsStability),
      similarity: unitNumber(s?.elevenlabsSimilarity),
      baseUrl: text(s?.elevenlabsBaseUrl),
    },
    llm: { apiKey: llmApiKey, baseUrl: text(s?.llmBaseUrl), model: text(s?.llmModel) },
    tuning: readTuning(s),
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
  let pipelineTools: ReturnType<typeof createToolRegistry> | undefined;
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

  const remoteTicketAddress = new URL("https://127.0.0.1/");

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

  /**
   * 语音消息用哪套 TTS / ASR。优先级：
   * TTS：voiceNotes.tts → 旧 voiceNotes 的 apiKey/voiceId → pipeline.tts → 其它段里的 ElevenLabs 密钥和音色。
   * ASR：voiceNotes.asr → 能找到 ElevenLabs 密钥时用 Scribe（锁定中文）→ pipeline.asr。
   */
  function noteSpeech(): { tts?: SpeechSpec; asr?: SpeechSpec } {
    const file = readPrivateConfigJson(dataDir, "语音消息", message => log("warn", message));
    const notes = section(file?.voiceNotes);
    const agent = section(file?.elevenlabs);
    const diy = section(file?.qwenElevenlabs);
    const pipeline = section(file?.pipeline);
    const pipelineTts = readSpeechSpec(pipeline?.tts);
    const pipelineAsr = readSpeechSpec(pipeline?.asr);
    const elevenKey = text(notes?.apiKey) ?? text(agent?.apiKey) ?? text(diy?.elevenlabsApiKey) ??
      (pipelineTts?.type === "elevenlabs" ? text(pipelineTts.apiKey) : undefined) ??
      (pipelineAsr?.type === "elevenlabs" ? text(pipelineAsr.apiKey) : undefined) ??
      text(process.env.ELEVENLABS_API_KEY);
    const legacyTts = (voiceId: string | undefined): SpeechSpec | undefined => elevenKey && voiceId
      ? { type: "elevenlabs", apiKey: elevenKey, voiceId, modelId: text(notes?.modelId) ?? text(diy?.elevenlabsModelId) ?? "eleven_v4_turbo" }
      : undefined;
    const tts = readSpeechSpec(notes?.tts) ??
      legacyTts(text(notes?.voiceId)) ??
      pipelineTts ??
      legacyTts(text(agent?.voiceId) ?? text(diy?.elevenlabsVoiceId));
    const asr = readSpeechSpec(notes?.asr) ??
      (elevenKey ? { type: "elevenlabs", apiKey: elevenKey } : undefined) ??
      pipelineAsr;
    return { tts, asr };
  }

  /** 按设置建一个自建流水线 Provider（新 pipeline 段和旧 qwenElevenlabs 段共用）。 */
  function pipelineProvider(id: string, settings: PipelineSettings): VoiceProvider {
    apiKey = settings.llm.apiKey;
    const diyTools = loadOptionalTools(dataDir, (message) => log("warn", message));
    const funasrUrl = settings.asr.type === "funasr" ? text(settings.asr.url) : undefined;
    const tools = createToolRegistry([...diyTools, createHotwordTool({ store: hotwordStore, funasrUrl })]);
    pipelineTools = tools;
    return createPipelineVoiceProvider({
      id,
      asr: asr.create(settings.asr, { keyterms: () => hotwordStore.list() }),
      tts: tts.create(settings.tts),
      llm: createOpenAiLlmAdapter(settings.llm),
      ...settings.tuning,
      dataDir,
      backchannels: config.timing?.backchannels,
      hotwords: hotwordStore,
      tools,
      log,
    });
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
      let persona = process.env.PA_PERSONA?.trim() ?? "";
      let recent: ReturnType<typeof recentSessionTurns> | undefined;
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
  const asr = createAsrRegistry();
  const tts = createTtsRegistry();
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
    pipeline: () => {
      const settings = loadPipeline(dataDir, (message) => log("warn", message));
      if (!settings) throw new Error("pipeline-unconfigured");
      return pipelineProvider("pipeline", settings);
    },
    "qwen-elevenlabs": () => {
      const settings = loadQwenElevenLabs(dataDir, (message) => log("warn", message));
      if (!settings) throw new Error("qwen-elevenlabs-unconfigured");
      return pipelineProvider("qwen-elevenlabs", settings);
    },
  });

  const voice: PaVoice = {
    get active() { return Boolean(manager?.current); },
    get url() { return url; },
    get webCallAvailable() { return Boolean(token && webCallAddress()); },
    providers,
    asr,
    tts,
    startAppCall: () => startCall(callAddress),
    startRemoteAppCall() {
      if (!url || !token || !manager) return { error: "unavailable" };
      // Deployed apps require an HTTPS URL, then use only its fragment as the Noise ticket.
      const link = startCall(remoteTicketAddress);
      return link ? { url: link } : { error: "busy" };
    },
    startWebCall: () => startCall(webCallAddress()),
    async callUser(key, reason, tone, checkIn) {
      const app = ctx.get("paAppCalls") as AppCalls | undefined;
      if (!app || !url || !token || manager?.current) return false;
      if (invitation && invitation.expiresAt > Date.now()) return invitation.key === key;
      const call = {
        key, reason, expiresAt: Date.now() + 60_000,
        ticket: randomBytes(32).toString("base64url"), accepted: false,
      };
      invitation = call;
      const delivered = await app.ring({
        key, text: reason, expiresAt: call.expiresAt, tone, remoteOnly: !callAddress,
        opener: checkIn?.opener?.trim() || undefined,
        questions: checkIn?.questions?.map(question => question.trim()).filter(Boolean).slice(0, 2),
        accept(remote) {
          const address = remote ? remoteTicketAddress : callAddress;
          if (!address || invitation !== call || call.expiresAt <= Date.now() || manager?.current) return;
          call.accepted = true;
          return callUrl(address, call.ticket);
        },
        decline() { if (invitation === call) invitation = undefined; },
      });
      if (!delivered && invitation === call && !call.accepted) invitation = undefined;
      return delivered || call.accepted;
    },
    async synthesizeNote(message, signal) {
      const spec = noteSpeech().tts;
      if (!spec) throw new Error("尚未配置语音消息的 TTS（voiceNotes.tts 或 pipeline.tts）");
      const outputRate = 24000;
      return voiceNote(dataDir, message, tts.create(spec, { outputRate }), outputRate, signal);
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
      const spec = noteSpeech().asr;
      if (!spec) return;
      const adapter = asr.create(spec, { keyterms: () => hotwordStore.list() });
      const signal = AbortSignal.timeout(30_000);
      const result = adapter.transcribeFile
        ? await adapter.transcribeFile({
          data: await openAsBlob(attachment.path, { type: attachment.mime }),
          name: attachment.name ?? "voice",
          mime: attachment.mime,
        }, { signal })
        : await adapter.transcribe(await decodeToPcm16k(attachment.path, signal), { signal });
      return hotwordStore.correct(result.trim()) || undefined;
    },
  });
  const recipient = { id: "voice", priority: 100, deliver: voice.deliver };
  void ctx.inject(["paAgentmsg"], (scope) => {
    scope.effect(() => (scope.get("paAgentmsg") ?? invariantFailure("Expected scope.get")).setUserRecipient(recipient));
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
          openBranch: pipelineTools ? async (id, reason, background) => {
            const host = service();
            if (!host?.openVoice) throw new Error("语音分支宿主尚未就绪");
            const tools = pipelineTools ?? invariantFailure("Expected pipelineTools");
            return host.openVoice({
              id, reason, background, hotwords: hotwordStore.list().slice(-100),
              operations: tools.list().map(({ name, description, parameters }) => ({ name, description, parameters })),
              execute: (name, args, signal) => tools.execute(name, args, { signal }),
            });
          } : undefined,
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
