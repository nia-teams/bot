import test, { type TestContext } from 'node:test';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, lstat, readdir, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { userInfo } from 'node:os';
import { createServer } from 'node:http';
import { MongoClient, Db } from 'mongodb';
import { Redis } from 'ioredis';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ToolContext } from '@nia-teams/agent-core';
import { createMemoryDocStore, createMemoryPubSub } from '@nia-teams/agent-core/host';
import { acquireLock, renewLock, releaseLock } from '../node_modules/@nia-teams/agent-core/dist/host/lock.js';
import { createOpenVikingDocStore, createOpenVikingWorkspaceProvider } from '../src/providers/openviking.js';
import { encodeSessionId } from '../src/identity.js';
import { loadConfig, startFramework } from '../src/index.js';
import { createWorkspaceTools, FILE_RUNNER, quoteShell } from '../src/tools/workspace-tools.js';
import type { LocalBwrapOptions } from '../src/providers/local-bwrap.js';
import type { WorkspaceProvider } from '../src/providers/types.js';

const sessionId = encodeSessionId('bot', 'alice');
const run = promisify(execFile);
const realLstat = fs.lstat;
async function fixture(t: TestContext) {
  const rootDir = await mkdtemp(path.join(await realpath(userInfo().homedir), '.openviking-test-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const account = path.join(rootDir, 'viking', 'default');
  const user = path.join(account, 'user', 'alice');
  const session = path.join(user, 'sessions', encodeURIComponent(sessionId));
  const localExecRootDir = path.join(rootDir, 'exec');
  return { rootDir, account, user, session, localExecRootDir };
}
async function expectStartupFailure(start: ReturnType<typeof startFramework>): Promise<void> {
  const framework = await start;
  try { assert.fail('Expected framework startup to fail'); }
  finally { await framework.stop(); }
}
function waitForHostScan() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const scan = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  const fail = (args: unknown[]) => {
    const context = args.find(value => value && typeof value === 'object' && 'err' in value) as { err?: unknown } | undefined;
    const error = args.find(value => value instanceof Error) ?? context?.err;
    reject(error instanceof Error ? error : new Error('Host scan failed', { cause: args }));
  };
  // Startup can log a failure before its caller receives the framework instance.
  void scan.catch(() => {});
  return { scan, logger: {
    debug() {},
    info(...args: unknown[]) { if (args.includes('host.scan · result')) resolve(); },
    warn(...args: unknown[]) { if (args.includes('host.scan · self-healing scan failed')) fail(args); },
    error(...args: unknown[]) { fail(args); },
  } };
}
async function put(file: string, content: string | Uint8Array) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, content);
}
// Explicit test transport only: runs the unchanged file-operation program with mount anchors
// mapped to the supplied local projection. Production never falls back to this bare shell.
function sandboxFactory(options: LocalBwrapOptions): WorkspaceProvider {
  return {
    name: 'test-local-transport',
    async ensure(userId) {
      const local = path.join(options.workspacesRootDir, userId);
      return { userId, metadata: { workspaceDir: local }, sandbox: { sandboxId: `test:${userId}`, commands: {
        async run(command) {
          const runner = FILE_RUNNER.replace("os.open('/'+parts[0]", `os.open({'workspace':${JSON.stringify(local)},'agent':${JSON.stringify(options.agentDir)}}[parts[0]]`);
          const mapped = command.replace(quoteShell(FILE_RUNNER), quoteShell(runner)).replaceAll('find /agent/', `find ${quoteShell(options.agentDir)}/`);
          try { const result = await run('/bin/sh', ['-c', mapped], { cwd: local }); return { ...result, exitCode: 0 }; }
          catch (error) { const result = error as { stdout: string; stderr: string; code: number }; return { ...result, exitCode: result.code }; }
        },
      } } };
    },
  };
}

test('OpenViking CRUD, dotted paths, operators, projection, sorting and atomic concurrent updates', async t => {
  const f = await fixture(t), store = createOpenVikingDocStore(f);
  await store.insertOne('sessions', { _id: sessionId, pendingInputs: [], messages: [], createdAt: new Date(0), count: 0 });
  await assert.rejects(store.insertOne('sessions', { _id: sessionId }), { code: 11000 });
  await Promise.all(Array.from({ length: 12 }, () => store.updateOne('sessions', { _id: sessionId }, { $inc: { count: 1 } })));
  await store.updateOne('sessions', { _id: sessionId }, {
    $set: { 'activeSubagentTurn.runIds': ['a'], pendingInputs: [{ id: 'x' }] },
    $addToSet: { 'activeSubagentTurn.runIds': { $each: ['a', 'b'] } },
    $push: { messages: { $each: [{ content: 'one' }, { content: 'two' }, { content: 'three' }], $slice: -2 } },
  });
  assert.ok(await store.findOne('sessions', { _id: sessionId, 'pendingInputs.0': { $exists: true }, count: { $gte: 12, $lte: 12 }, 'activeSubagentTurn.runIds': 'b' }));
  assert.ok(await store.findOne('sessions', { 'messages.1.content': { $eq: 'three' }, $or: [{ count: { $lt: 0 } }, { count: { $gt: 11 } }] }));
  assert.deepEqual(await store.findOne('sessions', { _id: sessionId }, { projection: { _id: 1 } }), { _id: sessionId });
  assert.deepEqual(await store.findOne('sessions', { _id: sessionId }, { projection: { count: 1, _id: 0 } }), { count: 12 });
  const before = await store.findOneAndUpdate('sessions', { _id: sessionId }, { $inc: { count: 1 }, $pull: { 'activeSubagentTurn.runIds': 'a', pendingInputs: { id: 'x' } } });
  assert.equal(before?.count, 12);
  assert.ok(await store.findOne('sessions', { pendingInputs: { $size: 0 }, 'activeSubagentTurn.runIds': ['b'] }));
  await store.updateOne('sessions', { _id: sessionId }, { $unset: { activeSubagentTurn: '' } });
  assert.ok(await store.findOne('sessions', { activeSubagentTurn: { $exists: false } }));
  assert.equal(await store.findOneAndUpdate('sessions', { _id: 'absent' }, { $set: { count: 1 } }), null);
  await store.updateOne('sessions', { _id: 'other' }, { $setOnInsert: { count: 20 }, $set: { updatedAt: new Date(1) } }, { upsert: true });
  await store.updateOne('sessions', { _id: 'other' }, { $setOnInsert: { count: 999 } });
  assert.deepEqual((await store.find('sessions', {}, { sort: { count: -1 }, limit: 1, projection: { _id: 1 } })), [{ _id: 'other' }]);
  assert.equal((await store.deleteMany('sessions', {})).deletedCount, 2);
  assert.deepEqual(await store.find('sessions', {}), []);
  assert.deepEqual((await readdir(f.session)).filter(name => name.endsWith('.tmp')), []);
});

