import { groupStore } from './group-fixtures.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import type { AgentHooks, AgentMessage, RuntimeState, ToolContext } from '@nia-teams/agent-core';
import { createAgentHost, createMemoryDocStore, createMemoryPubSub, type InjectMessageOptions, type AgentConfig } from '@nia-teams/agent-core/host';
import { bindSessionGateHost, createIngress, createSessionGateHooks, projectIngressMessage, handleIngressEvent, validateAttachments, type IngressEvent } from '../src/ingress.js';
import { decodeSessionId, encodeSessionId } from '../src/identity.js';
import { createResolveAgentConfig } from '../src/resolve-agent-config.js';
import { createEndpointRegistry } from '../src/adapters/registry.js';
import { createWebhookAdapter } from '../src/adapters/webhook.js';
import type { EndpointAdapter } from '../src/adapters/types.js';
import type { Sandbox, WorkspaceProvider } from '../src/providers/types.js';
import { createFrameworkServer, listen } from '../src/http-server.js';
import { FILE_RUNNER, INBOX_RUNNER, MAX_ATTACHMENT_BYTES, inspectWorkspaceFile, rasterImageMime, readWorkspaceBinary, readWorkspaceTranscript, stageWorkspaceTranscript, quoteShell, stageWorkspaceAttachment, workspaceAttachmentExists } from '../src/tools/workspace-tools.js';

const config = { botId: 'bot', llm: { protocol: 'openai-completions' as const, apiKey: 'test', model: 'test' } };
const event = (overrides: Partial<IngressEvent> = {}): IngressEvent => ({ channel: 'web', groupId: 'subject_alice', botId: 'bot', userId: 'ou_Alice', userName: 'Alice',
  eventId: 'om_one', content: 'inspect this', channelChatType: 'private', ...overrides });
const toolContext = (userId: string): ToolContext => ({ sessionId: encodeSessionId('bot', userId), turnId: 'turn', signal: new AbortController().signal, metadata: {}, onEvent() {} });
const state = (messages: AgentMessage[]): RuntimeState => ({ messages, pending: [], newMessages: [], metadata: {}, sessionId: encodeSessionId('bot', 'subject_alice'),
  turnId: 'turn', tools: [], systemPrompt: '', loopIteration: 0, numLLMCalls: 0 });
const hooks = (agent: AgentConfig) => agent.hooks as AgentHooks[];
const project = async (agent: AgentConfig, messages: AgentMessage[]) => {
  for (const format of agent.formatMessagesForLLM as Array<(messages: AgentMessage[]) => Promise<AgentMessage[]>>) messages = await format(messages);
  return messages;
};

