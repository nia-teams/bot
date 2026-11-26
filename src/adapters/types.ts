import type { Tool } from '@nia-teams/agent-core';
import type { IngressAttachment, IngressEvent } from '../ingress.js';
import type { Sandbox } from '../providers/types.js';
import type { McpServerConfig } from '../mcp.js';

export const CORE_OUTBOUND_TYPES = ['text', 'image', 'file', 'audio', 'video'] as const;
export type CoreOutboundTypeName = typeof CORE_OUTBOUND_TYPES[number];
export type ChannelChatType = 'private' | 'group';
export interface OutboundTypeDefinition {
  contentType: string;
  description?: string;
  properties: Readonly<Record<string, Record<string, unknown> | boolean>>;
  required?: readonly string[];
}
export type CoreOutboundMessage =
  | { contentType: 'text'; content: string; mentions?: string[]; replyToEventId?: string }
  | { contentType: 'image'; mediaUrl?: string; filePath?: string }
  | { contentType: 'file'; fileName: string; mediaUrl?: string; filePath?: string; fileSize?: number }
  | { contentType: 'audio' | 'video'; mediaUrl?: string; filePath?: string; duration?: number };
export type OutboundMessage = { contentType: string } & Record<string, unknown>;
export interface OutboundSendResult {
  success: boolean;
  status: 'sent' | 'queued' | 'partial' | 'timeout' | 'failed';
  taskId: string;
  results?: Array<{ eventId?: string; success: boolean; error?: string }>;
}
export interface HistoryParams { limit: number; since?: number; until?: number }
export interface StandardHistoryItem {
  eventId: string; sendTime: number; origin: string; contentType: string; userId: string; userName: string; content: string;
}
export interface StandardHistoryResponse {
  status: 'success'; chatType: ChannelChatType; groupName?: string; items: StandardHistoryItem[]; hasMore: boolean;
}
export interface EndpointContext {
  sessionId: string; botId: string; groupId: string; channelChatType: ChannelChatType;
  metadata?: Readonly<Record<string, unknown>>; eventId?: string; traceId?: string;
  sandbox: Sandbox; signal: AbortSignal;
}
export interface EndpointWebhookRequest {
  method: string; path: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
}
export interface EndpointWebhookResult {
  status: number; headers?: Record<string, string>; body: unknown; ingressEvents?: IngressEvent[];
}
export interface EndpointAdapter {
  readonly channel: string;
  readonly outboundTypes?: readonly (CoreOutboundTypeName | OutboundTypeDefinition)[];
  readonly mcpServers?: readonly McpServerConfig[];
  readonly webhookRoute?: { path: string; handle(req: EndpointWebhookRequest): Promise<EndpointWebhookResult> };
  downloadAttachment?(req: { groupId: string; metadata?: Readonly<Record<string, unknown>>; eventId: string;
    attachment: IngressAttachment; signal?: AbortSignal }): Promise<{ data: Uint8Array; fileName?: string; mimeType?: string; transcript?: string }>;
  sendMessage(ctx: EndpointContext, messages: OutboundMessage[]): Promise<OutboundSendResult>;
  getChatHistory?(ctx: EndpointContext, params: HistoryParams): Promise<StandardHistoryResponse>;
  createExtensionTools?(ctx: Omit<EndpointContext, 'signal'>): Tool[];
}

/** Upload a file from the bound sandbox for outbound delivery. */
export type MediaUploader = (sandbox: Sandbox, filePath: string, isImage: boolean, signal: AbortSignal) => Promise<{ url: string; size?: number }>;