test('OpenViking conditional upsert duplicates, array $ne and bounded $slice', async t => {
  const f = await fixture(t), store = createOpenVikingDocStore(f), raw = store;
  const update = { $push: { pendingInputs: { id: 'm1:unique', content: 'hello' } }, $setOnInsert: { createdAt: new Date(0) }, $inc: { inputGeneration: 1 } };
  const results = await Promise.all(Array.from({ length: 8 }, () => store.updateOne('sessions', { _id: sessionId }, update, { upsert: true })));
  assert.equal(results.filter(result => result.upserted).length, 1);
  const doc = await raw.findOne('sessions', { _id: sessionId });
  assert.equal(doc?.inputGeneration, 8);
  assert.equal((doc?.pendingInputs as unknown[]).length, 8);
  await raw.updateOne('sessions', { _id: sessionId }, { $set: { ingressEventIds: ['m1:unique'] } });
  await assert.rejects(raw.updateOne('sessions', { _id: sessionId, ingressEventIds: { $ne: 'm1:unique' } }, { $set: { bad: true } }, { upsert: true }), { code: 11000 });
  await raw.updateOne('sessions', { _id: sessionId }, { $push: { ingressEventIds: { $each: Array.from({ length: 1030 }, (_, i) => `id-${i}`), $slice: -1024 } } });
  const bounded = await raw.findOne('sessions', { ingressEventIds: 'id-1029' });
  assert.equal((bounded?.ingressEventIds as string[]).length, 1024);
  assert.equal((bounded?.ingressEventIds as string[])[0], 'id-6');
});

test('OpenViking revives metadata/message Dates after restart and implements Host locks', async t => {
  const f = await fixture(t), store = createOpenVikingDocStore(f), now = new Date();
  await store.insertOne('sessions', { _id: sessionId, createdAt: now, updatedAt: now, runtimeWakeRequestedAt: now,
    messages: [{ type: 'user', content: 'hello', timestamp: now }] });
  const opts = { sessionId, holder: 'one', turnId: 'turn', ttlMs: 60_000 };
  assert.equal((await acquireLock(store, opts)).acquired, true);
  const restarted = createOpenVikingDocStore(f);
  const doc = await restarted.findOne('sessions', { _id: sessionId });
  for (const key of ['createdAt', 'updatedAt', 'runtimeWakeRequestedAt']) assert.ok(doc?.[key] instanceof Date);
  const active = doc?.activeRun as { acquiredAt: Date; expiresAt: Date };
  assert.ok(active.expiresAt instanceof Date); assert.ok(active.acquiredAt instanceof Date);
  assert.ok((doc?.messages as { timestamp: Date }[])[0]?.timestamp instanceof Date);
  assert.equal((JSON.parse(await readFile(path.join(f.session, '.meta.json'), 'utf8')) as Record<string, unknown>).messages, undefined);
  assert.equal((await readFile(path.join(f.session, 'messages.jsonl'), 'utf8')).trim().split('\n').length, 1);
  const blocked = await acquireLock(restarted, { ...opts, holder: 'two' });
  assert.equal(blocked.acquired, false); assert.ok(blocked.currentExpiresAt instanceof Date);
  assert.equal(await renewLock(restarted, { ...opts, holder: 'wrong' }), false);
  assert.equal(await renewLock(restarted, opts), true);
  assert.equal(await releaseLock(restarted, { ...opts, holder: 'wrong' }), false);
  assert.equal(await releaseLock(restarted, opts), true);
  await restarted.updateOne('sessions', { _id: sessionId }, { $set: { activeRun: { holder: 'expired', expiresAt: new Date(0) } } });
  assert.equal((await acquireLock(createOpenVikingDocStore(f), opts)).acquired, true);
});

test('OpenViking persists subagent runs, supports subagent-turn membership, and isolates collections', async t => {
  const f = await fixture(t), store = createOpenVikingDocStore(f), now = new Date();
  await store.insertOne('sessions', { _id: sessionId, activeSubagentTurn: { runIds: ['sub'] } });
  await store.insertOne('subagent_runs', { _id: 'sub', sessionId, status: 'running', createdAt: now, messages: [{ timestamp: now }] });
  await store.updateOne('subagent_runs', { _id: 'sub' }, { $set: { status: 'completed', updatedAt: now }, $push: { messages: { timestamp: now, content: 'done' } } });
  const doc = await createOpenVikingDocStore(f).findOne('subagent_runs', { _id: 'sub' });
  assert.equal(doc?.status, 'completed'); assert.ok(doc?.createdAt instanceof Date);
  assert.ok((doc?.messages as { timestamp: Date }[])[1]?.timestamp instanceof Date);
  assert.equal(JSON.parse(await readFile(path.join(f.session, 'subagents', 'sub.json'), 'utf8'))._id, 'sub');
  await store.updateOne('sessions', { _id: sessionId }, { $pull: { 'activeSubagentTurn.runIds': 'sub' } });
  assert.ok(await store.findOne('sessions', { 'activeSubagentTurn.runIds': { $size: 0 } }));
  assert.equal((await store.deleteMany('subagent_runs', { sessionId })).deletedCount, 1);
  await store.insertOne('custom', { _id: 'sub', count: 1 });
  assert.equal((await createOpenVikingDocStore(f).findOne('custom', { _id: 'sub' }))?.count, 1);
});

test('OpenViking optional session commit HTTP hook and callback propagate errors', async t => {
  const f = await fixture(t);
  let called = 0;
  const store = createOpenVikingDocStore({ ...f, serverUrl: 'https://viking.test/', apiKey: 'test-key', fetch: async (url, init) => {
    called++; assert.equal(url, `https://viking.test/api/v1/sessions/${encodeURIComponent(sessionId)}/commit`);
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.method, 'POST'); assert.equal(new Headers(init?.headers).get('X-API-Key'), 'test-key');
    return new Response(null, { status: 200 });
  } });
  await store.commitSession(sessionId); assert.equal(called, 1);
  await createOpenVikingDocStore({ ...f, commitSession: async info => {
    assert.deepEqual(info, { accountId: 'default', userId: 'alice', sessionId }); called++;
  } }).commitSession(sessionId);
  assert.equal(called, 2);
  await assert.rejects(createOpenVikingDocStore({ ...f, serverUrl: 'https://viking.test', fetch: async () => new Response(null, { status: 503 }) }).commitSession(sessionId), /503/);
});