/** Run the actual production Python runners; only rebase the mount anchors. */
async function localSandbox() {
  const root = await mkdtemp(join(tmpdir(), 'phase2-'));
  await mkdir(join(root, 'workspace')); await mkdir(join(root, 'agent', 'skills'), { recursive: true });
  await writeFile(join(root, 'agent', 'SOUL.md'), 'soul'); await writeFile(join(root, 'agent', 'AGENTS.md'), 'instructions');
  const commands: string[] = [];
  const sandbox: Sandbox = { sandboxId: 'test', commands: { async run(command) {
    commands.push(command);
    command = command.replace(quoteShell(FILE_RUNNER), quoteShell(FILE_RUNNER.replace("os.open('/'+parts[0],", `os.open(${JSON.stringify(root)}+'/'+parts[0],`)))
      .replace(quoteShell(INBOX_RUNNER), quoteShell(INBOX_RUNNER.replace("os.open('/workspace',", `os.open(${JSON.stringify(join(root, 'workspace'))},`)))
      .replaceAll('/agent/skills', quoteShell(join(root, 'agent', 'skills')));
    try {
      const result = await promisify(execFile)('bash', ['-c', command], { cwd: root, maxBuffer: 8 * 1024 * 1024 });
      return { ...result, exitCode: 0 };
    } catch (error) {
      const result = error as { stdout?: string; stderr?: string };
      return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode: 1 };
    }
  } } };
  const ensured: string[] = [];
  const provider: WorkspaceProvider = { name: 'test', async ensure(userId) { ensured.push(userId); return { userId, sandbox }; } };
  return { root, sandbox, provider, ensured, commands, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('ingress and HTTP share bounded descriptor validation and reserved metadata protection', async () => {
  for (const attachments of [null, {}, Array(17).fill({ kind: 'file', key: 'key' }), [{ kind: 'other', key: 'key' }], [{ kind: 'file', key: '' }],
    [{ kind: 'file', key: 'key\n' }], [{ kind: 'image', key: 'key', name: 12 }], [{ kind: 'file', key: 'key', mimeType: '' }], [{ kind: 'file', key: 'key', url: 'http://evil' }]]) {
    assert.throws(() => validateAttachments(attachments));
  }
  const messages: InjectMessageOptions[] = [];
  const ingress = createIngress({ botId: 'bot', docStore: createMemoryDocStore(), authenticate: async () => {}, host: { async injectMessage(message) { messages.push(message); return { messageId: 'test', timestamp: 0 }; } } });
  for (const key of ['groupId', 'botId', 'attachments', 'workspaceAttachments']) await assert.rejects(ingress(event({ metadata: { [key]: 'spoof' } })), /Reserved/);
  const server = createFrameworkServer('bot', { ingress, host: { async openSnapshotStream() {} } }, async () => {});
  try {
    await listen(server, 0, '127.0.0.1');
    const address = server.address() as { port: number };
    const send = (body: unknown) => fetch(`http://127.0.0.1:${address.port}/events`, { method: 'POST', body: JSON.stringify(body) });
    const attachment = { kind: 'file' as const, key: 'file-key', name: 'file.pdf' };
    assert.equal((await send(event({ channel: undefined, userId: 'subject_alice', groupId: 'ou_Alice', attachments: [attachment] }))).status, 202);
    assert.deepEqual(messages[0]!.metadata?.attachments, [attachment]);
    assert.equal(messages[0]!.metadata?.groupId, 'ou_Alice');
    assert.equal((await send(event({ channel: undefined, groupId: ' bad' }))).status, 400);
    assert.equal((await send({ ...event({ channel: undefined }), attachments: [{ kind: 'file', key: '\u0000' }] })).status, 400);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('binary staging chunks below ARG_MAX, preserves bytes, sanitizes names, and atomically retries', async () => {
  const f = await localSandbox();
  try {
    const data = Uint8Array.from({ length: 300_000 }, (_, i) => i % 256);
    const input = { eventId: '../../same?id', index: 0, attachment: { kind: 'file' as const, key: 'key', name: '../../danger;$(echo pwn).pdf' }, data };
    const path = await stageWorkspaceAttachment(f.sandbox, input);
    assert.match(path, /^\/workspace\/inbox\/[A-Za-z0-9_.-]+\.pdf$/);
    assert.deepEqual(await readFile(join(f.root, 'workspace', 'inbox', basename(path))), Buffer.from(data));
    assert.equal((await stat(join(f.root, 'workspace', 'inbox', basename(path)))).mode & 0o777, 0o600);
    assert.ok(f.commands.length > 5);
    assert.ok(f.commands.every(command => Buffer.byteLength(command) < 80_000));
    assert.equal(await stageWorkspaceAttachment(f.sandbox, { ...input, data: new Uint8Array([0, 255]) }), path);
    assert.deepEqual(await readFile(join(f.root, 'workspace', 'inbox', basename(path))), Buffer.from([0, 255]));
    assert.deepEqual(await readdir(join(f.root, 'workspace', 'inbox')), [basename(path)]);
    await assert.rejects(stageWorkspaceAttachment(f.sandbox, { ...input, data: new Uint8Array(MAX_ATTACHMENT_BYTES + 1) }), /20 MiB/);
    await assert.rejects(stageWorkspaceAttachment(f.sandbox, input, AbortSignal.abort()), /abort/i);
  } finally { await f.cleanup(); }
});

test('binary staging rejects symlink inbox and safely replaces rather than follows target symlinks', async () => {
  const f = await localSandbox();
  const input = { eventId: 'id', index: 0, attachment: { kind: 'image' as const, key: 'key' }, data: new Uint8Array([1, 2]) };
  try {
    const outside = join(f.root, 'outside'); await mkdir(outside);
    await symlink(outside, join(f.root, 'workspace', 'inbox'));
    await assert.rejects(stageWorkspaceAttachment(f.sandbox, input));
    assert.deepEqual(await readdir(outside), []);
    await rm(join(f.root, 'workspace', 'inbox'));
    const path = await stageWorkspaceAttachment(f.sandbox, input);
    await writeFile(join(outside, 'secret'), 'unchanged');
    await rm(join(f.root, 'workspace', 'inbox', basename(path)));
    await symlink(join(outside, 'secret'), join(f.root, 'workspace', 'inbox', basename(path)));
    await stageWorkspaceAttachment(f.sandbox, input);
    assert.equal(await readFile(join(outside, 'secret'), 'utf8'), 'unchanged');
  } finally { await f.cleanup(); }
});

test('webhook downloads standardized attachment bytes with bounded streaming', async () => {
  let response = () => new Response(new Uint8Array([0, 255, 10]), { headers: { 'content-type': 'image/png' } });
  let calls = 0;
  const adapter = createWebhookAdapter({ outboundUrl: 'https://endpoint.example/send', bearerToken: 'not-for-downloads', fetch: async (url, init) => {
    calls++;
    assert.equal(url, 'https://cdn.example.com/resource');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    return response();
  } });
  const input = { groupId: 'room', eventId: 'input', attachment: { kind: 'image' as const, key: 'img_key', name: 'notice.png', mediaUrl: 'https://cdn.example.com/resource' } };
  const result = await adapter.downloadAttachment!(input);
  assert.deepEqual(result.data, Buffer.from([0, 255, 10]));
  assert.equal(result.mimeType, 'image/png'); assert.equal(result.fileName, 'notice.png');
  await assert.rejects(adapter.downloadAttachment!({ ...input, attachment: { ...input.attachment, mediaUrl: 'http://127.0.0.1/resource' } }), /public download/);
  assert.equal(calls, 1);
  response = () => new Response(null, { headers: { 'content-length': String(MAX_ATTACHMENT_BYTES + 1) } });
  await assert.rejects(adapter.downloadAttachment!(input), /HTTP response failure/);
  let cancelled = false;
  response = () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(MAX_ATTACHMENT_BYTES)); controller.enqueue(new Uint8Array([1]));
  }, cancel() { cancelled = true; } }));
  await assert.rejects(adapter.downloadAttachment!(input), /exceeds limit/); assert.equal(cancelled, true);
  response = () => new Response('no', { status: 403 });
  await assert.rejects(adapter.downloadAttachment!(input), /HTTP/);
});

