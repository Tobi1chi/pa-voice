import { fail as invariantFailure } from "node:assert/strict";
import { systemClock } from "./config.ts";
import { createVoiceSession } from "./session.ts";
import type { VoiceSession } from "./session.ts";
import type { AudioPeer, Delegator, PeerHello } from "./types.ts";

type SessionOptions = Parameters<typeof createVoiceSession>[0];
type Call = { session: VoiceSession; delegator: Delegator };

export function createCallManager(options: Omit<SessionOptions, "delegator" | "conversationId"> & {
  selectDelegator: () => Delegator;
}) {
  const { store, clock = systemClock, selectDelegator, log = () => {} } = options;
  const newest = store.listConversations().at(-1);
  const age = newest && clock.now() - Date.parse(newest.startedAt);
  let recoverId = newest && newest.endedAt === null && age !== undefined && age >= 0 && age < 24 * 60 * 60_000 ? newest.id : undefined;
  let current: Call | undefined;
  let closed = false;
  let handoffs: Promise<void>[] = [];
  const recoveryTimer = recoverId === undefined ? undefined : clock.setTimeout(() => {
    if (!recoverId || closed) return;
    const delegator = selectDelegator();
    handoffs = store.takeUnspoken(recoverId, "no-client-after-restart").map(async (result) => {
      try {
        await delegator.undelivered?.(result);
      } catch {
        log("warn", "重启后转交未播报的结果失败。");
      }
    });
  }, 60_000);

  async function close(): Promise<void> {
    closed = true;
    if (recoveryTimer !== undefined) clock.clearTimeout(recoveryTimer);
    await Promise.all([current?.session.close("shutdown"), ...handoffs]);
  }

  return {
    get current() { return current; },
    attach(peer: AudioPeer, hello: PeerHello): void {
      if (closed) {
        peer.close("shutdown");
        return;
      }
      const previous = current;
      if (previous && hello.resumeToken === previous.session.resumeToken) {
        previous.session.attach(peer, hello);
        return;
      }
      if (previous?.session.snapshot().attached) {
        peer.send({ type: "notice", level: "warn", text: "已经在通话中。" });
        peer.close("已经在通话中");
        return;
      }
      if (recoveryTimer !== undefined) clock.clearTimeout(recoveryTimer);
      if (previous) void previous.session.close("replaced");
      const delegator = selectDelegator();
      const session = createVoiceSession({
        ...options, delegator, conversationId: recoverId,
        reason: hello.invited?.reason,
        context: hello.invited?.reason ? {
          async load() {
            const context = await options.context?.load() ?? { persona: "" };
            return { ...context, situation: [context.situation, `是你打来的电话。来电缘由：${(hello.invited ?? invariantFailure("Expected hello.invited")).reason}`].filter(Boolean).join("\n") };
          },
        } : options.context,
        onEnded(reason) {
          if (current?.session === session) current = undefined;
          options.onEnded?.(reason);
        },
      });
      recoverId = undefined;
      current = { session, delegator };
      session.attach(peer, hello);
      void session.start().then(() => {
        if (hello.invited?.reason) {
          return session.deliver({ key: hello.invited.key, text: hello.invited.reason, urgent: false });
        }
      }).catch(() => { /* The session reports the connection failure to the peer. */ });
    },
    close,
  };
}