test('OpenViking workspace hydrates local disk, reads/writes/edits via tools, dehydrates and cleans ephemeral files', async t => {
  const f = await fixture(t);
  await put(path.join(f.account, 'agent', 'SOUL.md'), 'shared soul');
  await put(path.join(f.user, 'workspace', 'USER.md'), 'Alice');
  await put(path.join(f.user, 'workspace', 'delete-me'), 'old');
  await put(path.join(f.user, 'workspace', 'binary'), new Uint8Array([0, 255, 128]));
  await put(path.join(f.user, 'memories', '.abstract.md'), 'structured');
  let released = false, committed = false;
  const provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory(options) {
    const inner = sandboxFactory(options);
    return { ...inner, async release() { released = true; }, async close() {} };
  }, async onCommit(info) { assert.equal(released, true); assert.equal(info.userId, 'alice'); committed = true; } });
  const session = await provider.ensure('alice'), local = path.join(f.localExecRootDir, 'alice');
  assert.equal((await lstat(local)).mode & 0o777, 0o700);
  assert.equal((await lstat(f.localExecRootDir)).mode & 0o777, 0o700);
  assert.equal(await provider.ensure('alice'), session);
  assert.equal(await readFile(path.join(local, 'memories', '.abstract.md'), 'utf8'), 'structured');
  const tools = createWorkspaceTools('alice', session.sandbox);
  const ctx: ToolContext = { sessionId, turnId: 'turn', metadata: {}, signal: new AbortController().signal, onEvent() {} };
  const execute = (name: string, input: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute(input, ctx);
  assert.equal(await execute('read', { path: '/agent/SOUL.md' }), 'shared soul');
  assert.equal(await execute('read', { path: '/workspace/USER.md' }), 'Alice');
  await execute('write', { path: '/workspace/MEMORY.md', content: 'before' });
  await execute('edit', { path: '/workspace/MEMORY.md', old: 'before', content: 'after' });
  await execute('write', { path: '/workspace/memories/.abstract.md', content: 'new memory' });
  await assert.rejects(execute('write', { path: '/agent/SOUL.md', content: 'bad' }), /permitted/);
  await rm(path.join(local, 'delete-me'));
  for (const name of ['node_modules', '.git', '.venv', '__pycache__', '.cache', '.tmp']) await put(path.join(local, name, 'transient'), 'skip');
  await provider.release('alice');
  assert.equal(committed, true);
  assert.equal(await readFile(path.join(f.user, 'workspace', 'MEMORY.md'), 'utf8'), 'after');
  assert.equal(await readFile(path.join(f.user, 'memories', '.abstract.md'), 'utf8'), 'new memory');
  assert.deepEqual(await readFile(path.join(f.user, 'workspace', 'binary')), Buffer.from([0, 255, 128]));
  for (const name of ['node_modules', '.git', 'delete-me']) await assert.rejects(lstat(path.join(f.user, 'workspace', name)), { code: 'ENOENT' });
  await assert.rejects(lstat(local), { code: 'ENOENT' });
  const next = await provider.ensure('alice'); assert.notEqual(next, session);
  await provider.close();
});

test('OpenViking rejects unsafe identifiers, symlink hydration, local leaf symlinks and symlink dehydration', async t => {
  const f = await fixture(t);
  assert.throws(() => createOpenVikingDocStore({ ...f, accountId: '../escape' }), /safe ASCII/);
  const provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory });
  assert.throws(() => provider.ensure('../escape'), /safe ASCII/);
  await put(path.join(f.user, 'workspace', 'safe'), 'original');
  await symlink('/etc/passwd', path.join(f.user, 'workspace', 'link'));
  await assert.rejects(provider.ensure('alice'), /Symlink/);
  await rm(path.join(f.user, 'workspace', 'link'));
  await provider.ensure('alice');
  const local = path.join(f.localExecRootDir, 'alice');
  await symlink('/etc/passwd', path.join(local, 'link'));
  await assert.rejects(provider.release('alice'), /Symlink/);
  assert.equal(await readFile(path.join(f.user, 'workspace', 'safe'), 'utf8'), 'original');
  await rm(path.join(local, 'link')); await provider.close();
  await symlink(f.user, local);
  const next = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory });
  await assert.rejects(next.ensure('alice'), /Symlink/);
  await next.close();
});

const env = { BOT_ID: 'bot', LLM_MODEL: 'test-model', LLM_API_KEY: 'unit-test', WORKSPACE_PROVIDER: 'openviking' };
test('loadConfig selects OpenViking with no Mongo/Redis, validates root/account/URL and preserves supplied infrastructure', async () => {
  const config = loadConfig({ ...env, OPENVIKING_ROOT_DIR: '/private/viking' });
  assert.equal(config.mongoUri, undefined); assert.equal(config.mongoDatabase, undefined); assert.equal(config.redisUrl, undefined);
  assert.equal(config.openViking?.accountId, 'default');
  assert.throws(() => loadConfig(env), /OPENVIKING_ROOT_DIR/);
  assert.throws(() => loadConfig({ ...env, OPENVIKING_ROOT_DIR: '  ' }), /OPENVIKING_ROOT_DIR/);
  for (const bad of ['', '../escape', 'a/b']) assert.throws(() => loadConfig({ ...env, OPENVIKING_ROOT_DIR: '/root/viking', OPENVIKING_ACCOUNT_ID: bad }));
  for (const bad of ['ftp://host', 'invalid', '']) assert.throws(() => loadConfig({ ...env, OPENVIKING_ROOT_DIR: '/root/viking', OPENVIKING_SERVER_URL: bad }));
  const supplied = loadConfig({ ...env, OPENVIKING_ROOT_DIR: '/root/viking', OPENVIKING_SERVER_URL: 'http://viking.default.svc:1933', MONGO_URI: 'mongodb://host', MONGO_DATABASE: 'db', REDIS_URL: 'redis://host' });
  assert.equal(supplied.mongoUri, 'mongodb://host'); assert.equal(supplied.mongoDatabase, 'db'); assert.equal(supplied.redisUrl, 'redis://host');
});

test('loadConfig custom storage injection relaxes each infrastructure dependency independently', async () => {
  const custom = { name: 'custom', async ensure() { throw new Error('unused'); } };
  const infrastructure = { docStore: createMemoryDocStore(), pubSub: createMemoryPubSub() };
  const config = loadConfig({ ...env, WORKSPACE_PROVIDER: 'local-bwrap', LOCAL_AGENT_DIR: '/agent', LOCAL_WORKSPACES_ROOT_DIR: '/users' }, infrastructure);
  assert.equal(config.mongoUri, undefined); assert.ok(config.localWorkspace);
  assert.equal(loadConfig(env, { workspaceProvider: custom, ...infrastructure }).openViking, undefined);
  const partial = loadConfig({ ...env, WORKSPACE_PROVIDER: 'local-bwrap' }, { workspaceProvider: custom, docStore: infrastructure.docStore });
  assert.equal(partial.mongoUri, undefined); assert.equal(partial.redisUrl, undefined);
  assert.throws(() => loadConfig({ ...env, WORKSPACE_PROVIDER: 'aliyun-agenticfs' }, { workspaceProvider: custom }), /MONGO_URI/);
});