test('resolver stages only active attachments before model use, caches within turn, and reconstructs history paths', async () => {
  const f = await localSandbox(); let downloads = 0;
  const endpoint: EndpointAdapter = { channel: 'web', async sendMessage() { throw new Error('unused'); }, async downloadAttachment(req) {
    downloads++; assert.equal(req.groupId, 'subject_alice');
    return { data: new Uint8Array([10, 20]) };
  } };
  try {
    const resolve = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['subject_alice'], endpoint.channel), workspaceProvider: f.provider, endpoints: createEndpointRegistry([endpoint]) });
    const agent = await resolve(encodeSessionId('bot', 'subject_alice'));
    const input: AgentMessage = { type: 'event', eventType: 'message', timestamp: new Date(), content: 'file', meta: { botId: 'bot', eventId: 'om_one', groupId: 'ou_Alice', attachments: [{ kind: 'file', key: 'key', name: 'file.pdf' }] } };
    const current = state([input]);
    for (const hook of hooks(agent)) await hook.beforeTurn?.(current);
    for (const hook of hooks(agent)) await hook.afterFetch?.(current);
    assert.equal(downloads, 1);
    const projected = (await project(agent, [input]))[0]!;
    assert.match(projected.content!, /\/workspace\/inbox\/.*file.pdf/);
    assert.equal(input.type, 'event');
    const path = (input.meta!.workspaceAttachments as string[])[0]!;
    assert.deepEqual(await readFile(join(f.root, 'workspace', 'inbox', basename(path))), Buffer.from([10, 20]));
    const historical = structuredClone(input); delete historical.meta!.workspaceAttachments;
    const nextAgent = await resolve(encodeSessionId('bot', 'subject_alice'));
    const settled = state([historical, { type: 'assistant', content: 'done', timestamp: new Date() }]);
    for (const hook of hooks(nextAgent)) await hook.beforeTurn?.(settled);
    assert.equal(downloads, 1);
    assert.match((await project(nextAgent, [historical]))[0]!.content!, /\/workspace\/inbox\/.*file.pdf/);
    endpoint.downloadAttachment = async () => { throw new Error('download failed'); };
    const failed = await resolve(encodeSessionId('bot', 'subject_alice'));
    await assert.rejects(async () => { for (const hook of hooks(failed)) await hook.afterFetch?.(state([{ ...historical, meta: { ...historical.meta, eventId: 'om_missing' } }])); }, /download failed/);
  } finally { await f.cleanup(); }
});

test('real Host: attachment is on disk before LLM and the follow-up keeps group history/workspace', { timeout: 15000 }, async () => {
  const f = await localSandbox(); const docStore = createMemoryDocStore();
  const endpoint: EndpointAdapter = { channel: 'web', async sendMessage() { throw new Error('unused'); }, async downloadAttachment() { return { data: new Uint8Array([8, 9]) }; } };
  const resolve = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['subject_alice'], endpoint.channel), workspaceProvider: f.provider, endpoints: createEndpointRegistry([endpoint]) });
  let modelCalls = 0; let released!: () => void;
  const host = createAgentHost({ docStore, pubSub: createMemoryPubSub(), contextPruning: false, async resolveAgentConfig(sessionId) {
    const agent = await resolve(sessionId);
    return { ...agent, client: { getProviderName: () => 'test', getModelName: () => 'test', async chat() {
      modelCalls++;
      assert.equal((await readdir(join(f.root, 'workspace', 'inbox'))).length, 1);
      return { content: `answer ${modelCalls}`, stopReason: 'end_turn' };
    } } };
  }, onTurnReleased() { released(); } });
  try {
    await host.start();
    let release = new Promise<void>(r => { released = r; });
    await handleIngressEvent(event({ attachments: [{ kind: 'file', key: 'file-key', name: 'report.pdf' }] }), { botId: 'bot', host, docStore, endpoints: createEndpointRegistry([endpoint]) });
    await release;
    release = new Promise<void>(r => { released = r; });
    await handleIngressEvent(event({ userId: 'subject_alice', eventId: 'call-one', content: 'continue about my report' }), { botId: 'bot', host, docStore, endpoints: createEndpointRegistry([endpoint]) });
    await release;
    assert.equal(modelCalls, 2);
    assert.deepEqual(f.ensured, ['subject_alice', 'subject_alice']);
    const doc = await docStore.findOne<{ messages: AgentMessage[] }>('sessions', { _id: encodeSessionId('bot', 'subject_alice') });
    assert.equal(doc!.messages.filter(message => message.type === 'event').length, 2);
    assert.equal(doc!.messages.filter(message => message.type === 'assistant').length, 2);
  } finally { await host.stop(); await f.cleanup(); }
});

test('interrupted turn recovery reuses published attachments without external downloads', async () => {
  const f = await localSandbox(); let downloads = 0;
  const endpoint: EndpointAdapter = { channel: 'web', async sendMessage() { throw new Error('unused'); }, async downloadAttachment() {
    downloads++; return { data: new Uint8Array([42, 255]) };
  } };
  try {
    const resolve = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['subject_alice'], endpoint.channel), workspaceProvider: f.provider, endpoints: createEndpointRegistry([endpoint]) });
    const input: AgentMessage = { type: 'event', eventType: 'message', content: 'attachment', timestamp: new Date(),
      meta: { botId: 'bot', eventId: 'om_interrupted', eventSource: 'web', groupId: 'ou_Alice', attachments: [{ kind: 'file', key: 'key', name: 'recovery.pdf' }] } };
    const persisted = structuredClone(input);
    const initial = await resolve(encodeSessionId('bot', 'subject_alice'));
    for (const hook of hooks(initial)) await hook.afterFetch?.(state([input]));
    assert.equal(downloads, 1);
    const target = (input.meta!.workspaceAttachments as string[])[0]!;
    assert.equal(await workspaceAttachmentExists(f.sandbox, target), true);
    endpoint.downloadAttachment = async () => { downloads++; throw new Error('external resource now unavailable'); };
    // No terminal assistant and no model-only metadata survive the simulated crash.
    const recovered = await resolve(encodeSessionId('bot', 'subject_alice'));
    for (const hook of hooks(recovered)) await hook.beforeTurn?.(state([persisted]));
    for (const hook of hooks(recovered)) await hook.afterFetch?.(state([persisted]));
    assert.equal(downloads, 1);
    assert.deepEqual(persisted.meta!.workspaceAttachments, [target]);
    assert.deepEqual(await readFile(join(f.root, 'workspace', 'inbox', basename(target))), Buffer.from([42, 255]));
  } finally { await f.cleanup(); }
});

