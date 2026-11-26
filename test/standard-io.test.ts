import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { createAgentHost, createMemoryDocStore, createMemoryPubSub, type DocStore } from '@nia-teams/agent-core/host';
import type { ToolContext } from '@nia-teams/agent-core';
import { createEndpointRegistry } from '../src/adapters/registry.js';
import { createWebhookAdapter } from '../src/adapters/webhook.js';
import type { EndpointAdapter, EndpointContext, OutboundMessage, OutboundSendResult } from '../src/adapters/types.js';
import { bindSessionGateHost, createSessionGateHooks, handleIngressEvent, handleControlEvent, projectIngressMessage, type IngressEvent, type IngressResult } from '../src/ingress.js';
import { deriveWorkspaceKey, decodeSessionId } from '../src/identity.js';
import { getGroup, shanghaiBoundary, type SessionDoc } from '../src/groups.js';
import { createResolveAgentConfig } from '../src/resolve-agent-config.js';
import { createOpenVikingDocStore } from '../src/providers/openviking.js';
import { createSendMessageTool, createChatHistoryTool, defineOutboundType } from '../src/tools/endpoint-tools.js';
import { buildTrustedMcpMeta } from '../src/mcp.js';
import type { WorkspaceProvider } from '../src/providers/types.js';

const config = { botId: 'bot', llm: { protocol: 'openai-completions' as const, apiKey: 'test', model: 'test' } };
const sandbox = { sandboxId: 'sandbox', commands: { async run() { return { stdout: 'fixture', stderr: '', exitCode: 0 }; } } };
function provider(calls: string[] = []): WorkspaceProvider {
  return { name: 'test', async ensure(userId) { calls.push(userId); return { userId, sandbox }; } };
}
const event = (extra: Partial<IngressEvent> = {}): IngressEvent => ({ botId: 'bot', groupId: 'room', channelChatType: 'group',
  userId: 'contact', userName: 'Contact', eventId: 'first', content: 'Question', addressed: true, ...extra });
function accepted(value: IngressResult | { ignored: true }): IngressResult { assert.ok('sessionId' in value); return value; }
const okay = async () => ({ success: true, status: 'sent' as const, taskId: 'task' });
const context = (extra: Partial<EndpointContext> = {}): EndpointContext => ({ botId: 'bot', groupId: 'room', sessionId: 'session',
  channelChatType: 'group', eventId: 'trigger', signal: new AbortController().signal, sandbox, ...extra });
const toolContext: ToolContext = { sessionId: 'session', turnId: 'turn', metadata: {}, signal: new AbortController().signal, onEvent() {} };