for (const injected of [false, true]) test(`startFramework OpenViking full Host/ingress/resolver turn without Mongo/Redis (injected=${injected})`, { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  await put(path.join(f.account, 'agent', 'SOUL.md'), 'Shared soul');
  await put(path.join(f.account, 'agent', 'AGENTS.md'), 'Shared instructions');
  await mkdir(path.join(f.account, 'agent', 'skills'), { mode: 0o700 });
  const config = loadConfig({ ...env, OPENVIKING_ROOT_DIR: f.rootDir });
  const provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory });
  if (injected) { config.mongoUri = 'not-a-mongodb-url'; config.redisUrl = 'not-a-redis-url'; }
  let calls = 0, release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, 'test-model'); calls++;
    assert.ok(JSON.stringify(body.messages).includes('Shared soul'));
    const chunk = { id: 'completion-test', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  const errors: unknown[] = [];
  const store = createOpenVikingDocStore(f);
  const framework = await startFramework(config, {
    authenticate: async () => {},
    ...(injected ? { docStore: store, pubSub: createMemoryPubSub() } : {}),
    logger: { debug() {}, info() {}, warn: (...args: unknown[]) => errors.push(args), error: (...args: unknown[]) => errors.push(args) },
    hooks: { async beforeTurn() { await writeFile(path.join(f.localExecRootDir, 'alice', 'turn.txt'), 'full turn'); } },
    onTurnReleased() { release(); },
  }, {}, provider);
  try {
    const event = { botId: 'bot', userId: 'alice', userName: 'Alice', groupId: 'alice', channelChatType: 'private' as const, eventId: 'event-1', content: 'hello' };
    await framework.ingress(event, undefined);
    await released;
    assert.equal(calls, 1); assert.deepEqual(errors, []);
    assert.equal(await readFile(path.join(f.user, 'workspace', 'turn.txt'), 'utf8'), 'full turn');
    await assert.rejects(lstat(path.join(f.localExecRootDir, 'alice')), { code: 'ENOENT' });
    const doc = await store.findOne('sessions', { _id: sessionId });
    assert.ok((doc?.messages as { content: string }[]).some(message => message.content === 'done'));
    assert.equal(doc?.activeRun, undefined);
    await framework.ingress(event, undefined);
    assert.equal((await store.findOne('sessions', { _id: sessionId }))?.inputGeneration, 1);
  } finally { await framework.stop(); await framework.stop(); }
});

test('startFramework creates the built-in OpenViking provider and closes it on startup failures', async t => {
  const f = await fixture(t), config = loadConfig({ ...env, OPENVIKING_ROOT_DIR: f.rootDir });
  const { logger, scan } = waitForHostScan();
  const framework = await startFramework(config, { authenticate: async () => {}, logger });
  try {
    await scan;
    assert.equal(framework.workspaceProvider.name, 'openviking');
  } finally { await framework.stop(); }
  await assert.rejects(framework.workspaceProvider.ensure('alice'), /closed/);
  let closed = false;
  const provider = { name: 'custom', async ensure() { throw new Error('unused'); }, async close() { closed = true; } };
  const failing = { ...createMemoryPubSub(), async psubscribe() { throw new Error('subscribe failed'); } };
  await assert.rejects(expectStartupFailure(startFramework(config, { authenticate: async () => {}, docStore: createMemoryDocStore(), pubSub: failing, logger }, {}, provider)), /subscribe failed/);
  assert.equal(closed, true);
  await assert.rejects(expectStartupFailure(startFramework({ ...config, openViking: undefined }, { authenticate: async () => {} })), /OpenViking configuration/);
});

test('OpenViking isolates accounts and users and reloads standalone session layout', async t => {
  const f = await fixture(t), first = createOpenVikingDocStore(f), second = createOpenVikingDocStore({ ...f, accountId: 'other' });
  await first.insertOne('sessions', { _id: 'standalone-id', messages: [{ timestamp: new Date(0) }] });
  assert.equal(await second.findOne('sessions', { _id: 'standalone-id' }), null);
  const file = path.join(f.account, 'sessions', encodeURIComponent('standalone-id'), '.meta.json');
  assert.equal(JSON.parse(await readFile(file, 'utf8'))._id, 'standalone-id');
  const bob = encodeSessionId('bot', 'bob');
  await first.insertOne('sessions', { _id: bob, pendingInputs: [] });
  assert.ok(await createOpenVikingDocStore(f).findOne('sessions', { _id: bob }));
  await assert.rejects(first.insertOne('sessions', { _id: '..' }), /identifier/);
  const store = first;
  await assert.rejects(store.updateOne('sessions', { _id: sessionId }, { $set: { constructor: { polluted: true } } }, { upsert: true }), /Unsafe/);
});

test('workspace ensure serializes concurrent hydration and removes stale ephemeral projection files', async t => {
  const f = await fixture(t);
  const local = path.join(f.localExecRootDir, 'alice');
  await put(path.join(local, 'stale'), 'must not resurrect');
  await put(path.join(f.user, 'workspace', 'current'), 'truth');
  let ensured = 0;
  const provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory(options) {
    const inner = sandboxFactory(options);
    return { ...inner, async ensure(userId) { ensured++; return inner.ensure(userId); } };
  } });
  const [a, b] = await Promise.all([provider.ensure('alice'), provider.ensure('alice')]);
  assert.equal(a, b); assert.equal(ensured, 1);
  await assert.rejects(lstat(path.join(local, 'stale')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(local, 'current'), 'utf8'), 'truth');
  await provider.close();
});

test('startFramework custom storage works with a neutral provider and a prototype-method DocStore', async t => {
  const f = await fixture(t), delegate = createOpenVikingDocStore(f);
  class PrototypeStore {
    insertOne = delegate.insertOne;
    updateOne(...args: Parameters<typeof delegate.updateOne>) { return delegate.updateOne(...args); }
    findOne<T>(...args: Parameters<typeof delegate.findOne>) { return delegate.findOne<T>(...args); }
    find<T>(...args: Parameters<typeof delegate.find>) { return delegate.find<T>(...args); }
    findOneAndUpdate<T>(...args: Parameters<typeof delegate.findOneAndUpdate>) { return delegate.findOneAndUpdate<T>(...args); }
    deleteMany(...args: Parameters<typeof delegate.deleteMany>) { return delegate.deleteMany(...args); }
  }
  const store = new PrototypeStore();
  const provider = { name: 'custom', async ensure() { throw new Error('unused'); }, async close() {} };
  const config = loadConfig({ ...env, WORKSPACE_PROVIDER: 'local-bwrap' }, { workspaceProvider: provider, docStore: store, pubSub: createMemoryPubSub() });
  const { logger, scan } = waitForHostScan();
  const framework = await startFramework(config, { authenticate: async () => {}, docStore: store, logger }, {}, provider);
  try {
    await scan;
    const wrapped = store;
    await wrapped.insertOne('sessions', { _id: sessionId, pendingInputs: [] });
    assert.ok(await wrapped.findOne('sessions', { _id: sessionId }));
    assert.equal(await framework.host.getCurrentSeq(sessionId), 0);
    assert.deepEqual(await framework.host.replayEvents(sessionId, 0), []);
  } finally { await framework.stop(); }
});

test('workspace close drains an in-flight ensure before release and is idempotent', async t => {
  const f = await fixture(t);
  let entered!: () => void, proceed!: () => void;
  const entering = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { proceed = resolve; });
  let closed = 0, released = 0;
  const provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory(options) {
    const inner = sandboxFactory(options);
    return { ...inner, async ensure(userId) { entered(); await gate; return inner.ensure(userId); },
      async release() { released++; }, async close() { closed++; } };
  } });
  const ensure = provider.ensure('alice');
  await entering;
  const close = provider.close();
  proceed();
  await ensure; await close; await provider.close();
  assert.equal(released, 1); assert.equal(closed, 1);
  await assert.rejects(lstat(path.join(f.localExecRootDir, 'alice')), { code: 'ENOENT' });
});

