import type { ConversationArchive, DelegationTask } from "@pa-voice/core";
import type { ExternalEvent, PaAgentmsg, UserMessage, UserRecipient } from "../src/agentmsg-types.ts";

export function task(id = "one", revision = 1, request = "帮我查周四的航班"): DelegationTask {
  return { id, revision, request, conversationId: "call", at: "2026-11-29T00:00:00.000Z", context: [] };
}

export const archive: ConversationArchive = {
  conversationId: "call", reason: "hangup", startedAt: "2026-11-29T00:00:00.000Z", endedAt: "2026-11-29T00:01:38.000Z",
  turns: [{ role: "user", text: "帮我查周四的航班", interrupted: false, at: "2026-11-29T00:00:05.000Z" }],
  tasks: [{ id: "one", revision: 1, request: "查周四的航班", result: "上午九点有一班", state: "heard", at: "2026-11-29T00:00:05.000Z" }],
};

export function fakeAgentmsg() {
  const messages: UserMessage[] = [];
  const events: ExternalEvent[] = [];
  const recipients = new Set<UserRecipient>();
  const ok = { accepted: true, duplicate: false };
  const hooks: { send?: PaAgentmsg["userMessage"]; publish?: PaAgentmsg["publish"] } = {};
  const service: PaAgentmsg = {
    async userMessage(message) {
      messages.push(message);
      return hooks.send?.(message) ?? ok;
    },
    async publish(event) {
      events.push(event);
      return hooks.publish?.(event) ?? ok;
    },
    setUserRecipient(recipient) {
      recipients.add(recipient);
      return () => { recipients.delete(recipient); };
    },
  };
  return { messages, events, recipients, hooks, service };
}
