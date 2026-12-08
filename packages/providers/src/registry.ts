import type { VoiceProvider } from "@pa-voice/core";
import type { ToolRegistry } from "./tools.ts";

export interface ProviderBuildContext {
  config: Record<string, unknown>;
  tools?: ToolRegistry;
}

export type VoiceProviderFactory = (ctx: ProviderBuildContext) => VoiceProvider;

export interface VoiceProviderRegistry {
  register(id: string, factory: VoiceProviderFactory): void;
  unregister(id: string): boolean;
  has(id: string): boolean;
  list(): string[];
  create(id: string, ctx: ProviderBuildContext): VoiceProvider;
}

export function createProviderRegistry(
  initial: Record<string, VoiceProviderFactory> = {},
): VoiceProviderRegistry {
  const factories = new Map<string, VoiceProviderFactory>(Object.entries(initial));
  return {
    register(id, factory) {
      if (!id.trim()) throw new Error("Provider id 不能为空");
      factories.set(id, factory);
    },
    unregister(id) {
      return factories.delete(id);
    },
    has(id) {
      return factories.has(id);
    },
    list() {
      return [...factories.keys()];
    },
    create(id, ctx) {
      const factory = factories.get(id);
      if (!factory) {
        throw new Error(`未注册的语音 Provider：${id}（可用：${[...factories.keys()].join(", ") || "无"}）`);
      }
      return factory(ctx);
    },
  };
}