test('session scans tolerate absent JSONL, persist empty files, and reject links/nonregular files/read errors', async t => {
  const f = await fixture(t), store = createOpenVikingDocStore(f);
  const messages = path.join(f.session, 'messages.jsonl');
  await store.insertOne('sessions', { _id: sessionId });
  assert.equal(await readFile(messages, 'utf8'), '');
  await rm(messages);
  assert.deepEqual((await createOpenVikingDocStore(f).findOne('sessions', { _id: sessionId }))?.messages, []);
  assert.equal((await store.find('sessions', {})).length, 1);
  await store.updateOne('sessions', { _id: sessionId }, { $set: { updatedAt: new Date() } });
  assert.equal(await readFile(messages, 'utf8'), '');
  await rm(messages); await symlink(path.join(f.session, '.meta.json'), messages);
  await assert.rejects(store.find('sessions', {}), { code: 'ELOOP' });
  await rm(messages); await mkdir(messages);
  await assert.rejects(store.find('sessions', {}), /regular files/);
  await rm(messages, { recursive: true }); await writeFile(messages, 'not-json\n');
  await assert.rejects(store.find('sessions', {}), SyntaxError);
  await writeFile(messages, '');
  const originalOpen = fs.open;
  const opened = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    if (args[0] === messages) throw Object.assign(new Error('read denied'), { code: 'EACCES' });
    return originalOpen(...args);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(store.find('sessions', {}), { code: 'EACCES' }); }
  finally { opened.mock.restore(); syncBuiltinESMExports(); }
});

test('OpenViking rejects writable root-owned ancestors and uses descriptor-only private-directory chmod', async t => {
  const f = await fixture(t), unsafe = path.join(f.rootDir, 'unsafe');
  await mkdir(unsafe, { mode: 0o700 });
  const originalStat = fs.lstat;
  const statMock = t.mock.method(fs, 'lstat', async (...args: Parameters<typeof fs.lstat>) => {
    const stat = await originalStat(...args);
    if (args[0] === unsafe) { stat.uid = 0; stat.mode = Number(stat.mode) | 0o022; }
    return stat;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(createOpenVikingDocStore({ rootDir: path.join(unsafe, 'child') }).find('sessions', {}), /Unsafe directory permissions/);
  } finally { statMock.mock.restore(); syncBuiltinESMExports(); }
  const originalOpen = fs.open, local = path.join(f.localExecRootDir, 'alice');
  let descriptorChmod = 0;
  const opened = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await originalOpen(...args);
    if (args[0] === local) {
      assert.equal(Number(args[1]) & constants.O_NOFOLLOW, constants.O_NOFOLLOW);
      assert.equal(Number(args[1]) & constants.O_DIRECTORY, constants.O_DIRECTORY);
      const chmod = handle.chmod.bind(handle);
      handle.chmod = async mode => { descriptorChmod++; assert.equal(mode, 0o700); return chmod(mode); };
    }
    return handle;
  });
  syncBuiltinESMExports();
  const provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory });
  try {
    await provider.ensure('alice');
    assert.ok(descriptorChmod > 0);
    assert.equal((await lstat(local)).mode & 0o777, 0o700);
    await provider.close();
  } finally { opened.mock.restore(); syncBuiltinESMExports(); }
});

test('production rejects shared sticky /tmp ancestors, without a root-owner exemption', async () => {
  // This test intentionally does not install fixture()'s virtual secure /tmp ancestor.
  const sharedTmp = await realpath('/tmp');
  if ((Number((await realLstat(sharedTmp)).mode) & 0o022) === 0) return;
  await assert.rejects(createOpenVikingDocStore({ rootDir: path.join(sharedTmp, 'must-not-create') }).find('sessions', {}), /Unsafe directory permissions/);
});

test('hydration excludes transient artifacts; dehydration preserves old excluded data and stores memories only canonically', async t => {
  const f = await fixture(t), workspace = path.join(f.user, 'workspace'), memories = path.join(f.user, 'memories');
  const excluded = ['node_modules', '.git', '.venv', '__pycache__', '.cache', '.tmp'];
  for (const name of excluded) {
    await put(path.join(workspace, name, 'persisted'), `old-${name}`);
    await put(path.join(memories, name, 'persisted'), `memory-${name}`);
  }
  await put(path.join(workspace, 'nested', '.cache', 'persisted'), 'nested-old');
  await put(path.join(workspace, 'memories', 'legacy.md'), 'legacy memory');
  await put(path.join(workspace, 'memories', '.cache', 'legacy-excluded'), 'legacy cache');
  await put(path.join(workspace, 'memories', 'overlap.md'), 'old projection');
  await put(path.join(memories, 'overlap.md'), 'canonical memory');
  await put(path.join(memories, 'only-canonical.md'), 'canonical only');
  const provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory });
  await provider.ensure('alice');
  const local = path.join(f.localExecRootDir, 'alice');
  for (const name of excluded) {
    await assert.rejects(lstat(path.join(local, name)), { code: 'ENOENT' });
    await assert.rejects(lstat(path.join(local, 'memories', name)), { code: 'ENOENT' });
    await put(path.join(local, name, 'new'), 'execution only');
    await put(path.join(local, 'memories', name, 'new'), 'execution only');
  }
  assert.equal(await readFile(path.join(local, 'memories', 'overlap.md'), 'utf8'), 'canonical memory');
  assert.equal(await readFile(path.join(local, 'memories', 'legacy.md'), 'utf8'), 'legacy memory');
  await put(path.join(local, 'memories', 'new.md'), 'new memory');
  await provider.release('alice');
  for (const name of excluded) {
    assert.equal(await readFile(path.join(workspace, name, 'persisted'), 'utf8'), `old-${name}`);
    assert.equal(await readFile(path.join(memories, name, 'persisted'), 'utf8'), `memory-${name}`);
    await assert.rejects(lstat(path.join(workspace, name, 'new')), { code: 'ENOENT' });
  }
  assert.equal(await readFile(path.join(workspace, 'nested', '.cache', 'persisted'), 'utf8'), 'nested-old');
  await assert.rejects(lstat(path.join(workspace, 'memories')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(memories, '.cache', 'legacy-excluded'), 'utf8'), 'legacy cache');
  for (const name of ['legacy.md', 'overlap.md', 'only-canonical.md', 'new.md']) assert.ok(await readFile(path.join(memories, name), 'utf8'));
  await provider.close();
});