test('attachment existence probe rejects symlinks, directories, hardlinks and paths outside inbox', async () => {
  const f = await localSandbox();
  try {
    assert.equal(await workspaceAttachmentExists(f.sandbox, '/workspace/inbox/missing'), false);
    const inbox = join(f.root, 'workspace', 'inbox');
    await writeFile(join(inbox, 'regular'), 'safe');
    assert.equal(await workspaceAttachmentExists(f.sandbox, '/workspace/inbox/regular'), true);
    await symlink(join(inbox, 'regular'), join(inbox, 'symlink'));
    await mkdir(join(inbox, 'directory'));
    await link(join(inbox, 'regular'), join(inbox, 'hardlink'));
    for (const name of ['symlink', 'directory', 'hardlink', 'regular']) {
      await assert.rejects(workspaceAttachmentExists(f.sandbox, `/workspace/inbox/${name}`));
    }
    await assert.rejects(workspaceAttachmentExists(f.sandbox, '/workspace/USER.md'), /inbox/);
    await rm(inbox, { recursive: true });
    await symlink(join(f.root, 'agent'), inbox);
    await assert.rejects(workspaceAttachmentExists(f.sandbox, '/workspace/inbox/SOUL.md'));
  } finally { await f.cleanup(); }
});

const visionPng = Buffer.from([137,80,78,71,13,10,26,10,11,22,33,44]);
const imageAttachments = (messages: AgentMessage[]) => messages.flatMap(m => m.type === 'event' ? m.attachments ?? [] : []);
test('real Host: inbound vision survives follow-up text, workspace read returns model-only internal images', { timeout: 20000 }, async () => {
  const f = await localSandbox(), docStore = createMemoryDocStore();
  await writeFile(join(f.root, 'workspace', 'chart.png'), visionPng);
  await writeFile(join(f.root, 'agent', 'reference.bin'), visionPng);
  const endpoint: EndpointAdapter = { channel: 'web', async sendMessage() { throw new Error('unused'); }, async downloadAttachment() { return { data: visionPng }; } };
  const resolve = createResolveAgentConfig({ config, docStore, workspaceProvider: f.provider, endpoints: createEndpointRegistry([endpoint]) });
  let calls = 0; let released!: () => void;
  const host = createAgentHost({ docStore, pubSub: createMemoryPubSub(), contextPruning: false, async resolveAgentConfig(sessionId) {
    const agent = await resolve(sessionId);
    return { ...agent, client: { getProviderName: () => 'test', getModelName: () => 'vision', async chat({ messages }) {
      calls++;
      const images = imageAttachments(messages);
      assert.ok(images.length >= 1); assert.deepEqual(images[0], { type: 'image', mediaType: 'image/png', data: visionPng.toString('base64') });
      if (calls === 2) return { content: null, stopReason: 'tool_use', toolCalls: [
        { id: 'read-chart', name: 'read', arguments: JSON.stringify({ path: '/workspace/chart.png' }) },
        { id: 'read-agent', name: 'read', arguments: JSON.stringify({ path: '/agent/reference.bin' }) },
      ] };
      if (calls === 3) {
        const internal = messages.find(m => m.type === 'event' && m.eventType === 'tool.result');
        assert.ok(internal && internal.type === 'event'); assert.equal(internal.attachments?.length, 2);
        assert.ok(!internal.content.includes('Endpoint metadata'));
      }
      return { content: 'inspected', stopReason: 'end_turn' };
    } } };
  }, onTurnReleased() { released(); } });
  try {
    await host.start();
    let release = new Promise<void>(r => { released = r; });
    await handleIngressEvent(event({ attachments: [{ kind: 'image', key: 'image-key' }] }), { botId: 'bot', host, docStore, endpoints: createEndpointRegistry([endpoint]) }); await release;
    release = new Promise<void>(r => { released = r; });
    await handleIngressEvent(event({ eventId: 'follow-up', content: '你看这画的咋样' }), { botId: 'bot', host, docStore, endpoints: createEndpointRegistry([endpoint]) }); await release;
    assert.equal(calls, 3);
    const stored = await docStore.findOne<{ messages: AgentMessage[] }>('sessions', { _id: encodeSessionId('bot', 'subject_alice') });
    assert.ok(!JSON.stringify(stored).includes(visionPng.toString('base64')));
    assert.ok(stored!.messages.some(m => m.type === 'event' && m.eventType === 'tool.result' && Array.isArray(m.meta?.workspaceImages)));
  } finally { await host.stop(); await f.cleanup(); }
});

