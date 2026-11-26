import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { Tool, ToolContext } from '@nia-teams/agent-core';

export const MAX_MCP_RESPONSE_BYTES = 8 * 1024 * 1024;
function trustedId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value === value.trim();
}

export interface McpCallContext {
  readonly sessionId: string;
  readonly botId: string;
  readonly userId: string;
  readonly groupId: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly method: 'tools/list' | 'tools/call';
  readonly serverName: string;
  readonly toolName?: string;
  readonly turnId?: string;
  readonly toolCallId?: string;
  readonly trigger: Readonly<Record<string, unknown>>;
}
/** Trusted application code, not a model-callable tool. Replaces the default
 * payload explicitly; use buildTrustedMcpMeta(ctx) to preserve its guarantees. */
export type McpMetaBuilder = (ctx: McpCallContext) => Record<string, unknown>;
export function buildTrustedMcpMeta(ctx: McpCallContext): Record<string, unknown> {
  const { sessionId, botId, groupId, metadata, userId, trigger } = ctx;
  return {
    identity: { sessionId, botId, groupId, userId, ...(metadata ? { metadata } : {}), ...(trustedId(trigger.eventId) ? { eventId: trigger.eventId } : {}),
      ...(typeof trigger.accountId === 'string' ? { accountId: trigger.accountId } : {}) },
    ...(typeof trigger.traceId === 'string' ? { source: { traceId: trigger.traceId } } : {}),
    ...(ctx.method === 'tools/call' ? { idempotency: { sessionId, turnId: ctx.turnId, toolCallId: ctx.toolCallId, eventId: trigger.eventId } } : {}),
  };
}
export interface McpToolsOptions {
  request?: typeof fetch;
  buildMeta?: McpMetaBuilder;
}
export interface McpServerConfig {
  name: string;
  url: string;
  /** Service-owned credentials, never included in tools or prompts. */
  headers?: Record<string, string>;
}
function privateHttpHost(host: string): boolean {
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true;
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
  }
  const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
  return dnsName.test(host) && (!host.includes('.') || host.endsWith('.svc') || host.endsWith('.svc.cluster.local'));
}
export function parseMcpServers(value: unknown): McpServerConfig[] {
  if (!Array.isArray(value)) throw new Error('MCP_SERVERS_JSON must be an array');
  const names = new Set<string>();
  return value.map(server => {
    if (!server || typeof server !== 'object' || Array.isArray(server)) throw new Error('Invalid MCP server');
    const { name, url, headers } = server as McpServerConfig;
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(name) || names.has(name)) throw new Error('Invalid/duplicate MCP name');
    names.add(name);
    const address = new URL(url);
    if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password || address.hash) throw new Error('Invalid MCP URL');
    if (address.protocol === 'http:' && !privateHttpHost(address.hostname)) throw new Error('Public MCP endpoints require HTTPS');
    if (headers !== undefined && (!headers || typeof headers !== 'object' || Array.isArray(headers) ||
        Object.entries(headers).some(([k, v]) => typeof v !== 'string' || /[\r\n]/.test(k + v)))) throw new Error('Invalid MCP headers');
    return { name, url, ...(headers ? { headers } : {}) };
  });
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid MCP object');
  return value as Record<string, unknown>;
}
/** One lightweight HTTP transport per configured mount per Host turn; no wrapper host,
 * global identity context, tool cache, retries or alternate execution path.
 * MCP_SERVERS_JSON is trusted operator configuration, never model/user input.
 * HTTP is restricted to loopback/RFC1918 and internal service names, including
 * *.svc / *.svc.cluster.local; public hosts require HTTPS. */