test('OpenViking URL policy rejects credential/public HTTP endpoints and refuses redirect credential forwarding', async t => {
  const f = await fixture(t);
  for (const serverUrl of ['http://public.example', 'http://8.8.8.8', 'https://user:password@viking.test', 'http://user@127.0.0.1', 'ftp://localhost', 'https://viking.test/#fragment']) {
    assert.throws(() => loadConfig({ ...env, OPENVIKING_ROOT_DIR: f.rootDir, OPENVIKING_SERVER_URL: serverUrl }));
    assert.throws(() => createOpenVikingDocStore({ ...f, serverUrl }));
    assert.throws(() => createOpenVikingWorkspaceProvider({ ...f, serverUrl }));
  }
  for (const serverUrl of ['https://public.example', 'http://127.0.0.2', 'http://localhost', 'http://[::1]', 'http://10.1.2.3', 'http://172.16.2.3', 'http://192.168.0.1', 'http://viking', 'http://viking.ns.svc', 'http://viking.ns.svc.cluster.local']) {
    assert.equal(loadConfig({ ...env, OPENVIKING_ROOT_DIR: f.rootDir, OPENVIKING_SERVER_URL: serverUrl }).openViking?.serverUrl, serverUrl);
  }
  let redirected = false, initial = false;
  const server = createServer((request, response) => {
    if (request.url === '/leaked') { redirected = true; response.end(); return; }
    initial = true; assert.equal(request.headers['x-api-key'], 'secret');
    response.writeHead(302, { Location: '/leaked' }).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    await assert.rejects(createOpenVikingDocStore({ ...f, serverUrl: `http://127.0.0.1:${port}`, apiKey: 'secret' }).commitSession(sessionId));
    assert.equal(initial, true); assert.equal(redirected, false);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('malformed canonical sessions and unsafe collection names fail closed on reads and writes', async t => {
  const f = await fixture(t), store = createOpenVikingDocStore(f);
  for (const id of ['s2:invalid', 's2:Ym90:Li4', 's2:Ym90:YWxpY2V', 'plain/id', 'plain.id', '../escape', '']) {
    await assert.rejects(store.insertOne('sessions', { _id: id }));
    await assert.rejects(store.updateOne('sessions', { _id: id }, { $set: { count: 1 } }, { upsert: true }));
    await assert.rejects(store.findOne('sessions', { _id: id }));
    if (id.startsWith('s2:')) await assert.rejects(store.commitSession(id));
  }
  for (const collection of ['../escape', 'a/b', 'a.b', '', 'sessions\0']) {
    await assert.rejects(store.insertOne(collection, { _id: 'safe' }), /collection/);
    await assert.rejects(store.find(collection, {}), /collection/);
    await assert.rejects(store.deleteMany(collection, {}), /collection/);
  }
  await store.insertOne('safe_collection-1', { _id: 'safe' });
  assert.ok(await store.findOne('safe_collection-1', { _id: 'safe' }));
  await put(path.join(f.account, 'sessions', 'manual', '.meta.json'), JSON.stringify({ _id: 's2:invalid' }));
  await assert.rejects(createOpenVikingDocStore(f).find('sessions', {}), /sessionId/);
});

test('update operators reject nonfinite increments and nonarray targets without modifying stored state', async t => {
  const f = await fixture(t), store = createOpenVikingDocStore(f);
  await store.insertOne('sessions', { _id: sessionId, number: 1, text: 'abc', nil: null, object: {}, array: [1] });
  const before = await store.findOne('sessions', { _id: sessionId });
  for (const value of ['2', true, null, NaN, Infinity, -Infinity]) {
    await assert.rejects(store.updateOne('sessions', { _id: sessionId }, { $inc: { number: value } }), /finite numbers/);
  }
  for (const key of ['text', 'nil', 'object', 'array']) {
    await assert.rejects(store.updateOne('sessions', { _id: sessionId }, { $inc: { [key]: 1 } }), /finite numbers/);
    if (key === 'array') continue;
    for (const op of ['$push', '$addToSet', '$pull']) await assert.rejects(store.updateOne('sessions', { _id: sessionId }, { [op]: { [key]: 'x' } }), /array field/);
  }
  assert.deepEqual(await store.findOne('sessions', { _id: sessionId }), before);
  await store.updateOne('sessions', { _id: sessionId }, { $inc: { absent: 3 }, $push: { newArray: 'a' } });
  assert.equal((await store.findOne('sessions', { _id: sessionId }))?.absent, 3);
});

// Keep the real Mongo DocStore/provider composition; only stub network I/O and empty scan results.
function mockMongoStartup(t: TestContext) {
  const connect = t.mock.method(MongoClient.prototype, 'connect', async function (this: MongoClient) { return this; });
  const db = t.mock.method(MongoClient.prototype, 'db');
  const collection = t.mock.method(Db.prototype, 'collection', function (this: Db, name: string) {
    const cursor = { project() { return this; }, sort() { return this; }, limit() { return this; }, async toArray() { return []; } };
    return { collectionName: name, find() { return cursor; } } as unknown as ReturnType<Db['collection']>;
  });
  return { connect, db, collection };
}

test('loadConfig/startFramework agree across provider, custom workspace and partial/full adapter combinations', async t => {
  const f = await fixture(t);
  const base = { ...env, MONGO_URI: 'mongodb://localhost:27017', MONGO_DATABASE: 'test', REDIS_URL: 'redis://localhost:6379',
    AGENT_SHARED_PV_NAME: 'agent-ro', AFS_FILE_SYSTEM_ID: 'fs', AFS_REGION_ID: 'region', AFS_AZONE: 'zone', AFS_VPC_ID: 'vpc', AFS_VSWITCH_ID: 'vsw',
    K8S_API_URL: 'https://k8s.test', WORKLOAD_TOKEN_FILE: '/token', OIDC_PROVIDER_ARN: 'provider', RAM_ROLE_ARN: 'role',
    ACS_API_URL: 'https://acs.test', ACS_SANDBOX_URL: 'https://sandbox.test', ACS_API_KEY: 'test', ACS_SANDBOX_TEMPLATE: 'test',
    LOCAL_AGENT_DIR: path.join(f.rootDir, 'agent'), LOCAL_WORKSPACES_ROOT_DIR: path.join(f.rootDir, 'local'), OPENVIKING_ROOT_DIR: f.rootDir };
  const mongo = mockMongoStartup(t);
  let redis = 0;
  t.mock.method(Redis.prototype, 'connect', async () => { redis++; throw new Error('redis requested'); });
  for (const selected of ['aliyun-agenticfs', 'local-bwrap', 'local-fs', 'openviking'] as const) {
    for (const customWorkspace of [false, true]) for (const customDoc of [false, true]) for (const customPub of [false, true]) for (const redisUrl of [undefined, '', ' \t ', '  redis://localhost:6379  ']) {
      const label = `${selected}/workspace=${customWorkspace}/doc=${customDoc}/pub=${customPub}/redis=${JSON.stringify(redisUrl)}`;
      const provider = customWorkspace ? { name: 'custom', async ensure(): Promise<never> { throw new Error('unused'); }, async close() {} } : undefined;
      const adapters = { ...(customDoc ? { docStore: createMemoryDocStore() } : {}), ...(customPub ? { pubSub: createMemoryPubSub() } : {}) };
      const options = { ...adapters, workspaceProvider: provider };
      const values = { ...base, WORKSPACE_PROVIDER: selected, REDIS_URL: redisUrl };
      const effective = provider?.name ?? selected;
      const needsMongo = (effective === 'aliyun-agenticfs' && !customWorkspace) || !customDoc;
      const needsRedis = !customPub && Boolean(redisUrl?.trim());
      if (needsMongo) {
        assert.throws(() => loadConfig({ ...values, MONGO_URI: undefined }, options), /MONGO_URI/, label);
        assert.throws(() => loadConfig({ ...values, MONGO_DATABASE: undefined }, options), /MONGO_DATABASE/, label);
      } else {
        assert.equal(loadConfig({ ...values, MONGO_URI: undefined, MONGO_DATABASE: undefined }, options).mongoUri, undefined, label);
      }
      const config = loadConfig(values, options);
      assert.equal(config.redisUrl, redisUrl?.trim() || undefined, label);
      // Explicit storage options when only the WorkspaceProvider was injected.
      if (selected === 'openviking') config.openViking ??= { rootDir: f.rootDir };
      if (!needsMongo) config.mongoUri = 'must-not-construct-mongo';
      if (customPub) config.redisUrl = 'must-not-construct-redis';
      const priorMongo = mongo.connect.mock.callCount(), priorRedis = redis;
      const { logger, scan } = waitForHostScan();
      const start = () => startFramework(config, { authenticate: async () => {}, ...adapters, logger }, {}, provider);
      if (needsRedis) await assert.rejects(expectStartupFailure(start()), /redis requested/, label);
      else {
        const app = await start();
        try { await scan; } finally { await app.stop(); }
      }
      assert.equal(mongo.connect.mock.callCount() - priorMongo, needsMongo ? 1 : 0, label);
      assert.equal(redis - priorRedis, needsRedis ? 1 : 0, label);
    }
  }
});

test('Aliyun/local Mongo deployments without REDIS_URL start with memory PubSub and never construct Redis', async t => {
  const f = await fixture(t);
  const mongo = mockMongoStartup(t);
  // parseOptions is called by the Redis constructor, even with lazyConnect enabled.
  const constructRedis = t.mock.method(Redis.prototype as unknown as { parseOptions: (...args: unknown[]) => void }, 'parseOptions', () => { throw new Error('Redis must not be constructed'); });
  const connectRedis = t.mock.method(Redis.prototype, 'connect', async () => { throw new Error('Redis must not connect'); });
  for (const selected of ['aliyun-agenticfs', 'local-bwrap'] as const) {
    for (const redisUrl of [undefined, '', ' \t\n ']) {
      const config = loadConfig({ ...env, WORKSPACE_PROVIDER: selected,
        MONGO_URI: 'mongodb://mongo.test', MONGO_DATABASE: 'nia-bot-test', REDIS_URL: redisUrl,
        AGENT_SHARED_PV_NAME: 'agent-ro', AFS_FILE_SYSTEM_ID: 'fs', AFS_REGION_ID: 'region', AFS_AZONE: 'zone', AFS_VPC_ID: 'vpc', AFS_VSWITCH_ID: 'vsw',
        K8S_API_URL: 'https://k8s.test', WORKLOAD_TOKEN_FILE: '/token', OIDC_PROVIDER_ARN: 'provider', RAM_ROLE_ARN: 'role',
        ACS_API_URL: 'https://acs.test', ACS_SANDBOX_URL: 'https://sandbox.test', ACS_API_KEY: 'test', ACS_SANDBOX_TEMPLATE: 'test',
        LOCAL_AGENT_DIR: path.join(f.rootDir, 'agent'), LOCAL_WORKSPACES_ROOT_DIR: path.join(f.rootDir, 'local'),
      });
      assert.equal(config.redisUrl, undefined);
      // Also cover programmatic configs bypassing loadConfig normalization.
      config.redisUrl = redisUrl;
      const { logger, scan } = waitForHostScan();
      const app = await startFramework(config, { authenticate: async () => {}, logger });
      try { await scan; } finally { await app.stop(); }
    }
  }
  assert.equal(mongo.connect.mock.callCount(), 6);
  assert.ok(mongo.db.mock.calls.every(call => call.arguments[0] === 'nia-bot-test'));
  assert.ok(mongo.collection.mock.calls.some(call => call.arguments[0] === 'sessions'));
  assert.ok(mongo.collection.mock.calls.some(call => call.arguments[0] === 'user_workspaces'));
  assert.ok(mongo.collection.mock.calls.every(call => (call.this as Db).databaseName === 'nia-bot-test'));
  assert.equal(constructRedis.mock.callCount(), 0);
  assert.equal(connectRedis.mock.callCount(), 0);
});

test('private execution directories validate ownership on the opened descriptor, not only lstat', async t => {
  const f = await fixture(t), local = path.join(f.localExecRootDir, 'alice');
  const originalOpen = fs.open;
  const opened = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await originalOpen(...args);
    if (args[0] === local) {
      const stat = handle.stat.bind(handle);
      handle.stat = (async () => Object.assign(await stat(), { uid: process.geteuid!() + 1 })) as typeof handle.stat;
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory });
    await assert.rejects(provider.ensure('alice'), /Directory must be service-owned/);
    await provider.close();
  } finally { opened.mock.restore(); syncBuiltinESMExports(); }
});

test('document filenames reject dot segments and encode traversal-shaped IDs without escaping', async t => {
  const f = await fixture(t), store = createOpenVikingDocStore(f);
  for (const id of ['.', '..']) {
    await assert.rejects(store.insertOne('custom', { _id: id }), /identifier/);
    await assert.rejects(store.insertOne('subagent_runs', { _id: id, sessionId }), /identifier/);
    await assert.rejects(store.insertOne('sessions', { _id: id }), /identifier/);
  }
  await store.insertOne('custom', { _id: '../escape', value: 1 });
  await store.insertOne('subagent_runs', { _id: '../escape', sessionId });
  assert.equal(JSON.parse(await readFile(path.join(f.account, 'collections', 'custom', '..%2Fescape.json'), 'utf8'))._id, '../escape');
  assert.ok(await store.findOne('subagent_runs', { _id: '../escape' }));
  await assert.rejects(lstat(path.join(f.account, 'collections', 'escape.json')), { code: 'ENOENT' });
});

test('load verifies canonical session/subagent/collection paths and ignores deeper nested documents', async t => {
  const f = await fixture(t), store = createOpenVikingDocStore(f);
  await store.insertOne('sessions', { _id: sessionId });
  await put(path.join(f.session, 'nested', '.meta.json'), JSON.stringify({ _id: 'ignored' }));
  await put(path.join(f.session, 'subagents', 'nested', 'ignored.json'), JSON.stringify({ _id: 'ignored', sessionId }));
  await put(path.join(f.account, 'collections', 'custom', 'nested', 'ignored.json'), JSON.stringify({ _id: 'ignored' }));
  assert.equal((await store.find('sessions', {})).length, 1);
  assert.deepEqual(await store.find('subagent_runs', {}), []);
  assert.deepEqual(await store.find('custom', {}), []);
  const meta = path.join(f.session, '.meta.json');
  for (const id of ['wrong', encodeSessionId('bot', 'bob')]) {
    await writeFile(meta, JSON.stringify({ _id: id }));
    await assert.rejects(store.find('sessions', {}), /canonical storage path/);
  }
  await writeFile(meta, JSON.stringify({ _id: sessionId }));
  const run = path.join(f.session, 'subagents', 'run.json');
  for (const doc of [{ _id: 'wrong', sessionId }, { _id: 'run', sessionId: encodeSessionId('bot', 'bob') }]) {
    await put(run, JSON.stringify(doc));
    await assert.rejects(store.find('subagent_runs', {}), /canonical storage path/);
  }
  await rm(run);
  await put(path.join(f.account, 'collections', 'custom', 'wrong.json'), JSON.stringify({ _id: 'elsewhere' }));
  await assert.rejects(store.find('custom', {}), /canonical storage path/);
});

test('$push validates $each arrays and integer $slice without mutating persisted state', async t => {
  const f = await fixture(t), store = createOpenVikingDocStore(f);
  await store.insertOne('sessions', { _id: sessionId, values: [1, 2] });
  for (const each of [null, {}, 'abc', 1]) {
    await assert.rejects(store.updateOne('sessions', { _id: sessionId }, { $push: { values: { $each: each } } }), /\$each requires an array/);
  }
  for (const slice of [null, '1', 1.5, NaN, Infinity, -Infinity]) {
    await assert.rejects(store.updateOne('sessions', { _id: sessionId }, { $push: { values: { $each: [3], $slice: slice } } }), /\$slice requires an integer/);
  }
  assert.deepEqual((await store.findOne('sessions', { _id: sessionId }))?.values, [1, 2]);
  await store.updateOne('sessions', { _id: sessionId }, { $push: { values: { $each: [3], $slice: 0 } } });
  assert.deepEqual((await store.findOne('sessions', { _id: sessionId }))?.values, []);
});

test('failed sandbox initialization rolls back an existing local tree; interrupted backups recover', async t => {
  const f = await fixture(t), local = path.join(f.localExecRootDir, 'alice');
  await put(path.join(local, 'unreleased'), 'previous local data');
  await put(path.join(f.user, 'workspace', 'current'), 'canonical');
  const provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory(options) {
    return { ...sandboxFactory(options), async ensure() { throw new Error('sandbox failed'); } };
  } });
  await assert.rejects(provider.ensure('alice'), /sandbox failed/);
  assert.equal(await readFile(path.join(local, 'unreleased'), 'utf8'), 'previous local data');
  await assert.rejects(lstat(path.join(local, 'current')), { code: 'ENOENT' });
  await provider.close();
  await fs.rename(local, `${local}.bak-interrupted`);
  const retry = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory(options) {
    return { ...sandboxFactory(options), async ensure() { throw new Error('sandbox failed again'); } };
  } });
  await assert.rejects(retry.ensure('alice'), /sandbox failed again/);
  assert.equal(await readFile(path.join(local, 'unreleased'), 'utf8'), 'previous local data');
  await assert.rejects(lstat(`${local}.bak-interrupted`), { code: 'ENOENT' });
  await retry.close();
  await fs.rename(path.join(f.user, 'workspace'), path.join(f.user, 'workspace.bak-interrupted'));
  const next = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory });
  await next.ensure('alice');
  assert.equal(await readFile(path.join(local, 'current'), 'utf8'), 'canonical');
  await fs.rename(path.join(f.user, 'workspace'), path.join(f.user, 'workspace.bak-release'));
  await put(path.join(local, 'current'), 'new canonical');
  await next.release('alice');
  assert.equal(await readFile(path.join(f.user, 'workspace', 'current'), 'utf8'), 'new canonical');
  await next.close();
});

