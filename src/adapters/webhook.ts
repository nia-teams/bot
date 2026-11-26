import { randomUUID } from 'node:crypto';
import type { EndpointAdapter, OutboundSendResult, StandardHistoryResponse } from './types.js';
import { deadline, publicDownloadDispatcher, readBytes, readJson, validatePublicDownloadUrl, validateServiceUrl } from '../http-url.js';
import { MAX_ATTACHMENT_BYTES } from '../tools/workspace-tools.js';
import { parseOutboundTypes } from '../tools/endpoint-tools.js';
import { parseMcpServers, type McpServerConfig } from '../mcp.js';

export interface WebhookAdapterOptions {
  channel?: string; outboundUrl: string; historyUrl?: string; bearerToken?: string;
  headers?: Record<string, string>; outboundTypes?: EndpointAdapter['outboundTypes']; mcpServers?: readonly McpServerConfig[];
  timeoutMs?: number; fetch?: typeof fetch;
}
const statuses = ['sent', 'queued', 'partial', 'timeout', 'failed'];
function isSendResult(value: unknown): value is OutboundSendResult {
  const v = value as OutboundSendResult;
  return !!v && typeof v.success === 'boolean' && statuses.includes(v.status) && typeof v.taskId === 'string' && !!v.taskId &&
    (v.results === undefined || (Array.isArray(v.results) && v.results.length <= 4 && v.results.every(item => item && typeof item.success === 'boolean' &&
      (item.eventId === undefined || typeof item.eventId === 'string') && (item.error === undefined || typeof item.error === 'string'))));
}
function isHistory(value: unknown): value is StandardHistoryResponse {
  const v = value as StandardHistoryResponse;
  return !!v && v.status === 'success' && ['private', 'group'].includes(v.chatType) && typeof v.hasMore === 'boolean' &&
    (v.groupName === undefined || typeof v.groupName === 'string') && Array.isArray(v.items) && v.items.every(item => item &&
      Number.isFinite(item.sendTime) && [item.eventId, item.origin, item.contentType, item.userId, item.userName, item.content].every(x => typeof x === 'string'));
}
export function createWebhookAdapter(options: WebhookAdapterOptions): EndpointAdapter {
  const outboundUrl = validateServiceUrl(options.outboundUrl, 'Webhook outbound URL');
  const historyUrl = options.historyUrl === undefined ? undefined : validateServiceUrl(options.historyUrl, 'Webhook history URL');
  const headers = new Headers(options.headers);
  if (options.bearerToken !== undefined) headers.set('Authorization', `Bearer ${options.bearerToken}`);
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 120_000)) throw new Error('Invalid webhook timeout');
  const request = options.fetch ?? fetch;
  const timeout = options.timeoutMs ?? 15_000;
  return {
    channel: options.channel ?? 'webhook',
    outboundTypes: options.outboundTypes === undefined ? undefined : parseOutboundTypes(options.outboundTypes),
    mcpServers: options.mcpServers === undefined ? undefined : parseMcpServers(options.mcpServers),
    async sendMessage(ctx, messages) {
      const taskId = randomUUID();
      const signal = deadline(timeout, ctx.signal);
      try {
        const outgoing = new Headers(headers);
        outgoing.set('Content-Type', 'application/json');
        const response = await request(outboundUrl.href, { method: 'POST', headers: outgoing, redirect: 'error', signal,
          body: JSON.stringify({ taskId, traceId: ctx.traceId ?? ctx.eventId ?? taskId, botId: ctx.botId, sessionId: ctx.sessionId,
            groupId: ctx.groupId, channelChatType: ctx.channelChatType, metadata: ctx.metadata ?? {}, messages, timestamp: Date.now() }) });
        if (!response.ok) {
          await response.body?.cancel();
          return { success: false, status: response.status >= 500 || response.status === 408 ? 'timeout' : 'failed', taskId };
        }
        const result = await readJson(response);
        if (!isSendResult(result)) return { success: false, status: 'timeout', taskId };
        return { success: result.success, status: result.status, taskId: result.taskId,
          ...(result.results ? { results: result.results.map(({ eventId, success, error }) => ({ eventId, success, error })) } : {}) };
      } catch (err) {
        const uncertain = signal.aborted || (err as { name?: string }).name === 'TimeoutError' || err instanceof TypeError;
        return { success: false, status: uncertain ? 'timeout' : 'failed', taskId };
      }
    },
    getChatHistory: historyUrl === undefined ? undefined : async (ctx, params) => {
      const url = new URL(historyUrl);
      for (const [key, value] of Object.entries({ botId: ctx.botId, groupId: ctx.groupId, ...params })) if (value !== undefined) url.searchParams.set(key, String(value));
      const result = await readJson(await request(url.href, { method: 'GET', headers, redirect: 'error', signal: deadline(timeout, ctx.signal) }), 4 * 1024 * 1024);
      if (!isHistory(result) || result.chatType !== ctx.channelChatType) throw new Error('Invalid webhook history response');
      return { ...result, items: result.items.slice(0, params.limit) };
    },
    async downloadAttachment({ attachment, signal }) {
      if (!attachment.mediaUrl) throw new Error('Attachment mediaUrl is required');
      const url = validatePublicDownloadUrl(attachment.mediaUrl);
      const opts = { method: 'GET', redirect: 'error' as const, dispatcher: publicDownloadDispatcher, signal: deadline(60_000, signal) };
      const response = await request(url.href, opts);
      return { data: await readBytes(response, MAX_ATTACHMENT_BYTES), fileName: attachment.name, mimeType: response.headers.get('content-type') ?? attachment.mimeType };
    },
  };
}