export async function createMcpTools(servers: readonly McpServerConfig[], identity: {
  sessionId: string; botId: string; groupId: string; userId: string; metadata?: Readonly<Record<string, unknown>>;
}, currentEvent: () => Record<string, unknown>, options: McpToolsOptions = {}): Promise<Tool[]> {
  const { request = fetch, buildMeta = buildTrustedMcpMeta } = options;
  const tools: Tool[] = [];
  for (const server of parseMcpServers(servers)) {
    let session: string | undefined;
    let protocol = '2025-03-26';
    function meta(ctx?: ToolContext, toolName?: string) {
      const trigger = structuredClone(currentEvent());
      if (ctx && (ctx.sessionId !== identity.sessionId || !trustedId(ctx.turnId) || !trustedId(ctx.toolCallId))) throw new Error('Missing trusted MCP call context');
      if ((ctx || trigger.eventId !== undefined) && !trustedId(trigger.eventId)) throw new Error('Missing trusted triggering event');
      const built = object(buildMeta({ ...identity, ...(trustedId(trigger.userId) ? { userId: trigger.userId } : {}), method: ctx ? 'tools/call' : 'tools/list', serverName: server.name,
        ...(toolName ? { toolName } : {}), ...(ctx ? { turnId: ctx.turnId, toolCallId: ctx.toolCallId } : {}),
        trigger }));
      if (Object.getPrototypeOf(built) !== Object.prototype && Object.getPrototypeOf(built) !== null) throw new Error('MCP metadata must be a plain JSON object');
      return object(JSON.parse(JSON.stringify(built))); // Validate serialization before sending.
    }
    async function rpc(method: string, params: Record<string, unknown>, ctx?: ToolContext, notification = false): Promise<Record<string, unknown>> {
      const id = randomUUID();
      const headers = new Headers(server.headers);
      headers.set('Content-Type', 'application/json');
      headers.set('Accept', 'application/json, text/event-stream');
      headers.set('MCP-Protocol-Version', protocol);
      if (session) headers.set('Mcp-Session-Id', session);
      const response = await request(server.url, {
        method: 'POST', headers, redirect: 'error',
        signal: ctx ? AbortSignal.any([ctx.signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(30_000),
        body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id }), method, params }),
      });
      if (!response.ok) throw new Error(`MCP ${server.name}: HTTP ${response.status}`);
      session = response.headers.get('mcp-session-id') ?? session;
      if (notification) { await response.body?.cancel(); return {}; }
      function result(value: unknown): Record<string, unknown> | undefined {
        const message = object(value);
        if (message.id !== id) return undefined;
        if (message.jsonrpc !== '2.0' || message.error) throw new Error(`MCP ${server.name}: JSON-RPC error`);
        return object(message.result);
      }
      const sse = response.headers.get('content-type')?.includes('text/event-stream');
      if (!response.body) throw new Error('Missing MCP response body');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '', bytes = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > MAX_MCP_RESPONSE_BYTES) throw new Error('MCP response exceeds 8 MiB');
          buffer += decoder.decode(value, { stream: true });
          if (!sse) continue;
          let boundary: RegExpExecArray | null;
          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const frame = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary[0].length);
            const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
              .map(line => line.slice(5).replace(/^ /, '')).join('\n');
            if (data) { const matched = result(JSON.parse(data)); if (matched) return matched; }
          }
        }
        if (!sse) {
          const data = result(JSON.parse(buffer + decoder.decode()));
          if (!data) throw new Error('MCP response ID mismatch');
          return data;
        }
        throw new Error('MCP SSE ended without matching response');
      } finally { await reader.cancel(); reader.releaseLock(); }
    }
    const initialized = await rpc('initialize', { protocolVersion: protocol, capabilities: {},
      clientInfo: { name: '@nia-teams/bot', version: '0.1.0' } });
    if (initialized.protocolVersion !== undefined) {
      if (typeof initialized.protocolVersion !== 'string' || !initialized.protocolVersion.trim()) throw new Error('Invalid MCP protocol version');
      protocol = initialized.protocolVersion;
    }
    await rpc('notifications/initialized', {}, undefined, true);
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const listed = await rpc('tools/list', { ...(cursor ? { cursor } : {}), _meta: meta() });
      if (!Array.isArray(listed.tools)) throw new Error('Invalid MCP tools/list');
      for (const entry of listed.tools) {
        const tool = object(entry);
        if (typeof tool.name !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(tool.name)) throw new Error('Invalid MCP tool name');
        const rawName = tool.name;
        const name = `${server.name}__${rawName}`;
        if (name.length > 64 || tools.some(t => t.name === name)) throw new Error('Invalid/duplicate MCP tool name');
        tools.push({ name, description: typeof tool.description === 'string' ? tool.description : rawName,
          inputSchema: object(tool.inputSchema),
          async execute(input, ctx) {
            const trustedMeta = meta(ctx, rawName);
            const { _meta: ignored, ...args } = input;
            const called = await rpc('tools/call', { name: rawName, arguments: args, _meta: trustedMeta }, ctx);
            if (called.isError) throw new Error(`MCP tool error: ${JSON.stringify(called)}`);
            return JSON.stringify(called);
          } });
      }
      if (listed.nextCursor !== undefined && typeof listed.nextCursor !== 'string') throw new Error('Invalid MCP cursor');
      cursor = listed.nextCursor as string | undefined;
      if (cursor && cursors.has(cursor)) throw new Error('Repeated MCP cursor');
      if (cursor) cursors.add(cursor);
    } while (cursor);
  }
  return tools;
}