test('vision projection budgets are newest-first, raw-byte bounded, and tolerate missing/oversized/non-image history', async () => {
  const f = await localSandbox();
  try {
    const agent = await createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['subject_alice']), workspaceProvider: f.provider })(encodeSessionId('bot', 'subject_alice'));
    const messages: AgentMessage[] = [];
    for (let i = 0; i < 6; i++) {
      const target = `/workspace/image-${i}`;
      await writeFile(join(f.root, 'workspace', `image-${i}`), visionPng);
      messages.push({ type: 'event', eventType: 'tool.result', content: String(i), timestamp: new Date(), meta: { workspaceImages: [target] } });
    }
    const projected = await project(agent, messages);
    assert.deepEqual(projected.map(m => m.type === 'event' ? m.attachments?.length ?? 0 : 0), [0,0,1,1,1,1]);
    const large = Buffer.alloc(4 * 1024 * 1024); visionPng.copy(large);
    for (let i = 3; i < 6; i++) await writeFile(join(f.root, 'workspace', `image-${i}`), large);
    const limited = await project(agent, messages);
    assert.equal(imageAttachments(limited).length, 4);
    assert.ok(imageAttachments(limited).reduce((n, a) => n + Buffer.from(a.data, 'base64').length, 0) <= 10 * 1024 * 1024);
    // Newest 4 MiB + next 4 MiB; third 4 MiB skipped, older small images can fill the count budget.
    assert.equal((limited[3] as { attachments?: unknown[] }).attachments, undefined);
    const attachment = { kind: 'image' as const, key: 'big' };
    const big = Buffer.alloc(6 * 1024 * 1024); visionPng.copy(big);
    const input: AgentMessage = { type: 'event', eventType: 'message', content: '[image]', timestamp: new Date(), meta: { botId: 'bot', eventId: 'big', eventSource: 'web', attachments: [attachment] } };
    const path = await stageWorkspaceAttachment(f.sandbox, { eventId: JSON.stringify(['bot','subject_alice','big']), index: 0, attachment, data: big });
    let result = await project(agent, [input]); assert.equal(imageAttachments(result).length, 0); assert.ok(result[0]!.content?.includes(path));
    await rm(join(f.root, 'workspace', 'inbox', basename(path)));
    result = await project(agent, [input]); assert.equal(imageAttachments(result).length, 0); assert.ok(result[0]!.content?.includes(path));
    await writeFile(join(f.root, 'workspace', 'image-5'), 'not an image');
    assert.equal(imageAttachments(await project(agent, [messages[5]!])).length, 0);
    assert.equal(JSON.stringify(messages).includes(visionPng.toString('base64')), false);
  } finally { await f.cleanup(); }
});

test('image read validates magic, mount confinement, symlinks, binary errors and 5 MiB limit', async () => {
  const f = await localSandbox();
  try {
    const agent = await createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['subject_alice']), workspaceProvider: f.provider })(encodeSessionId('bot', 'subject_alice'));
    const read = agent.tools.find(t => t.name === 'read')!;
    await writeFile(join(f.root, 'workspace', 'misleading.txt'), visionPng);
    assert.match(String(await read.execute({ path: '/workspace/misleading.txt' }, toolContext('subject_alice'))), /Read image.*image\/png/);
    await symlink(join(f.root, 'workspace', 'misleading.txt'), join(f.root, 'workspace', 'link.png'));
    await assert.rejects(read.execute({ path: '/workspace/link.png' }, toolContext('subject_alice')));
    await assert.rejects(read.execute({ path: '/etc/passwd' }, toolContext('subject_alice')));
    await writeFile(join(f.root, 'workspace', 'binary.png'), Buffer.from([255,0,128]));
    await assert.rejects(read.execute({ path: '/workspace/binary.png' }, toolContext('subject_alice')), /Unsupported binary file/);
    const large = Buffer.alloc(5 * 1024 * 1024 + 1); visionPng.copy(large);
    await writeFile(join(f.root, 'workspace', 'big.png'), large);
    await assert.rejects(read.execute({ path: '/workspace/big.png' }, toolContext('subject_alice')), /Image exceeds 5 MiB/);
    const current = state([]);
    for (const hook of hooks(agent)) await hook.afterExecTools?.(current);
    assert.equal(current.pending.length, 1); assert.deepEqual(current.pending[0]!.type === 'event' && current.pending[0]!.meta?.workspaceImages, ['/workspace/misleading.txt']);
  } finally { await f.cleanup(); }
});

test('workspace raster inspection shares exact magic signatures and accepts the full 5 MiB boundary', async () => {
  const f = await localSandbox();
  try {
    for (const [data, mime] of [[visionPng, 'image/png'], [Buffer.from([255,216,255]), 'image/jpeg'], [Buffer.from('GIF87a'), 'image/gif'], [Buffer.from('GIF89a'), 'image/gif'], [Buffer.from('RIFF0000WEBP'), 'image/webp']] as const) {
      await writeFile(join(f.root, 'workspace', 'unknown.extension'), data);
      assert.equal(rasterImageMime(data), mime);
      const image = await inspectWorkspaceFile(f.sandbox, '/workspace/unknown.extension', true);
      assert.ok(image && 'data' in image); assert.equal(image.mediaType, mime); assert.equal(image.data, data.toString('base64'));
    }
    for (const data of [Buffer.from('GIF89'), Buffer.from('RIFF0000WEB'), Buffer.from([199,201,198,184,185,225]), Buffer.from('<svg/>')]) assert.equal(rasterImageMime(data), undefined);
    const boundary = Buffer.alloc(5 * 1024 * 1024); visionPng.copy(boundary);
    await writeFile(join(f.root, 'workspace', 'unknown.extension'), boundary);
    const image = await inspectWorkspaceFile(f.sandbox, '/workspace/unknown.extension', true);
    assert.ok(image && 'data' in image); assert.equal(image.size, boundary.length);
  } finally { await f.cleanup(); }
});

