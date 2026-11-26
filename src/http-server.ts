import type { EndpointRegistry } from './adapters/registry.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AgentHost } from '@nia-teams/agent-core/host';
import { decodeSessionId } from './identity.js';
import { validateIngressEvent, type ControlEvent, type IngressEvent } from './ingress.js';
const standardFields = new Set(['eventId', 'botId', 'groupId', 'channel', 'channelChatType', 'addressed', 'userId', 'userName',
  'contentType', 'content', 'mediaUrl', 'fileName', 'attachments', 'metadata', 'timestamp', 'eventType']);
const controlFields = new Set(['eventId', 'botId', 'groupId', 'userId', 'userName', 'content', 'timestamp', 'eventType', 'role', 'silent', 'paused', 'accountId', 'traceId']);
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected event object');
  return value as Record<string, unknown>;
}
function parseEvent(value: unknown): IngressEvent {
  const event = object(value);
  if (Object.keys(event).some(key => !standardFields.has(key))) throw new Error('Unknown inbound field');
  validateIngressEvent(event as unknown as IngressEvent);
  return event as unknown as IngressEvent;
}
function parseControl(value: unknown): ControlEvent {
  const event = object(value);
  if (Object.keys(event).some(key => !controlFields.has(key))) throw new Error('Unknown control field');
  const control = { userId: 'system', userName: 'System', content: '', role: 'system', ...event } as ControlEvent;
  validateIngressEvent({ ...control, channelChatType: 'private' });
  return control;
}
export function createFrameworkServer(botId: string, framework: {
  ingress: (event: IngressEvent, proof?: unknown) => Promise<unknown>;
  host: Pick<AgentHost, 'openSnapshotStream'>;
  validateSession?: (sessionId: string) => Promise<void>;
  ingressInternal?: (event: ControlEvent) => Promise<unknown>;
  ingressVerified?: (event: IngressEvent) => Promise<unknown>;
}, authenticate: (userId: string, proof: unknown) => Promise<void>, endpoints?: EndpointRegistry,
  authenticateControl?: (proof: unknown) => Promise<void>) {
  const server = createServer(async (request, response) => {
    if ((request.method === 'GET' || request.method === 'HEAD') && request.url === '/healthz') {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(request.method === 'HEAD' ? undefined : '{"ok":true}');
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/sessions/')) {
      try {
        const match = /^\/sessions\/([^/]+)\/events$/.exec(request.url);
        if (!match) { response.writeHead(404).end(); return; }
        const sessionId = decodeURIComponent(match[1]!);
        const identity = decodeSessionId(sessionId);
        if (identity.botId !== botId) throw new Error('Wrong bot');
        await authenticate(identity.workspaceKey, request.headers.authorization);
        await framework.validateSession?.(sessionId);
        await framework.host.openSnapshotStream(response, { sessionId, format: 'sse' });
      } catch {
        if (response.headersSent) response.destroy();
        else response.writeHead(401).end();
      }
      return;
    }
    const control = request.method === 'POST' && request.url === '/control/events';
    if (control) {
      try {
        if (!authenticateControl || !framework.ingressInternal) throw new Error('Control disabled');
        await authenticateControl(request.headers.authorization);
      } catch { response.writeHead(401).end(); return; }
    }
    const path = request.url?.split('?')[0] ?? '';
    const webhook = endpoints?.forWebhook(path);
    if (request.method !== 'POST' || (request.url !== '/events' && !webhook && !control)) { response.writeHead(404).end(); return; }
    let dispatching = false;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 1024 * 1024) throw new Error('Request exceeds 1 MiB');
        chunks.push(bytes);
      }
      const rawBody = Buffer.concat(chunks);
      if (webhook) {
        if (!webhook.webhookRoute || !framework.ingressVerified) { response.writeHead(404).end(); return; }
        const result = await webhook.webhookRoute.handle({ method: request.method!, path: request.url!, headers: request.headers, rawBody });
        if (result.ingressEvents?.length && (result.status < 200 || result.status >= 300)) throw new Error('Invalid adapter result');
        for (const event of result.ingressEvents ?? []) {
          if (event.botId !== botId || event.channel !== webhook.channel) throw new Error('Adapter identity mismatch');
          dispatching = true;
          await framework.ingressVerified(event);
        }
        response.writeHead(result.status, { 'Content-Type': 'application/json', ...result.headers }).end(JSON.stringify(result.body));
        return;
      }
      const value: unknown = JSON.parse(rawBody.toString('utf8'));
      const result = control ? await framework.ingressInternal!(parseControl(value)) : await framework.ingress(parseEvent(value), request.headers.authorization);
      response.writeHead(202, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    } catch {
      // Avoid leaking tokens, user content, storage identifiers or provider errors to the caller.
      response.writeHead(webhook && dispatching ? 503 : 400, { 'Content-Type': 'application/json' }).end('{"error":"event rejected"}');
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return server;
}
export async function listen(server: ReturnType<typeof createFrameworkServer>, port = 3000, host = '0.0.0.0') {
  server.listen(port, host);
  await once(server, 'listening'); // rejects bind errors; caller closes already-started Host
}