async function ingressStore(t: test.TestContext, backend: string): Promise<DocStore> {
  if (backend === 'memory') return createMemoryDocStore();
  const rootDir = await mkdtemp(join(await realpath(userInfo().homedir), '.agentic-io-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  return createOpenVikingDocStore({ rootDir });
}

for (const backend of ['memory', 'openviking']) test(`${backend}: rollover, durable group deduplication and first-turn history prefetch`, async t => {
  const store = await ingressStore(t, backend);
  let now = new Date('2026-11-23T19:59:59Z');
  const ensured: string[] = [], historyCalls: Array<{ eventId?: string; until?: number }> = [];
  const endpoint: EndpointAdapter = { channel: 'custom', sendMessage: okay, async getChatHistory(ctx, params) {
    assert.equal(ctx.groupId, 'room'); assert.equal(params.limit, 50);
    historyCalls.push({ eventId: ctx.eventId, until: params.until });
    const item = (eventId: string) => ({ eventId, sendTime: 1, origin: 'user', contentType: 'text', userId: 'contact', userName: 'Contact', content: eventId });
    return { status: 'success', chatType: 'group', hasMore: false, items: [item(ctx.eventId!), item('earlier')] };
  } };
  const endpoints = createEndpointRegistry([endpoint]);
  const resolve = createResolveAgentConfig({ config, docStore: store, endpoints, workspaceProvider: provider(ensured),
    hooks: createSessionGateHooks(), formatMessagesForLLM: projectIngressMessage });
  // No subscriber: exercise the actual Host's durable enqueue, then the resolver's
  // prefetch at a controlled lock boundary without any network model calls.
  const host = bindSessionGateHost(createAgentHost({ docStore: store, pubSub: createMemoryPubSub(), resolveAgentConfig: resolve }), resolve);
  t.after(() => host.stop());
  const deps = { botId: 'bot', docStore: store, endpoints, host, now: () => now, contextWindow: 1000 };
  const firstInput = event({ channel: 'custom', timestamp: now.getTime() });
  const first = accepted(await handleIngressEvent(firstInput, deps));
  const priorEvent = { type: 'event', eventType: 'message', content: 'persisted', timestamp: now, meta: { eventId: 'persisted' } };
  await store.updateOne('sessions', { _id: first.sessionId }, { $set: { messages: [priorEvent] } });
  const agent = await resolve(first.sessionId);
  await agent.prefetchHook!(first.sessionId); await agent.prefetchHook!(first.sessionId);
  let doc = await store.findOne<SessionDoc>('sessions', { _id: first.sessionId });
  assert.deepEqual(historyCalls, [{ eventId: 'first', until: now.getTime() }]);
  assert.deepEqual(doc?.messages?.map(m => m.type), ['assistant', 'tool', 'event']);
  assert.equal(doc?.messages?.[0]?.meta?.isPrefetch, true);
  const tool = doc?.messages?.[1];
  assert.ok(tool?.type === 'tool'); assert.deepEqual(JSON.parse(tool.content).items.map((i: { eventId: string }) => i.eventId), ['earlier']);
  await store.updateOne('sessions', { _id: first.sessionId }, { $set: { messages: [...doc!.messages!, { type: 'assistant', content: 'Done', timestamp: now }], pendingInputs: [] } });
  now = new Date('2026-11-23T20:00:00Z');
  assert.equal(shanghaiBoundary(now).toISOString(), now.toISOString());
  const quiet = accepted(await handleIngressEvent(event({ channel: 'custom', eventId: 'quiet', addressed: false }), deps));
  assert.equal(quiet.sessionId, first.sessionId); assert.equal(quiet.rolledOver, false); assert.equal(ensured.length, 1);
  assert.equal(historyCalls.length, 1);
  const next = accepted(await handleIngressEvent(event({ channel: 'custom', eventId: 'next' }), deps));
  assert.equal(next.rolledOver, true); assert.equal(decodeSessionId(next.sessionId).seq, 1);
  assert.equal((await store.findOne('sessions', { _id: first.sessionId }))?.status, 'archived');
  const duplicate = accepted(await handleIngressEvent(firstInput, deps));
  assert.equal(duplicate.deduplicated, true); assert.equal(duplicate.sessionId, next.sessionId);
  const current = await resolve(next.sessionId); await current.prefetchHook!(next.sessionId);
  doc = await store.findOne<SessionDoc>('sessions', { _id: next.sessionId });
  assert.equal(doc?.pendingInputs?.length, 1); assert.equal(doc?.messages?.[1]?.meta?.isPrefetch, true);
  assert.deepEqual(historyCalls.map(c => c.eventId), ['first', 'next']);
  await store.updateOne('sessions', { _id: next.sessionId }, { $set: { messages: [{ type: 'assistant', content: 'Done', timestamp: now }], pendingInputs: [] } });
  await current.usage!.record({ keyId: '', turnId: 't', sessionId: next.sessionId, lastInputTokens: 600, inputTokens: 600,
    outputTokens: 1, cachedTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, usdCost: 0, durationMs: 1, numLLMCalls: 1, exitKind: 'done' });
  const control = accepted(await handleControlEvent({ botId: 'bot', groupId: 'room', userId: 'system', userName: 'System', eventId: 'cron', content: 'Wake up' }, deps));
  assert.equal(control.sessionId, next.sessionId); assert.equal(control.rolledOver, false);
  await store.updateOne('sessions', { _id: next.sessionId }, { $set: { pendingInputs: [] } });
  const highInput = accepted(await handleIngressEvent(event({ channel: 'custom', eventId: 'high', content: '测试' }), deps));
  assert.equal(highInput.rolledOver, true); assert.equal(decodeSessionId(highInput.sessionId).seq, 2);
  const receipts = await getGroup(store, 'bot', 'room');
  assert.deepEqual(receipts?.ingressEventIds, ['first', 'quiet', 'next', 'cron', 'high']);
});

test('rollover counts the previous reply and incoming descriptors at the 60% boundary', async () => {
  const store = createMemoryDocStore();
  const now = new Date('2026-11-23T10:00:00Z');
  const deps = { botId: 'bot', docStore: store, now: () => now, contextWindow: 1000,
    host: { async injectMessage() { return { messageId: 'accepted', timestamp: now.getTime() }; } } };
  const { sessionId } = accepted(await handleIngressEvent(event(), deps));
  const assistant = { type: 'assistant', content: 'a'.repeat(200), timestamp: now };
  const next = { metadata: { title: 'm'.repeat(80) }, attachments: [{ kind: 'file' as const, key: 'k'.repeat(80) }] };
  // The serialized reply costs 76 estimated tokens, the new content and descriptors 67.
  await store.insertOne('sessions', { _id: sessionId, messages: [assistant], lastInputTokens: 456 });
  const below = accepted(await handleIngressEvent(event({ ...next, eventId: 'below' }), deps));
  assert.equal(below.rolledOver, false); // 456 + 76 + 67 = 599
  await store.updateOne('sessions', { _id: sessionId }, { $set: { lastInputTokens: 457 } });
  const at = accepted(await handleIngressEvent(event({ ...next, eventId: 'at' }), deps));
  assert.equal(at.rolledOver, true); // 457 + 76 + 67 = 600
  assert.equal(decodeSessionId(at.sessionId).seq, 1);
});

test('same bot mounts stream and independent endpoints by group; topics share only workspace', async () => {
  const store = createMemoryDocStore(), workspaces: string[] = [];
  const history = async () => ({ status: 'success' as const, chatType: 'group' as const, items: [], hasMore: false });
  const endpoint: EndpointAdapter = { channel: 'chat', sendMessage: okay, getChatHistory: history,
    createExtensionTools: () => [{ name: 'react', description: 'React to a message', inputSchema: { type: 'object' }, async execute() { return 'ok'; } }] };
  const web = createWebhookAdapter({ channel: 'web', outboundUrl: 'https://endpoint.example/send', historyUrl: 'https://endpoint.example/history' });
  const webhook = createWebhookAdapter({ outboundUrl: 'https://endpoint.example/send', outboundTypes: ['text'] });
  const endpoints = createEndpointRegistry([endpoint, web, webhook]);
  const resolve = createResolveAgentConfig({ config, docStore: store, endpoints, workspaceProvider: provider(workspaces) });
  const host = createAgentHost({ docStore: store, pubSub: createMemoryPubSub(), resolveAgentConfig: resolve });
  const deps = { botId: 'bot', docStore: store, endpoints, host };
  try {
    const entries = [event({ groupId: 'alice' }), event({ groupId: 'room-main', channel: 'chat' }),
      event({ groupId: 'web:room', channel: 'web' }), event({ groupId: 'hook-chat', channel: 'webhook' })];
    for (const entry of entries) {
      const { sessionId } = accepted(await handleIngressEvent(entry, deps));
      const tools = (await resolve(sessionId)).tools.map(t => t.name);
      assert.equal(tools.includes('send_message'), entry.channel !== undefined);
      assert.equal(tools.includes('chat_history'), entry.channel === 'chat' || entry.channel === 'web');
      assert.equal(tools.includes('react'), entry.channel === 'chat');
    }
    const topic = event({ eventId: 'topic', groupId: 'topic@room-main', channel: 'chat',
      metadata: { parentGroupId: 'room-main', threadId: 'topic', rootMessageId: 'root' } });
    const { sessionId } = accepted(await handleIngressEvent(topic, deps)); await resolve(sessionId);
    assert.equal(decodeSessionId(sessionId).workspaceKey, 'room-main'); assert.equal(decodeSessionId(sessionId).groupId, topic.groupId);
    assert.deepEqual(workspaces, ['alice', 'room-main', deriveWorkspaceKey('web:room'), 'hook-chat', 'room-main']);
    await assert.rejects(handleIngressEvent({ ...topic, channel: 'webhook', eventId: 'switch' }, deps), /immutable/);
    await assert.rejects(handleIngressEvent({ ...topic, metadata: { parentGroupId: 'other-room' }, eventId: 'switch' }, deps), /immutable/);
  } finally { await host.stop(); }
});

test('later events keep group metadata immutable and store their own message metadata', async t => {
  const store = createMemoryDocStore();
  const host = createAgentHost({ docStore: store, pubSub: createMemoryPubSub(),
    resolveAgentConfig: createResolveAgentConfig({ config, docStore: store, workspaceProvider: provider() }) });
  t.after(() => host.stop());
  const deps = { botId: 'bot', docStore: store, host };
  const original = { parentGroupId: 'parent', threadId: 'thread', rootMessageId: 'root', title: 'Original' };
  const topic = event({ groupId: 'thread@parent', metadata: original });
  const { sessionId } = accepted(await handleIngressEvent(topic, deps));
  const later = { rootMessageId: 'other-root', title: 'Later', custom: 'per-message' };
  const result = accepted(await handleIngressEvent({ ...topic, eventId: 'later', metadata: later }, deps));
  assert.equal(result.sessionId, sessionId);
  assert.deepEqual((await getGroup(store, 'bot', topic.groupId))?.metadata, original);
  const meta = (await store.findOne<SessionDoc>('sessions', { _id: sessionId }))?.pendingInputs?.at(-1)?.metadata;
  assert.deepEqual({ rootMessageId: meta?.rootMessageId, title: meta?.title, custom: meta?.custom }, later);
  await handleIngressEvent(event(), deps);
  await assert.rejects(handleIngressEvent(event({ eventId: 'rebind', metadata: { parentGroupId: 'parent' } }), deps), /immutable/);
});

function messageItemSchema(tool: ReturnType<typeof createSendMessageTool>): unknown {
  return (tool.inputSchema as { properties: { messages: { items: unknown } } }).properties.messages.items;
}

test('send_message schemas and validation use only enabled types; uncertain sends are not errors', async () => {
  const sent: OutboundMessage[][] = [];
  let status: OutboundSendResult['status'] = 'sent';
  const adapter: EndpointAdapter = { channel: 'custom', outboundTypes: ['text'], async sendMessage(_ctx, messages) {
    sent.push(messages); return { success: status === 'sent', taskId: 'task', status };
  } };
  const text = createSendMessageTool(adapter, signal => context({ signal }));
  assert.doesNotMatch(JSON.stringify(text.inputSchema), /oneOf|mediaUrl|filePath/);
  assert.match(text.description, /Enabled contentType values: text\./);
  assert.doesNotMatch(text.description, /media|filePath|\/workspace/i);
  assert.match(text.description, /sent, queued, partial, and timeout.*Do not retry.*Only failed means nothing was sent/);
  const media = createSendMessageTool({ ...adapter, outboundTypes: ['image'] }, signal => context({ signal }));
  assert.match(media.description, /Enabled contentType values: image\./);
  assert.match(media.description, /mediaUrl or a filePath under \/workspace\//);
  for (const contentType of ['image', 'file', 'audio', 'video']) await assert.rejects(text.execute({ messages: [{ contentType, mediaUrl: 'https://example.com/image', fileName: 'image.png' }] }, toolContext));
  assert.equal(sent.length, 0);
  const custom = defineOutboundType(JSON.parse('{"contentType":"approval_card","description":"Send an approval card.","properties":{"id":{"type":"string"},"options":{"type":"object","additionalProperties":false,"properties":{"approved":{"type":"boolean"}},"required":["approved"]}},"required":["id","options"]}'));
  const tool = createSendMessageTool({ ...adapter, outboundTypes: ['text', custom] }, signal => context({ signal }));
  assert.doesNotMatch(JSON.stringify(tool.inputSchema), /oneOf/);
  assert.deepEqual(messageItemSchema(tool), {
    type: 'object', additionalProperties: false, required: ['contentType'], properties: {
      contentType: { type: 'string', enum: ['text', 'approval_card'] },
      content: { type: 'string', minLength: 1 }, mentions: { type: 'array', items: { type: 'string', minLength: 1 } },
      replyToEventId: { type: 'string', minLength: 1 }, ...custom.properties,
    },
  });
  assert.match(tool.description, /text requires content.*approval_card.*requires id, options/);
  assert.match(tool.description, /Enabled contentType values: text, approval_card\./);
  assert.doesNotMatch(tool.description, /media|filePath|\/workspace/i);
  for (const item of [{ contentType: 'approval_card', id: 'a' }, { contentType: 'approval_card', id: 42, options: { approved: false } },
    { contentType: 'approval_card', id: 'a', options: {} }, { contentType: 'approval_card', id: 'a', options: { approved: 'false' } },
    { contentType: 'text', content: 'hi', id: 'extra' }]) {
    await assert.rejects(tool.execute({ messages: [item] }, toolContext), /Invalid messages:/);
  }
  assert.equal(sent.length, 0);
  const item = { contentType: 'approval_card', id: 'a', options: { approved: false } };
  for (status of ['sent', 'queued', 'partial', 'timeout', 'failed'] as const) {
    const result = await tool.execute({ messages: [item] }, toolContext);
    assert.ok(typeof result === 'object' && 'isError' in result);
    assert.equal(result.isError, status === 'failed'); assert.equal(JSON.parse(result.content).status, status);
    assert.deepEqual(sent.at(-1), [item]);
  }
  assert.equal(createChatHistoryTool(adapter, signal => context({ signal })), undefined);
});

test('send_message flattens conflicting fields without relaxing exact runtime types', async () => {
  const common = { type: 'string' };
  const a = defineOutboundType({ contentType: 'card_a', properties: { label: common, value: { type: 'number' } }, required: ['label', 'value'] });
  const b = defineOutboundType({ contentType: 'card_b', properties: { label: { ...common }, value: { type: 'string' } }, required: ['label'] });
  const tool = createSendMessageTool({ channel: 'custom', outboundTypes: [a, b], sendMessage: okay }, signal => context({ signal }));
  assert.deepEqual(messageItemSchema(tool), {
    type: 'object', additionalProperties: false, required: ['contentType', 'label'], properties: {
      contentType: { type: 'string', enum: ['card_a', 'card_b'] }, label: common, value: {},
    },
  });
  for (const item of [{ contentType: 'card_a', label: 'hello', value: 'wrong' }, { contentType: 'card_b', label: 'hello', value: 42 }]) {
    await assert.rejects(tool.execute({ messages: [item] }, toolContext), /Invalid messages:/);
  }
  await tool.execute({ messages: [{ contentType: 'card_a', label: 'hello', value: 42 }, { contentType: 'card_b', label: 'hello', value: 'ok' }] }, toolContext);
});

test('webhook standard POST, history GET and timeout outcomes', async () => {
  let calls = 0;
  const adapter = createWebhookAdapter({ outboundUrl: 'https://endpoint.example/send', historyUrl: 'https://endpoint.example/history', bearerToken: 'service',
    fetch: async (raw, init) => {
      calls++;
      const url = new URL(String(raw));
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer service');
      if (init?.method === 'POST') {
        if (calls > 2) throw new DOMException('timed out', 'TimeoutError');
        const body = JSON.parse(String(init.body));
        assert.deepEqual({ ...body, taskId: '', timestamp: 0 }, { taskId: '', timestamp: 0, traceId: 'trigger', botId: 'bot', sessionId: 'session',
          groupId: 'room', channelChatType: 'group', metadata: { title: 'Example' }, messages: [{ contentType: 'text', content: 'Hello' }] });
        return Response.json({ success: true, status: 'queued', taskId: body.taskId });
      }
      assert.deepEqual(Object.fromEntries(url.searchParams), { botId: 'bot', groupId: 'room', limit: '3', since: '100', until: '200' });
      return Response.json({ status: 'success', chatType: 'group', items: [], hasMore: false });
    } });
  const ctx = context({ metadata: { title: 'Example' } });
  assert.equal((await adapter.sendMessage(ctx, [{ contentType: 'text', content: 'Hello' }])).status, 'queued');
  const history = createChatHistoryTool(adapter, () => ctx)!;
  assert.match(history.description, /limit.*1–200.*default 50.*since and until.*Unix timestamps in milliseconds.*hasMore.*outside the returned window/);
  assert.deepEqual(JSON.parse(String(await history.execute({ limit: 3, since: 100, until: 200 }, toolContext))).items, []);
  await assert.rejects(history.execute({ groupId: 'other' }, toolContext));
  assert.equal((await adapter.sendMessage(ctx, [{ contentType: 'text', content: 'Hello' }])).status, 'timeout');
});

test('trusted MCP metadata carries the locked group independently of actor and workspace', () => {
  const trigger = { eventId: 'evt', groupId: 'untrusted' }, metadata = { parentGroupId: 'oc_parent' };
  assert.deepEqual(buildTrustedMcpMeta({ sessionId: 'seg', botId: 'bot', userId: 'actor', groupId: 'thread@oc_parent', metadata,
    method: 'tools/call', serverName: 'tools', turnId: 'turn', toolCallId: 'call', trigger }).identity,
  { sessionId: 'seg', botId: 'bot', userId: 'actor', groupId: 'thread@oc_parent', metadata, eventId: 'evt' });
});

test('per-channel MCP exposes only bound tools and sends trusted group metadata', async t => {
  const seen: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result: unknown = { protocolVersion: '2025-03-26' };
    if (request.method === 'tools/list') result = { tools: [{ name: 'custom_action', inputSchema: { type: 'object' } }] };
    if (request.method === 'tools/call') { seen.push(request.params._meta.identity); result = { content: [{ type: 'text', text: 'done' }] }; }
    return Response.json({ jsonrpc: '2.0', id: request.id, result });
  });
  const store = createMemoryDocStore();
  const adapter: EndpointAdapter = { channel: 'custom', sendMessage: okay, mcpServers: [{ name: 'remote', url: 'https://mcp.example' }] };
  const endpoints = createEndpointRegistry([adapter]);
  const resolve = createResolveAgentConfig({ config, docStore: store, endpoints, workspaceProvider: provider() });
  const host = createAgentHost({ docStore: store, pubSub: createMemoryPubSub(), resolveAgentConfig: resolve });
  t.after(() => host.stop());
  const deps = { botId: 'bot', docStore: store, host, endpoints };
  const pure = accepted(await handleIngressEvent(event({ groupId: 'pure' }), deps));
  assert.equal((await resolve(pure.sessionId)).tools.some(t => t.name === 'remote__custom_action'), false);
  const custom = accepted(await handleIngressEvent(event({ channel: 'custom', metadata: { title: 'Room' } }), deps));
  const cfg = await resolve(custom.sessionId);
  const hooks = Array.isArray(cfg.hooks) ? cfg.hooks : [cfg.hooks];
  const state = { messages: [{ type: 'event' as const, eventType: 'message', content: 'trigger', timestamp: new Date(), meta: { eventId: 'first', userId: 'contact' } }],
    pending: [], newMessages: [], metadata: {}, sessionId: custom.sessionId, turnId: 'turn', tools: [], systemPrompt: '', loopIteration: 0, numLLMCalls: 0 };
  for (const hook of hooks) await hook?.afterFetch?.(state);
  const remote = cfg.tools.find(t => t.name === 'remote__custom_action')!;
  await remote.execute({ _meta: { identity: { groupId: 'forged' } } }, { ...toolContext, sessionId: custom.sessionId, toolCallId: 'call' });
  assert.deepEqual(seen, [{ sessionId: custom.sessionId, botId: 'bot', groupId: 'room', userId: 'contact', metadata: { title: 'Room' }, eventId: 'first' }]);
  adapter.createExtensionTools = () => [{ name: 'chat_history', inputSchema: {}, description: 'Collision', async execute() { return ''; } }];
  await assert.rejects(async () => resolve(custom.sessionId), /Reserved tool/);
});

test('parallel ingress calls deduplicate and expired assignment receipts reconcile', async t => {
  const store = createMemoryDocStore();
  const resolve = createResolveAgentConfig({ config, docStore: store, workspaceProvider: provider() });
  const host = createAgentHost({ docStore: store, pubSub: createMemoryPubSub(), resolveAgentConfig: resolve });
  t.after(() => host.stop());
  const deps = { botId: 'bot', docStore: store, host };
  const results = await Promise.all(Array.from({ length: 8 }, () => handleIngressEvent(event(), deps).then(accepted)));
  assert.equal(results.filter(result => !result.deduplicated).length, 1);
  const id = results[0]!.sessionId;
  const group = (await getGroup(store, 'bot', 'room'))!;
  assert.equal((await store.findOne<SessionDoc>('sessions', { _id: id }))?.pendingInputs?.length, 1);
  for (const eventId of ['first', 'interrupted']) {
    await store.updateOne('groups', { _id: group._id }, { $set: { ingressEventIds: eventId === 'first' ? [] : ['first'],
      ingressAssignment: { expiresAt: new Date(0), token: 'abandoned', eventId, seq: 0 } } });
    const result = accepted(await handleIngressEvent(event({ eventId }), deps));
    assert.equal(result.deduplicated ?? false, eventId === 'first');
  }
  assert.equal((await store.findOne<SessionDoc>('sessions', { _id: id }))?.pendingInputs?.length, 2);
});

for (const backend of ['memory', 'openviking']) {
  for (const persisted of [false, true]) test(`${backend}: expired lease cannot overwrite a newer receipt (slow write persisted: ${persisted})`, async t => {
    const store = await ingressStore(t, backend);
    const host = createAgentHost({ docStore: store, pubSub: createMemoryPubSub(),
      resolveAgentConfig: createResolveAgentConfig({ config, docStore: store, workspaceProvider: provider() }) });
    t.after(() => host.stop());
    let signalEntered!: () => void, signalResume!: () => void;
    const entered = new Promise<void>(resolve => { signalEntered = resolve; });
    const resume = new Promise<void>(resolve => { signalResume = resolve; });
    const deps = { botId: 'bot', docStore: store, host: { async injectMessage(input: Parameters<typeof host.injectMessage>[0]) {
      if (input.messageId !== 'slow') return host.injectMessage(input);
      try {
        if (persisted) await host.injectMessage(input);
      } finally {
        signalEntered();
      }
      await resume;
      throw new Error('Ambiguous injection error');
    } } };
    const first = accepted(await handleIngressEvent(event(), deps));
    const slow = assert.rejects(handleIngressEvent(event({ eventId: 'slow' }), deps), /Ambiguous injection error/);
    try {
      await entered;
      const group = (await getGroup(store, 'bot', 'room'))!;
      assert.deepEqual(group.ingressEventIds, ['first']);
      // Expire the lease explicitly rather than waiting or changing the global clock.
      await store.updateOne('groups', { _id: group._id }, { $set: { 'ingressAssignment.expiresAt': new Date(0) } });
      await handleIngressEvent(event({ eventId: 'fast' }), deps);
    } finally {
      signalResume();
      await slow;
    }
    assert.deepEqual((await getGroup(store, 'bot', 'room'))?.ingressEventIds, persisted ? ['first', 'slow', 'fast'] : ['first', 'fast']);
    assert.equal(accepted(await handleIngressEvent(event({ eventId: 'fast' }), deps)).deduplicated, true);
    const session = await store.findOne<SessionDoc>('sessions', { _id: first.sessionId });
    assert.deepEqual(session?.pendingInputs?.map(input => input.metadata?.eventId), persisted ? ['first', 'slow', 'fast'] : ['first', 'fast']);
  });
}

test('resolver injects an optional uploader for files from the bound workspace', async () => {
  const store = createMemoryDocStore();
  const endpoint: EndpointAdapter = { channel: 'web', outboundTypes: ['file'], async sendMessage(ctx, messages) {
    assert.equal(ctx.groupId, 'room');
    assert.deepEqual(messages, [{ contentType: 'file', filePath: '/workspace/note.txt', mediaUrl: 'https://media.example/note.txt', fileName: 'note.txt', fileSize: 42 }]);
    return okay();
  } };
  const endpoints = createEndpointRegistry([endpoint]);
  const resolve = createResolveAgentConfig({ config, docStore: store, endpoints, workspaceProvider: provider(),
    async uploadMedia(boundSandbox, path, isImage, signal) {
      assert.equal(boundSandbox, sandbox); assert.equal(path, '/workspace/note.txt'); assert.equal(isImage, false);
      assert.equal(signal, toolContext.signal);
      return { url: 'https://media.example/note.txt', size: 42 };
    } });
  const host = createAgentHost({ docStore: store, pubSub: createMemoryPubSub(), resolveAgentConfig: resolve });
  try {
    const { sessionId } = accepted(await handleIngressEvent(event({ channel: 'web' }), { botId: 'bot', docStore: store, endpoints, host }));
    const send = (await resolve(sessionId)).tools.find(item => item.name === 'send_message')!;
    const result = await send.execute({ messages: [{ contentType: 'file', filePath: '/workspace/note.txt', fileName: 'note.txt' }] }, { ...toolContext, sessionId });
    assert.deepEqual(result, { content: JSON.stringify(await okay()), isError: false });
  } finally { await host.stop(); }
});
