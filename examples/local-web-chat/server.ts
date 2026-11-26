import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ILLMClient } from '@nia-teams/ai';
import type { IngressAttachment, IngressEvent } from '../../src/index.js';
import type { ChannelChatType, StandardHistoryItem, StandardHistoryResponse } from '../../src/adapters/types.js';

const host = '127.0.0.1';
const botId = 'local-demo';
const channel = 'web';
const maxMediaBytes = 5 * 1024 * 1024;
const maxEncodedMedia = 4 * Math.ceil(maxMediaBytes / 3);
const mediaRoute = /^\/api\/media\/([0-9a-f-]{36})$/;
const mediaByExtension: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.flac': 'audio/flac', '.opus': 'audio/ogg',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.ogv': 'video/ogg',
};
const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const roomSpecs = {
  'dm-default': { type: 'private', name: 'Private Chat' },
  'group-demo': { type: 'group', name: 'Group Chat' },
} as const;
interface MediaRef { url: string; name: string; size?: number }
interface MediaBlob { name: string; mime: string; bytes: Buffer; inbound?: { groupId: string; eventId: string } }
interface Card { title: string; body: string; fields?: { label: string; value: string }[]; linkUrl?: string; linkLabel?: string }
interface Room {
  id: string;
  type: ChannelChatType;
  name: string;
  timeline: { item: StandardHistoryItem; media?: MediaRef; card?: Card }[];
  clients: Set<ServerResponse>;
  trimmed: boolean;
}
interface DemoOptions {
  client?: ILLMClient;
  env?: NodeJS.ProcessEnv;
  webPort?: number;
  frameworkPort?: number;
  agentDir?: string;
  workspacesRootDir?: string;
}

function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
}
async function readObject(request: IncomingMessage, maxBytes = 96 * 1024): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new Error('Expected JSON');
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk); size += bytes.length;
    if (size > maxBytes) throw new Error('Request too large');
    chunks.push(bytes);
  }
  return object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}