test('vision never hydrates silent or assistant-role user attachment events', async () => {
  const f = await localSandbox();
  try {
    const agent = await createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['subject_alice']), workspaceProvider: f.provider, hooks: createSessionGateHooks(), formatMessagesForLLM: projectIngressMessage })(encodeSessionId('bot', 'subject_alice'));
    const descriptor = { kind: 'image' as const, key: 'image' };
    await stageWorkspaceAttachment(f.sandbox, { eventId: JSON.stringify(['bot', 'web', 'hidden']), index: 0, attachment: descriptor, data: visionPng });
    for (const framework of [{ silent: true }, { role: 'assistant' }]) {
      const input: AgentMessage = { type: 'event', eventType: 'message', content: 'hidden', timestamp: new Date(), meta: { botId: 'bot', eventSource: 'web', eventId: 'hidden', attachments: [descriptor], framework } };
      assert.equal(imageAttachments(await project(agent, [input])).length, 0);
    }
  } finally { await f.cleanup(); }
});

test('missing staged/read images do not bypass custom formatters or erase hydrated images on gate fallback', async () => {
  const f = await localSandbox();
  try {
    await writeFile(join(f.root, 'workspace', 'available.png'), visionPng);
    const descriptor = { kind: 'image' as const, key: 'available' };
    await stageWorkspaceAttachment(f.sandbox, { eventId: JSON.stringify(['bot', 'subject_alice', 'projection']), index: 0, attachment: descriptor, data: visionPng });
    const messages: AgentMessage[] = [
      { type: 'event', eventType: 'message', content: '[image]', timestamp: new Date(), meta: { botId: 'bot', eventSource: 'web', eventId: 'projection', attachments: [descriptor, { kind: 'image', key: 'deleted' }] } },
      { type: 'event', eventType: 'tool.result', content: 'read', timestamp: new Date(), meta: { workspaceImages: ['/workspace/available.png', '/workspace/deleted.png'] } },
    ];
    for (const throwing of [false, true]) {
      let calls = 0;
      const custom = async (projected: AgentMessage[]) => {
        calls++;
        assert.equal(imageAttachments(projected).length, 2);
        assert.equal(projected[0]!.type === 'event' && projected[0]!.attachments?.length, 1);
        assert.equal(projected[1]!.type === 'event' && projected[1]!.attachments?.length, 1);
        if (throwing) {
          // Extension mutations affect only its clone, never the hydrated fallback.
          for (const message of projected) if (message.type === 'event') delete message.attachments;
          throw new Error('custom projection failed');
        }
        return projected;
      };
      const agent = await createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['subject_alice']), workspaceProvider: f.provider, hooks: createSessionGateHooks(),
        formatMessagesForLLM: [projectIngressMessage, custom] })(encodeSessionId('bot', 'subject_alice'));
      const result = await project(agent, messages);
      assert.equal(calls, 1); assert.equal(imageAttachments(result).length, 2);
      assert.ok(!JSON.stringify(messages).includes(visionPng.toString('base64')));
    }
  } finally { await f.cleanup(); }
});

test('projectIngressMessage preserves user/internal attachments but strips silent and assistant-role attachments', () => {
  const message: AgentMessage = { type: 'event', eventType: 'message', content: 'image', timestamp: new Date(), attachments: [{ type: 'image', mediaType: 'image/png', data: visionPng.toString('base64') }] };
  assert.deepEqual(imageAttachments([projectIngressMessage(message)]), message.attachments);
  assert.deepEqual(imageAttachments([projectIngressMessage({ ...message, eventType: 'tool.result' })]), message.attachments);
  for (const framework of [{ silent: true }, { role: 'assistant' }]) {
    assert.equal(imageAttachments([projectIngressMessage({ ...message, meta: { framework } })]).length, 0);
  }
});

test('image read tracking isolates turn IDs, drains once, and clears aborted turns in afterTurn', async () => {
  const f = await localSandbox();
  try {
    const agent = await createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['subject_alice']), workspaceProvider: f.provider })(encodeSessionId('bot', 'subject_alice'));
    const read = agent.tools.find(t => t.name === 'read')!;
    for (const name of ['a.png', 'b.png']) await writeFile(join(f.root, 'workspace', name), visionPng);
    const controller = new AbortController();
    const a = { ...toolContext('subject_alice'), turnId: 'turn-a', signal: controller.signal };
    const b = { ...toolContext('subject_alice'), turnId: 'turn-b' };
    await read.execute({ path: '/workspace/a.png' }, a);
    await read.execute({ path: '/workspace/b.png' }, b);
    const bState = { ...state([]), turnId: b.turnId };
    for (const hook of hooks(agent)) await hook.afterExecTools?.(bState);
    assert.equal(bState.pending.length, 1);
    assert.deepEqual(bState.pending[0]!.type === 'event' && bState.pending[0]!.meta?.workspaceImages, ['/workspace/b.png']);
    bState.pending = [];
    for (const hook of hooks(agent)) await hook.afterExecTools?.(bState);
    assert.equal(bState.pending.length, 0);
    // A was never drained: abort and end it, then verify its paths cannot reappear.
    controller.abort();
    const aState = { ...state([]), turnId: a.turnId };
    for (const hook of hooks(agent)) await hook.afterTurn?.(aState);
    for (const hook of hooks(agent)) await hook.afterExecTools?.(aState);
    assert.equal(aState.pending.length, 0);
    await assert.rejects(read.execute({ path: '/workspace/a.png' }, a));
    // A later turn starts empty, and can queue a new read normally.
    const next = { ...state([]), turnId: 'turn-next' };
    for (const hook of hooks(agent)) await hook.afterExecTools?.(next);
    assert.equal(next.pending.length, 0);
    await read.execute({ path: '/workspace/a.png' }, { ...a, signal: new AbortController().signal, turnId: next.turnId });
    for (const hook of hooks(agent)) await hook.afterExecTools?.(next);
    assert.deepEqual(next.pending[0]!.type === 'event' && next.pending[0]!.meta?.workspaceImages, ['/workspace/a.png']);
  } finally { await f.cleanup(); }
});

