import type { Attachment, Button, DeliveryResult } from "@pa-voice/core";

export interface ExternalEvent {
  id: string;
  source: string;
  kind: string;
  occurredAt: string;
  asked: boolean;
  summary: string;
  refs: string[];
  trust: "system" | "external";
  topic?: string;
  data?: Record<string, unknown>;
}

export interface UserMessage {
  id: string;
  channel: string;
  conversation: string;
  at: string;
  text: string;
  attachments: Attachment[];
  replyToKey?: string;
  cancels?: string;
}

export interface UserDelivery {
  key: string;
  text: string;
  buttons?: Button[];
  topic?: string;
  urgent: boolean;
  preferChannel?: string;
  attachments?: Attachment[];
  inReplyTo?: string;
}

export interface UserRecipient {
  id?: string;
  priority?: number;
  deliver(delivery: UserDelivery): Promise<DeliveryResult>;
}

interface Receipt { accepted: boolean; duplicate: boolean; }

export interface PaAgentmsg {
  publish(event: ExternalEvent): Promise<Receipt>;
  userMessage(message: UserMessage): Promise<Receipt>;
  setUserRecipient(recipient: UserRecipient): () => void;
}