function boundedString(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new Error('Invalid text');
  return value.trim();
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object');
  return value as Record<string, unknown>;
}
function fileName(value: unknown) {
  const name = boundedString(value, 256);
  if (/[\x00-\x1f\x7f/\\\uD800-\uDFFF]/u.test(name) || name === '.' || name === '..') throw new Error('Invalid filename');
  return name;
}
function checkMediaSize(bytes: Buffer) {
  if (bytes.length > maxMediaBytes) throw new Error('Attachments are limited to 5 MiB');
}
function parseUpload(value: unknown) {
  const upload = object(value), name = fileName(upload.name);
  if (typeof upload.data !== 'string' || upload.data.length > maxEncodedMedia) throw new Error('Invalid attachment');
  if (upload.mime !== undefined && (typeof upload.mime !== 'string' || upload.mime.length > 256 ||
      (upload.mime !== '' && !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(upload.mime)))) {
    throw new Error('Invalid attachment MIME type');
  }
  const bytes = Buffer.from(upload.data, 'base64');
  checkMediaSize(bytes);
  if (bytes.toString('base64') !== upload.data) throw new Error('Invalid attachment encoding');
  return { bytes, name, mime: upload.mime };
}
function webLink(value: unknown) {
  const url = new URL(boundedString(value, 4096));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid URL');
  return url;
}
function parseCard(value: Record<string, unknown>): Card {
  const { fields } = value;
  if (fields !== undefined && (!Array.isArray(fields) || fields.length > 8)) throw new Error('Invalid card fields');
  return { title: boundedString(value.title, 256), body: boundedString(value.body, 4000),
    ...(fields && { fields: fields.map(entry => {
      const field = object(entry);
      return { label: boundedString(field.label, 128), value: boundedString(field.value, 512) };
    }) }),
    ...(value.linkUrl !== undefined && { linkUrl: webLink(value.linkUrl).href }),
    ...(value.linkLabel !== undefined && { linkLabel: boundedString(value.linkLabel, 128) }),
  };
}
function timelineEvent({ item, media, card }: Room['timeline'][number]) {
  return { ...item, ...(media && { media }), ...(card && { card }) };
}
function timeParam(params: URLSearchParams, key: string): number | undefined {
  const value = params.get(key);
  if (value === null) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`Invalid ${key}`);
  return Number(value);
}
function envPort(env: NodeJS.ProcessEnv, key: 'WEB_PORT' | 'AGENT_PORT', fallback: number) {
  const value = env[key];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) > 65_535) throw new Error(`${key} must be a port number from 0 to 65535`);
  return Number(value);
}
function origin(server: Server) {
  return `http://${host}:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server) {
  if (!server.listening) return;
  const done = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  server.closeAllConnections();
  await done;
}
function frame(event: string, data: unknown) { return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; }
function append(room: Room, entry: Room['timeline'][number]) {
  room.timeline.push(entry);
  if (room.timeline.length > 500) { room.timeline.shift(); room.trimmed = true; }
  const update = frame('message', timelineEvent(entry));
  for (const client of room.clients) {
    if (client.writableLength > 256 * 1024) client.destroy();
    else client.write(update);
  }
}

/** Loopback-only demo. local-fs shell executes trusted code with host user permissions. */
export async function startLocalWebChat(options: DemoOptions = {}) {
  // Use the same framework entry point in a source checkout and an installed npm package.
  const modulePath = new URL(existsSync(join(packageRoot, 'src', 'index.ts')) ? '../../src/index.ts' : '../../dist/index.js', import.meta.url);
  const { createEndpointRegistry, createFrameworkServer, createSessionGateHooks, createWebhookAdapter, listen, loadConfig,
    projectIngressMessage, startFramework, CORE_OUTBOUND_TYPES, defineOutboundType, rasterImageMime, readWorkspaceBinary }: typeof import('../../src/index.js') = await import(modulePath.href);
  const env = options.env ?? process.env;
  const webPort = options.webPort ?? envPort(env, 'WEB_PORT', 4100);
  const frameworkPort = options.frameworkPort ?? envPort(env, 'AGENT_PORT', 3000);
  const config = loadConfig({ BOT_ID: botId, WORKSPACE_PROVIDER: 'local-fs', GROUP_POLICY: 'mention-silent',
    LOCAL_AGENT_DIR: options.agentDir ?? join(packageRoot, 'agent'),
    LOCAL_WORKSPACES_ROOT_DIR: options.workspacesRootDir ?? env.LOCAL_WORKSPACES_ROOT_DIR ?? join(process.cwd(), '.local-web-chat', 'workspaces'),
    LLM_API_KEY: options.client ? 'injected-client' : env.LLM_API_KEY,
    LLM_MODEL: options.client ? options.client.getModelName() : env.LLM_MODEL,
    LLM_PROTOCOL: options.client ? undefined : env.LLM_PROTOCOL,
    LLM_BASE_URL: options.client ? undefined : env.LLM_BASE_URL });
  const html = await readFile(new URL('./index.html', import.meta.url));
  const rooms = new Map<string, Room>(Object.entries(roomSpecs).map(([id, spec]) => [id, {
    id, ...spec, timeline: [], clients: new Set(), trimmed: false,
  }]));
  const cardType = defineOutboundType({ contentType: 'card',
    description: 'Send a rich card with a title, body, and optional labeled fields or a link.',
    properties: { title: { type: 'string', minLength: 1, maxLength: 256 }, body: { type: 'string', minLength: 1, maxLength: 4000 },
      fields: { type: 'array', maxItems: 8, items: { type: 'object', additionalProperties: false,
        required: ['label', 'value'], properties: { label: { type: 'string', minLength: 1, maxLength: 128 }, value: { type: 'string', minLength: 1, maxLength: 512 } } } },
      linkUrl: { type: 'string', minLength: 1, maxLength: 4096 }, linkLabel: { type: 'string', minLength: 1, maxLength: 128 } },
    required: ['title', 'body'],
  });
  const blobs = new Map<string, MediaBlob>();
  const storeMedia = (bytes: Buffer, name: string, sourceMime?: string, inbound?: MediaBlob['inbound']) => {
    const hint = sourceMime?.toLowerCase() ?? '';
    const mime = rasterImageMime(bytes) ?? (/^(?:audio|video)\/[a-z0-9][a-z0-9.+_-]{0,63}$/.test(hint) ? hint
      : mediaByExtension[extname(name).toLowerCase()] ?? 'application/octet-stream');
    const id = randomUUID();
    if (blobs.size >= 64) blobs.delete(blobs.keys().next().value!);
    blobs.set(id, { bytes, name, mime, inbound });
    const media: MediaRef = { url: `${webUrl}/api/media/${id}`, name, size: bytes.length };
    return { id, mime, media };
  };
  const ingressProof = `Bearer ${randomUUID()}`;
  const callbackToken = randomUUID();
  let frameworkUrl: string | undefined;
  let webUrl: string;
  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    try {
      // A loopback bind alone does not prevent requests from another browser origin.
      if (request.headers.host !== new URL(webUrl).host || (request.headers.origin !== undefined && request.headers.origin !== webUrl)) {
        response.writeHead(403).end(); return;
      }
      const url = new URL(request.url ?? '/', webUrl);
      if (request.method === 'GET' && url.pathname === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; media-src 'self'; frame-ancestors 'none'; base-uri 'none'" }).end(html);
        return;
      }
      const mediaId = mediaRoute.exec(url.pathname)?.[1];
      if (request.method === 'GET' && mediaId) {
        const blob = blobs.get(mediaId);
        if (!blob) { response.writeHead(404).end(); return; }
        const inline = blob.mime !== 'application/octet-stream';
        const name = encodeURIComponent(blob.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`);
        const { bytes } = blob;
        const headers = { 'Content-Type': blob.mime, 'Cross-Origin-Resource-Policy': 'same-origin', 'Accept-Ranges': 'bytes',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${name}` };
        // Native audio/video players (including Safari) probe and seek with byte ranges.
        if (request.headers.range !== undefined) {
          const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
          const start = range?.[1] ? Number(range[1]) : Math.max(0, bytes.length - Number(range?.[2]));
          const end = Math.min(bytes.length - 1, range?.[1] && range[2] ? Number(range[2]) : bytes.length - 1);
          if (!range || (!range[1] && !range[2]) || !Number.isSafeInteger(start) || start > end) {
            response.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` }).end(); return;
          }
          response.writeHead(206, { ...headers, 'Content-Length': end - start + 1,
            'Content-Range': `bytes ${start}-${end}/${bytes.length}` }).end(bytes.subarray(start, end + 1));
          return;
        }
        response.writeHead(200, { ...headers, 'Content-Length': bytes.length }).end(bytes);
        return;
      }
      if (url.pathname.startsWith('/api/bot/')) {
        if (request.headers.authorization !== `Bearer ${callbackToken}`) { response.writeHead(401).end(); return; }
        if (request.method === 'GET' && url.pathname === '/api/bot/chat-history') {
          const room = rooms.get(url.searchParams.get('groupId') ?? '');
          if (!room || url.searchParams.get('botId') !== botId) { response.writeHead(404).end(); return; }
          const limit = timeParam(url.searchParams, 'limit') ?? 50;
          const since = timeParam(url.searchParams, 'since'), until = timeParam(url.searchParams, 'until');
          if (limit < 1 || limit > 200 || (since !== undefined && until !== undefined && since > until)) throw new Error('Invalid history range');
          const matching = room.timeline.map(entry => entry.item).filter(item => (since === undefined || item.sendTime >= since) && (until === undefined || item.sendTime <= until));
          const data: StandardHistoryResponse = { status: 'success', chatType: room.type, groupName: room.name,
            items: matching.slice(-limit), hasMore: matching.length > limit || (room.trimmed && (since === undefined || since <= room.timeline[0]!.item.sendTime)) };
          json(response, 200, data); return;
        }
        if (request.method === 'POST' && url.pathname === '/api/bot/send-message') {
          const payload = await readObject(request);
          const room = typeof payload.groupId === 'string' ? rooms.get(payload.groupId) : undefined;
          if (!room || payload.botId !== botId || payload.channelChatType !== room.type) { response.writeHead(404).end(); return; }
          const taskId = boundedString(payload.taskId, 128);
          if (!Array.isArray(payload.messages) || payload.messages.length < 1 || payload.messages.length > 4) throw new Error('Invalid messages');
          const entries = payload.messages.map((value): Room['timeline'][number] => {
            const message = object(value);
            const { contentType } = message;
            if (typeof contentType !== 'string') throw new Error('Invalid contentType');
            const item = { eventId: randomUUID(), sendTime: Date.now(), origin: 'assistant', contentType, userId: botId, userName: 'Bot' };
            if (contentType === 'text') return { item: { ...item, content: boundedString(message.content, 16_384) } };
            if (contentType === cardType.contentType) {
              const card = parseCard(message);
              return { item: { ...item, content: `${card.title}\n${card.body}` }, card };
            }
            if (contentType !== 'image' && contentType !== 'file' && contentType !== 'audio' && contentType !== 'video') throw new Error('Invalid contentType');
            const mediaUrl = webLink(message.mediaUrl);
            const localId = mediaUrl.origin === webUrl ? mediaRoute.exec(mediaUrl.pathname)?.[1] : undefined;
            const local = localId && blobs.get(localId);
            if (mediaUrl.origin === webUrl && !local) throw new Error('Unknown local media');
            if (local && (local.inbound || (contentType !== 'file' && !local.mime.startsWith(`${contentType}/`)))) throw new Error('Invalid outbound media');
            const name = contentType === 'file' ? fileName(message.fileName) : (local ? local.name : contentType);
            const size = local ? local.bytes.length : typeof message.fileSize === 'number' && Number.isSafeInteger(message.fileSize) && message.fileSize >= 0
              ? message.fileSize : undefined;
            return { item: { ...item, content: `[${contentType}: ${name}]` }, media: { url: mediaUrl.href, name, size } };
          });
          for (const entry of entries) append(room, entry);
          json(response, 200, { success: true, status: 'sent', taskId }); return;
        }
        response.writeHead(404).end(); return;
      }
      const route = /^\/api\/rooms\/([^/]+)\/(stream|messages)$/.exec(url.pathname);
      const room = route && rooms.get(route[1]!);
      if (!room) { response.writeHead(404).end(); return; }
      if (request.method === 'GET' && route[2] === 'stream') {
        if (room.clients.size >= 32) { response.writeHead(503).end(); return; }
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
        room.clients.add(response);
        response.on('close', () => room.clients.delete(response));
        response.write(frame('timeline', room.timeline.slice(-100).map(timelineEvent)));
        return;
      }
      if (request.method !== 'POST' || route[2] !== 'messages') { response.writeHead(405).end(); return; }
      if (!frameworkUrl) { response.writeHead(503).end(); return; }
      const input = await readObject(request, maxEncodedMedia + 32 * 1024);
      const userName = boundedString(input.sender, 64);
      if (/[\x00-\x1f\x7f]/.test(userName)) throw new Error('Invalid sender name');
      const draft = input.content === undefined ? '' : input.content;
      if (typeof draft !== 'string' || draft.length > 4000) throw new Error('Invalid caption');
      const caption = draft.trim();
      const upload = input.attachment === undefined ? undefined : parseUpload(input.attachment);
      if (!caption && !upload) throw new Error('Enter text or attach a file');
      const content = upload && (!caption || /^@bot$/i.test(caption))
        ? `${caption ? `${caption} ` : ''}[Attached ${upload.name}]` : caption;
      const userId = `user-${createHash('sha256').update(userName).digest('hex').slice(0, 20)}`;
      const eventId = randomUUID(), sendTime = Date.now();
      const addressed = room.type === 'private' || /@bot(?![a-zA-Z0-9_-])/i.test(caption);
      let contentType: NonNullable<IngressEvent['contentType']> = 'text';
      let media: MediaRef | undefined, attachment: IngressAttachment | undefined;
      if (upload) {
        const { name, bytes } = upload;
        const stored = storeMedia(bytes, name, upload.mime, { groupId: room.id, eventId });
        const { id, mime } = stored;
        media = stored.media;
        contentType = mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : 'file';
        attachment = { kind: contentType === 'video' ? 'media' : contentType, key: id, name, mimeType: mime, eventId, mediaUrl: media.url };
      }
      const event: IngressEvent = { botId, channel, groupId: room.id, channelChatType: room.type, addressed,
        userId, userName, content, eventId, timestamp: sendTime, contentType, ...(attachment && { attachments: [attachment] }) };
      append(room, { item: { eventId, sendTime, origin: 'user', contentType, userId, userName, content }, media });
      try {
        const accepted = await fetch(`${frameworkUrl}/events`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
          headers: { Authorization: ingressProof, 'Content-Type': 'application/json' }, body: JSON.stringify(event) });
        if (!accepted.ok) { await accepted.body?.cancel(); throw new Error('Ingress rejected'); }
        json(response, 202, await accepted.json());
      } catch { json(response, 502, { error: 'Message saved in this room, but the agent did not confirm receipt.' }); }
    } catch {
      if (response.headersSent) response.destroy();
      else json(response, 400, { error: 'Invalid request' });
    }
  });

  try {
    await listen(server, webPort, host);
    webUrl = origin(server);
    const baseAdapter = createWebhookAdapter({ channel, bearerToken: callbackToken, outboundTypes: [...CORE_OUTBOUND_TYPES, cardType],
      outboundUrl: `${webUrl}/api/bot/send-message`, historyUrl: `${webUrl}/api/bot/chat-history` });
    const endpoints = createEndpointRegistry([{ ...baseAdapter,
      async downloadAttachment({ groupId, eventId, attachment, signal }) {
        signal?.throwIfAborted();
        // Private demo media never goes through the public HTTP downloader.
        const blob = blobs.get(attachment.key);
        if (!blob || blob.inbound?.groupId !== groupId || blob.inbound.eventId !== eventId ||
            attachment.mediaUrl !== `${webUrl}/api/media/${attachment.key}`) throw new Error('Attachment unavailable in this room');
        return { data: blob.bytes, fileName: blob.name, mimeType: blob.mime };
      },
    }]);
    const framework = await startFramework(config, {
      async authenticate(event, proof) {
        const room = rooms.get(event.groupId);
        if (proof !== ingressProof || event.channel !== channel || !room || event.channelChatType !== room.type) throw new Error('Invalid local gateway');
      },
      async uploadMedia(sandbox, filePath, isImage, signal) {
        const bytes = await readWorkspaceBinary(sandbox, filePath, signal);
        checkMediaSize(bytes);
        if (isImage && !rasterImageMime(bytes)) throw new Error('Expected a PNG, JPEG, GIF, or WebP image');
        return storeMedia(bytes, fileName(basename(filePath))).media;
      },
      endpoints, client: options.client, hooks: createSessionGateHooks(), formatMessagesForLLM: projectIngressMessage,
    });
    const frameworkServer = createFrameworkServer(botId, framework, async () => { throw new Error('Session streaming is not exposed by the demo'); }, endpoints);
    try { await listen(frameworkServer, frameworkPort, host); }
    catch (error) { await framework.stop(); throw error; }
    frameworkUrl = origin(frameworkServer);
    let stopping: Promise<void> | undefined;
    return { webUrl, frameworkUrl, workspacesRootDir: config.localWorkspace!.workspacesRootDir,
      stop() { return stopping ??= (async () => {
        try { await close(frameworkServer); } finally { try { await framework.stop(); } finally { await close(server); } }
      })(); },
    };
  } catch (error) { await close(server); throw error; }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const app = await startLocalWebChat();
    console.log(`Web chat: ${app.webUrl}\nBot server: ${app.frameworkUrl}\nWorkspace files: ${app.workspacesRootDir}\nTrusted local demo only: the agent shell runs on this host.`);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
      void app.stop().catch(() => { process.exitCode = 1; });
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not start the demo');
    process.exitCode = 1;
  }
}