test('internal workspaceImages validates array size and isolates invalid paths before sandbox reads', async () => {
  const f = await localSandbox();
  try {
    await writeFile(join(f.root, 'workspace', 'available.png'), visionPng);
    const agent = await createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['subject_alice']), workspaceProvider: f.provider })(encodeSessionId('bot', 'subject_alice'));
    const input = (workspaceImages: unknown): AgentMessage => ({ type: 'event', eventType: 'tool.result', content: 'read', timestamp: new Date(), meta: { workspaceImages } });
    for (const paths of [null, {}, '/workspace/available.png', Array(17).fill('/workspace/available.png')]) {
      const before = f.commands.length;
      assert.equal(imageAttachments(await project(agent, [input(paths)])).length, 0);
      assert.equal(f.commands.length, before);
    }
    const before = f.commands.length;
    const result = await project(agent, [input(['/workspace/available.png', null, 42, '/workspace', '/agent', '/etc/passwd', '/workspace/../agent/SOUL.md', 'relative'])]);
    assert.equal(imageAttachments(result).length, 1); assert.equal(f.commands.length - before, 1);
  } finally { await f.cleanup(); }
});

test('Normalized HTTP ACK is independent of serial ASR; silent group history is retained and settled audio reuses its transcript', { timeout: 20_000 }, async () => {
  const group = await localSandbox(), dm = await localSandbox();
  const audio = Buffer.from('#!AMR\nvoice');
  const order: string[] = [];
  let unblockAsr!: () => void, enteredAsr!: () => void;
  const asrBlocked = new Promise<void>(resolve => { unblockAsr = resolve; });
  const asrStarted = new Promise<void>(resolve => { enteredAsr = resolve; });
  const adapter: EndpointAdapter = { channel: 'web', async sendMessage() { throw new Error('unused'); },
    async downloadAttachment({ groupId, eventId, attachment }) {
      assert.equal(groupId, 'room-chat'); assert.equal(eventId, 'voice'); assert.equal(attachment.key, 'voice');
      order.push('download'); return { data: audio, mimeType: 'audio/amr' };
    } };
  const endpoints = createEndpointRegistry([adapter]);
  const docStore = createMemoryDocStore();
  const ensured: string[] = [];
  const workspaceProvider: WorkspaceProvider = { name: 'isolated-test', async ensure(userId) {
    ensured.push(userId); return { userId, sandbox: userId === 'room-chat' ? group.sandbox : dm.sandbox };
  } };
  const resolve = createResolveAgentConfig({ config, docStore, workspaceProvider, endpoints, hooks: createSessionGateHooks(), formatMessagesForLLM: projectIngressMessage,
    async transcribeAudio(bytes, mime, signal) {
      assert.deepEqual(bytes, audio); assert.equal(mime, 'audio/amr'); assert.ok(signal);
      order.push('asr'); enteredAsr(); await asrBlocked;
      return 'recognized speech';
    } });
  let released!: (sessionId: string) => void;
  const host = bindSessionGateHost(createAgentHost({ docStore, pubSub: createMemoryPubSub(), contextPruning: false,
    async resolveAgentConfig(sessionId) {
      const agent = await resolve(sessionId);
      return { ...agent, client: { getProviderName: () => 'test', getModelName: () => 'test', async chat(messages) {
        const isGroup = decodeSessionId(sessionId).userId === 'room-chat';
        order.push(isGroup ? 'group-model' : 'dm-model');
        const context = JSON.stringify(messages);
        if (isGroup) {
          assert.match(context, /unmentioned group context/);
          assert.match(context, /Audio transcript .*recognized speech/);
          assert.doesNotMatch(context, /signature=hidden/);
          const inbox = join(group.root, 'workspace', 'inbox');
          const entries = await readdir(inbox);
          assert.equal(entries.length, 2);
          assert.deepEqual(await readFile(join(inbox, entries.find(e => e.endsWith('.amr'))!)), audio);
          assert.equal(await readFile(join(inbox, entries.find(e => e.startsWith('.transcript-') && e.endsWith('.txt'))!), 'utf8'), 'recognized speech');
        } else assert.doesNotMatch(context, /unmentioned group context|recognized speech/);
        return { content: 'done', stopReason: 'end_turn' };
      } } };
    }, onTurnReleased({ sessionId }) { released(sessionId); },
  }), resolve);
  const server = createFrameworkServer(config.botId, { host,
    ingress: event => handleIngressEvent(event, { botId: config.botId, host, docStore, endpoints }) }, async () => {}, endpoints);
  try {
    await host.start(); await listen(server, 0, '127.0.0.1');
    const { port } = server.address() as { port: number };
    const post = async (fields: Partial<IngressEvent>) => {
      const res = await fetch(`http://127.0.0.1:${port}/events`, { method: 'POST', body: JSON.stringify(event({
        channel: 'web', groupId: 'room-chat', channelChatType: 'group', addressed: true, ...fields,
      })) });
      assert.equal(res.status, 202); assert.ok((await res.json()).sessionId);
    };
    await post({ eventId: 'silent', content: 'unmentioned group context', addressed: false });
    const groupSession = encodeSessionId('bot', 'room-chat');
    assert.deepEqual(order, []);
    assert.deepEqual(ensured, []);
    let done = new Promise<string>(resolve => { released = resolve; });
    await post({ eventId: 'voice', content: '[audio]', attachments: [{ kind: 'audio', key: 'voice', mimeType: 'audio/amr' }] });
    await asrStarted;
    assert.deepEqual(order, ['download', 'asr']);
    unblockAsr(); assert.equal(await done, groupSession);
    done = new Promise<string>(resolve => { released = resolve; });
    await post({ eventId: 'next', content: 'again' });
    assert.equal(await done, groupSession);
    done = new Promise<string>(resolve => { released = resolve; });
    await post({ eventId: 'private', groupId: 'dm-chat', channelChatType: 'private', content: 'private DM' });
    assert.notEqual(await done, groupSession);
    assert.deepEqual(order, ['download', 'asr', 'group-model', 'group-model', 'dm-model']);
    assert.equal(ensured[0], 'room-chat'); assert.equal(ensured.at(-1), 'dm-chat');
    const doc = await docStore.findOne<{ messages: AgentMessage[] }>('sessions', { _id: groupSession });
    assert.ok(doc!.messages.some(msg => msg.type === 'event' && msg.meta?.channelChatType === 'group' && msg.meta?.eventId === 'silent'));
    assert.equal(doc!.messages.filter(msg => msg.type === 'assistant' && msg.content === 'done').length, 2);
    assert.ok(group.commands.some(command => command.includes('"op":"transcript"')));
    assert.doesNotMatch(JSON.stringify(doc), /signature=hidden|recognized speech/);
  } finally {
    unblockAsr(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await host.stop(); await group.cleanup(); await dm.cleanup();
  }
});

test('workspace transcript and binary readers are bounded, reject symlinks, and read real sandbox bytes', async () => {
  const f = await localSandbox();
  try {
    const target = await stageWorkspaceAttachment(f.sandbox, { eventId: 'audio', index: 0, attachment: { kind: 'audio', key: 'audio', name: 'voice', mimeType: 'audio/ogg' }, data: Buffer.from('OggS') });
    assert.match(target, /voice\.ogg$/);
    assert.equal(await readWorkspaceTranscript(f.sandbox, target), undefined);
    await stageWorkspaceTranscript(f.sandbox, target, '你好');
    assert.equal(await readWorkspaceTranscript(f.sandbox, target), '你好');
    await assert.rejects(stageWorkspaceTranscript(f.sandbox, target, '界'.repeat(22_000)), /64 KiB/);
    await assert.rejects(readWorkspaceTranscript(f.sandbox, '/agent/something'), /path/i);
    assert.deepEqual(await readWorkspaceBinary(f.sandbox, target), Buffer.from('OggS'));
    await link(join(f.root, 'workspace', 'inbox', basename(target)), join(f.root, 'workspace', 'hardlink'));
    await assert.rejects(readWorkspaceBinary(f.sandbox, '/workspace/hardlink'), /hardlinks/);
    await assert.rejects(readWorkspaceBinary(f.sandbox, target), /hardlinks/);
    await rm(join(f.root, 'workspace', 'hardlink'));
    await symlink(join(f.root, 'workspace', 'inbox'), join(f.root, 'workspace', 'alias'));
    await assert.rejects(readWorkspaceBinary(f.sandbox, `/workspace/alias/${basename(target)}`), /regular file/);
    const badSidecar = join(f.root, 'workspace', 'inbox', `.transcript-${basename(target)}.txt`);
    await rm(badSidecar);
    await symlink(join(f.root, 'agent', 'SOUL.md'), badSidecar);
    await assert.rejects(readWorkspaceTranscript(f.sandbox, target));
  } finally { await f.cleanup(); }
});

test('audio turns still project the in-memory transcript when sidecar publication fails', async t => {
  const f = await localSandbox();
  const warnings = t.mock.method(console, 'warn', () => {});
  const originalRun = f.sandbox.commands.run;
  t.mock.method(f.sandbox.commands, 'run', (command: string) => command.includes('"op":"publish","name":".transcript-')
    ? Promise.resolve({ exitCode: 1, stdout: '', stderr: 'simulated filesystem failure' }) : originalRun(command));
  const endpoint: EndpointAdapter = { channel: 'web', async sendMessage() { throw new Error('unused'); }, async downloadAttachment() {
    return { data: Buffer.from('OggSvoice'), transcript: 'recognition from memory' };
  } };
  try {
    const agent = await createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['subject_alice'], endpoint.channel), workspaceProvider: f.provider, endpoints: createEndpointRegistry([endpoint]) })(encodeSessionId('bot', 'subject_alice'));
    const message: AgentMessage = { type: 'event', timestamp: new Date(), eventType: 'message', content: '[语音]',
      meta: { botId: 'bot', eventId: 'audio', eventSource: 'web', groupId: 'chat', attachments: [{ kind: 'audio', key: 'audio', mimeType: 'audio/ogg' }] } };
    for (const hook of hooks(agent)) await hook.beforeTurn?.(state([message]));
    assert.match((await project(agent, [message]))[0]!.content!, /Audio transcript .*recognition from memory/);
    assert.deepEqual((await readdir(join(f.root, 'workspace', 'inbox'))).map(name => name.endsWith('.ogg')), [true]);
    assert.equal(warnings.mock.callCount(), 1);
    assert.doesNotMatch(String(warnings.mock.calls[0]?.arguments), /recognition|simulated filesystem failure/);
  } finally { await f.cleanup(); }
});