test('failed staged rename restores the previous execution tree', async t => {
  const f = await fixture(t), local = path.join(f.localExecRootDir, 'alice');
  await put(path.join(local, 'previous'), 'preserve');
  const originalRename = fs.rename;
  const mocked = t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    if (String(args[0]).endsWith('.tmp') && args[1] === local) throw new Error('publish failed');
    return originalRename(...args);
  });
  syncBuiltinESMExports();
  try {
    const provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory });
    await assert.rejects(provider.ensure('alice'), /publish failed/);
    assert.equal(await readFile(path.join(local, 'previous'), 'utf8'), 'preserve');
    await provider.close();
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
});

test('backup cleanup errors do not fail committed dehydration', async t => {
  const f = await fixture(t), provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory });
  await put(path.join(f.user, 'workspace', 'current'), 'old');
  await provider.ensure('alice');
  await put(path.join(f.localExecRootDir, 'alice', 'current'), 'new');
  const originalRm = fs.rm;
  const mocked = t.mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
    if (String(args[0]).includes('.bak-')) throw new Error('cleanup failed');
    return originalRm(...args);
  });
  syncBuiltinESMExports();
  try {
    await provider.release('alice');
    assert.equal(await readFile(path.join(f.user, 'workspace', 'current'), 'utf8'), 'new');
    await assert.rejects(lstat(path.join(f.localExecRootDir, 'alice')), { code: 'ENOENT' });
    await provider.close();
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
});

