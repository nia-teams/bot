import { Ajv } from 'ajv';
import type { Tool } from '@nia-teams/agent-core';
import { CORE_OUTBOUND_TYPES, type EndpointAdapter, type EndpointContext, type OutboundMessage, type OutboundTypeDefinition } from '../adapters/types.js';
import type { MediaUploader } from '../adapters/types.js';
import { validateWorkspacePath } from './workspace-tools.js';
export { CORE_OUTBOUND_TYPES };
const ajv = new Ajv({ strict: true, strictRequired: true });
const string = { type: 'string', minLength: 1 };
const number = { type: 'number', minimum: 0 };
const media = { mediaUrl: string, filePath: string };
const core = {
  text: { properties: { content: string, mentions: { type: 'array', items: string }, replyToEventId: string }, required: ['content'] },
  image: { properties: media },
  file: { properties: { ...media, fileName: string, fileSize: number }, required: ['fileName'] },
  audio: { properties: { ...media, duration: number } },
  video: { properties: { ...media, duration: number } },
};
const coreGuidance = {
  text: 'text requires content (optional: mentions, replyToEventId)',
  image: 'image requires mediaUrl or filePath',
  file: 'file requires fileName and either mediaUrl or filePath (optional: fileSize)',
  audio: 'audio requires mediaUrl or filePath (optional: duration)',
  video: 'video requires mediaUrl or filePath (optional: duration)',
};
function schema(def: OutboundTypeDefinition) {
  return { type: 'object', ...(def.description ? { description: def.description } : {}),
    properties: { ...def.properties, contentType: { type: 'string', enum: [def.contentType] } }, required: [...new Set(['contentType', ...(def.required ?? [])])], additionalProperties: false };
}
function flattenChoices(choices: ReturnType<typeof schema>[], enabled: string[]) {
  if (choices.length === 1) return choices[0]!;
  const properties = new Map<string, unknown>();
  for (const choice of choices) {
    for (const [key, value] of Object.entries(choice.properties)) {
      if (key === 'contentType') continue;
      if (!properties.has(key)) properties.set(key, value);
      else if (JSON.stringify(properties.get(key)) !== JSON.stringify(value)) properties.set(key, {});
    }
  }
  properties.set('contentType', { type: 'string', enum: enabled });
  const required = choices[0]!.required.filter(key => choices.every(choice => choice.required.includes(key)));
  return { type: 'object', properties: Object.fromEntries(properties), required, additionalProperties: false };
}
export function defineOutboundType(def: OutboundTypeDefinition): OutboundTypeDefinition {
  if (!def || typeof def !== 'object' || typeof def.contentType !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(def.contentType) || Object.hasOwn(core, def.contentType) ||
    !def.properties || typeof def.properties !== 'object' || Array.isArray(def.properties) || Object.hasOwn(def.properties, 'contentType') || Object.hasOwn(def.properties, '__proto__') ||
    (def.required !== undefined && (!Array.isArray(def.required) || def.required.some(key => typeof key !== 'string' || !Object.hasOwn(def.properties, key))))) throw new Error('Invalid custom outbound type');
  ajv.compile(schema(def));
  return def;
}
export function parseOutboundTypes(types: unknown): NonNullable<EndpointAdapter['outboundTypes']> {
  if (!Array.isArray(types) || types.length === 0) throw new Error('outboundTypes must be a non-empty array');
  const names = new Set<string>();
  return types.map(entry => {
    if (typeof entry === 'string' && !Object.hasOwn(core, entry)) throw new Error('Unknown core outbound type');
    const def = typeof entry === 'string' ? entry : defineOutboundType(entry);
    const name = typeof def === 'string' ? def : def.contentType;
    if (names.has(name)) throw new Error('Duplicate outbound type');
    names.add(name);
    return def as NonNullable<EndpointAdapter['outboundTypes']>[number];
  });
}
type GetContext = (signal: AbortSignal) => EndpointContext;
export function createSendMessageTool(adapter: EndpointAdapter, getContext: GetContext, uploadMedia?: MediaUploader): Tool {
  const types = parseOutboundTypes(adapter.outboundTypes ?? CORE_OUTBOUND_TYPES);
  const choices = types.map(def => schema(typeof def === 'string' ? { ...core[def], contentType: def } : def));
  const enabled = types.map(def => typeof def === 'string' ? def : def.contentType);
  const fieldGuidance = types.map(def => typeof def === 'string' ? coreGuidance[def]
    : `${def.contentType}${def.description ? ` (${def.description})` : ''}${def.required?.length ? ` requires ${def.required.join(', ')}` : ''}`);
  const description = [
    `Send up to four messages to the current chat. Enabled contentType values: ${enabled.join(', ')}.`,
    `Use only fields for the selected contentType: ${fieldGuidance.join('; ')}.`,
    ...(types.some(def => typeof def === 'string' && def !== 'text') ? ['For core media types, provide mediaUrl or a filePath under /workspace/.'] : []),
    'Status values sent, queued, partial, and timeout indicate acceptance or possible in-progress delivery. Do not retry these results: retries can duplicate messages. Only failed means nothing was sent.',
  ].join(' ');
  const messageSchema = (items: object) => ({ type: 'object', additionalProperties: false, required: ['messages'], properties: {
    messages: { type: 'array', minItems: 1, maxItems: 4, items },
  } });
  // Models see a flat projection; dispatch still validates each exact branch.
  const inputSchema = messageSchema(flattenChoices(choices, enabled));
  const validate = ajv.compile(messageSchema(choices.length === 1 ? choices[0]! : { oneOf: choices }));
  return { name: 'send_message', concurrency: 'serial', description, inputSchema,
    async execute(input, toolCtx) {
      const ctx = getContext(toolCtx.signal);
      if (ctx.sessionId !== toolCtx.sessionId) throw new Error('Endpoint tool/session mismatch');
      ctx.signal.throwIfAborted();
      if (!validate(input)) throw new Error(`Invalid messages: ${ajv.errorsText(validate.errors)}`);
      const messages = (input.messages as OutboundMessage[]).map<OutboundMessage>(message => {
        const { contentType, mediaUrl, filePath } = message;
        if (Object.hasOwn(core, contentType) && contentType !== 'text' && !mediaUrl && !filePath) throw new Error(`${contentType} requires mediaUrl or filePath`);
        if (filePath !== undefined) {
          const target = validateWorkspacePath(filePath, false);
          if (!target.startsWith('/workspace/')) throw new Error('Outbound filePath must be inside /workspace');
          return { ...message, filePath: target };
        }
        return { ...message };
      });
      for (const message of messages) if (uploadMedia && typeof message.filePath === 'string' && !message.mediaUrl) {
        const uploaded = await uploadMedia(ctx.sandbox, message.filePath, message.contentType === 'image', ctx.signal);
        message.mediaUrl = uploaded.url;
        if (message.fileSize === undefined && message.contentType === 'file') message.fileSize = uploaded.size;
      }
      const result = await adapter.sendMessage(ctx, messages);
      if (result.status === 'partial' || result.status === 'timeout' || result.results?.some(item => !item.success || item.error)) {
        console.warn('Endpoint send did not confirm all items', { channel: adapter.channel, status: result.status, taskId: result.taskId });
      }
      return { content: JSON.stringify(result), isError: result.status === 'failed' };
    } };
}
const historyInput = { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 }, since: number, until: number } };
const validateHistory = ajv.compile(historyInput);
export function createChatHistoryTool(adapter: EndpointAdapter, getContext: GetContext): Tool | undefined {
  if (typeof adapter.getChatHistory !== 'function') return;
  return { name: 'chat_history', description: 'Read messages from the current chat. Set limit to 1–200 (default 50) and optionally bound the window with since and until (Unix timestamps in milliseconds). hasMore indicates additional messages outside the returned window.', inputSchema: historyInput,
    async execute(input, toolCtx) {
      if (!validateHistory(input)) throw new Error('Invalid chat_history parameters');
      const ctx = getContext(toolCtx.signal);
      if (ctx.sessionId !== toolCtx.sessionId) throw new Error('Endpoint tool/session mismatch');
      const { limit = 50, since, until } = input as { limit?: number; since?: number; until?: number };
      if (since !== undefined && until !== undefined && since > until) throw new Error('since must not exceed until');
      return JSON.stringify(await adapter.getChatHistory!(ctx, { limit, since, until }));
    } };
}