test('explicit neutral workspace overrides OpenViking config selection without requiring openViking', async t => {
  const f = await fixture(t);
  const { logger, scan } = waitForHostScan();
  const provider = { name: 'custom', async ensure(): Promise<never> { throw new Error('unused'); } };
  const config = { ...loadConfig({ ...env, OPENVIKING_ROOT_DIR: f.rootDir }), openViking: undefined };
  const app = await startFramework(config, { authenticate: async () => {}, docStore: createMemoryDocStore(), logger }, {}, provider);
  try { await scan; assert.equal(app.workspaceProvider, provider); }
  finally { await app.stop(); }
  // Without injected storage, select Mongo rather than attempting OpenViking storage.
  await assert.rejects(expectStartupFailure(startFramework(config, { authenticate: async () => {}, logger }, {}, provider)), /MongoDB configuration/);
});

test('failed dehydration publication restores canonical data and retains local edits for retry', async t => {
  const f = await fixture(t), provider = createOpenVikingWorkspaceProvider({ ...f, sandboxFactory });
  const workspace = path.join(f.user, 'workspace');
  await put(path.join(workspace, 'file'), 'old');
  await provider.ensure('alice');
  const local = path.join(f.localExecRootDir, 'alice');
  await put(path.join(local, 'file'), 'edited');
  const originalRename = fs.rename;
  const mocked = t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    if (String(args[0]).endsWith('.tmp') && args[1] === workspace) throw new Error('sync publish failed');
    return originalRename(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(provider.release('alice'), /sync publish failed/);
    assert.equal(await readFile(path.join(workspace, 'file'), 'utf8'), 'old');
    assert.equal(await readFile(path.join(local, 'file'), 'utf8'), 'edited');
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  await provider.release('alice');
  assert.equal(await readFile(path.join(workspace, 'file'), 'utf8'), 'edited');
  await provider.close();
});

test('Host scan waiter resolves success and rejects scan warnings or errors immediately', async () => {
  const success = waitForHostScan();
  success.logger.info({}, 'unrelated log');
  success.logger.info({}, 'host.scan · result');
  await success.scan;
  for (const kind of ['warn', 'error'] as const) {
    const { logger, scan } = waitForHostScan();
    const error = new Error(`scan ${kind}`);
    const rejected = assert.rejects(scan, error);
    logger[kind]({ err: error }, kind === 'warn' ? 'host.scan · self-healing scan failed' : 'host failed');
    await rejected;
  }
});

test('unsafe fixture permissions reject the Host scan and still stop the framework', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const rootDir = path.join(f.rootDir, 'unsafe');
  await mkdir(rootDir, { mode: 0o700 });
  await fs.chmod(rootDir, 0o777);
  const { logger, scan } = waitForHostScan();
  const config = loadConfig({ ...env, OPENVIKING_ROOT_DIR: rootDir });
  const framework = await startFramework(config, { authenticate: async () => {}, logger });
  try { await assert.rejects(scan, /Unsafe directory permissions/); }
  finally { await framework.stop(); }
  await assert.rejects(framework.workspaceProvider.ensure('alice'), /closed/);
});
