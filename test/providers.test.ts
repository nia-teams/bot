import { groupStore, seedGroup } from './group-fixtures.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm, realpath, chmod, stat, rename, chown } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { MongoClient, type Db } from 'mongodb';
import { createMemoryDocStore, type DocStore } from '@nia-teams/agent-core/host';
import { Redis } from 'ioredis';
import { createAliyunAgenticFsProvider } from '../src/providers/aliyun-agenticfs.js';
import { createLocalBwrapProvider } from '../src/providers/local-bwrap.js';
import type { WorkspaceProvider, Sandbox } from '../src/providers/types.js';
import type { UserWorkspaceDoc } from '../src/user-workspace-store.js';
import { createAcsSandbox } from '../src/acs-sandbox.js';
import { loadConfig } from '../src/config.js';
import { startFramework } from '../src/index.js';
import { createResolveAgentConfig } from '../src/resolve-agent-config.js';
import { encodeSessionId } from '../src/identity.js';
const volumes = { async ensureK8sPersistentVolume() {}, async deleteK8sPersistentVolume() {} };
const env = { BOT_ID: 'bot', MONGO_URI: 'mongodb://localhost:27017', MONGO_DATABASE: 'test', REDIS_URL: 'redis://localhost:6379', LLM_API_KEY: 'test', LLM_MODEL: 'test' };
const doc: UserWorkspaceDoc = { _id: 'alice', fileSystemId: 'fs', agenticSpaceId: 'space', accessPointId: 'ap', accessPointDomain: 'ap.fs.nas.aliyuncs.com', quotaBytes: 1, quotaFiles: 1, createdAt: new Date(0), updatedAt: new Date(0) };
const sandbox: Sandbox = { sandboxId: 'test', commands: { async run() { return { stdout: 'context', stderr: '', exitCode: 0 }; } } };
const custom: WorkspaceProvider = { name: 'custom', async ensure(userId) { return { userId, sandbox }; } };

test('Aliyun provider composes storage and sandbox, preserves metadata and forwards release/errors', async () => {
  const calls: unknown[] = [];
  const store = { async ensureUserWorkspace(userId: string) { calls.push(userId); return doc; } };
  const acs = { async ensure(userId: string, workspace: UserWorkspaceDoc) { calls.push([userId, workspace]); return sandbox; }, async release(userId: string) { calls.push(['release', userId]); } };
  const provider = createAliyunAgenticFsProvider({ userWorkspaceStore: store, acsSandbox: acs });
  assert.equal(provider.userWorkspaceStore, store); assert.equal(provider.acsSandbox, acs);
  assert.deepEqual(await provider.ensure('alice'), { userId: 'alice', sandbox, metadata: doc });
  await provider.release!('alice'); assert.deepEqual(calls, ['alice', ['alice', doc], ['release', 'alice']]);
  await assert.rejects(provider.ensure('bob'), /ownership/);
  await assert.rejects(provider.ensure('../alice'), /userId/);
  const error = new Error('storage unavailable');
  store.ensureUserWorkspace = async () => { throw error; };
  await assert.rejects(provider.ensure('alice'), e => e === error);
  store.ensureUserWorkspace = async () => doc;
  acs.ensure = async () => { throw error; };
  await assert.rejects(provider.ensure('alice'), e => e === error);
  acs.release = async () => { throw error; };
  await assert.rejects(provider.release!('alice'), e => e === error);
});

test('ACS release handles acquired runtimes idempotently without deleting durable storage', async () => {
  const killed: string[] = [];
  const acs = createAcsSandbox({ agentSharedPvName: 'agent' }, {
    async list() { return []; }, async create() { return sandbox; }, async connect() { return sandbox; },
    async kill(id) { killed.push(id); },
  }, volumes);
  await acs.ensure('alice', doc); await acs.release('bob'); assert.deepEqual(killed, []);
  await acs.release('alice'); await acs.release('alice'); assert.deepEqual(killed, ['test']);
});

test('workspace configuration defaults to local-fs and requires explicit local paths unless a provider is injected', () => {
  const minimal = { BOT_ID: env.BOT_ID, LLM_API_KEY: env.LLM_API_KEY, LLM_MODEL: env.LLM_MODEL };
  const paths = { LOCAL_AGENT_DIR: '/agent', LOCAL_WORKSPACES_ROOT_DIR: '/data' };
  const local = loadConfig({ ...minimal, ...paths });
  assert.equal(local.workspaceProvider, 'local-fs');
  assert.deepEqual(local.localWorkspace, { agentDir: '/agent', workspacesRootDir: '/data' });
  assert.equal(local.acsApiKey, undefined);
  assert.equal(local.fileSystemId, undefined);
  assert.throws(() => loadConfig(minimal), /Missing LOCAL_AGENT_DIR/);
  assert.throws(() => loadConfig({ ...minimal, LOCAL_AGENT_DIR: paths.LOCAL_AGENT_DIR }), /Missing LOCAL_WORKSPACES_ROOT_DIR/);
  assert.equal(loadConfig({ ...minimal, ...paths, WORKSPACE_PROVIDER: 'local-bwrap' }).workspaceProvider, 'local-bwrap');
  assert.throws(() => loadConfig({ ...minimal, WORKSPACE_PROVIDER: 'unknown' }), /Invalid WORKSPACE_PROVIDER/);
  assert.throws(() => loadConfig({ ...minimal, WORKSPACE_PROVIDER: 'local-bwrap' }), /Missing LOCAL_AGENT_DIR/);
  const injected = loadConfig(minimal, { workspaceProvider: custom, docStore: createMemoryDocStore() });
  assert.equal(injected.localWorkspace, undefined);
  assert.equal(injected.fileSystemId, undefined);
});

test('loadConfig defaults to OpenAI completions and strictly validates LLM_PROTOCOL', () => {
  const base = { ...env, LOCAL_AGENT_DIR: './agent', LOCAL_WORKSPACES_ROOT_DIR: './.workspaces' };
  assert.equal(loadConfig(base).llm.protocol, 'openai-completions');
  for (const protocol of ['openai-completions', 'openai-responses', 'anthropic', 'gemini']) {
    assert.equal(loadConfig({ ...base, LLM_PROTOCOL: protocol }).llm.protocol, protocol);
  }
  for (const protocol of ['', 'Gemini', ' gemini', 'gemini ', 'openai']) {
    assert.throws(() => loadConfig({ ...base, LLM_PROTOCOL: protocol }), { message: 'Invalid LLM_PROTOCOL' });
  }
});

test('resolver accepts custom provider without metadata and rejects mismatched ownership/failures', async () => {
  const config = loadConfig(env, { workspaceProvider: custom });
  let identity = '';
  const resolve = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice']), workspaceProvider: custom, hooks: ctx => { identity = ctx.userId; assert.equal(ctx.workspace, undefined); assert.equal(ctx.sandbox, sandbox); return {}; } });
  assert.match((await resolve(encodeSessionId('bot', 'alice'))).systemPrompt as string, /context/);
  assert.equal(identity, 'alice');
  const wrong = { ...custom, async ensure() { return { userId: 'bob', sandbox }; } };
  await assert.rejects(async () => createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice']), workspaceProvider: wrong })(encodeSessionId('bot', 'alice')), /ownership/);
  const failed = { ...custom, async ensure(): Promise<never> { throw new Error('provider unavailable'); } };
  await assert.rejects(async () => createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice']), workspaceProvider: failed })(encodeSessionId('bot', 'alice')), /provider unavailable/);
});

async function localFixture() {
  const dir = await mkdtemp(join(await realpath(userInfo().homedir), '.workspace-provider-'));
  const agentDir = join(dir, 'agent'), workspacesRootDir = join(dir, 'users');
  await mkdir(join(agentDir, 'skills'), { recursive: true });
  await writeFile(join(agentDir, 'SOUL.md'), 'Shared soul'); await writeFile(join(agentDir, 'AGENTS.md'), 'Shared instructions');
  return { dir, agentDir, workspacesRootDir, provider: createLocalBwrapProvider({ agentDir, workspacesRootDir }) };
}
test('local provider creates private directories, persists across release and rejects traversal/symlinks', async () => {
  const f = await localFixture();
  try {
    for (const id of ['../bob', '.', '/alice', 'a/b', 'a\\b', '']) await assert.rejects(f.provider.ensure(id), /userId/);
    const alice = await f.provider.ensure('alice'), bob = await f.provider.ensure('bob');
    assert.notEqual(alice.metadata!.workspaceDir, bob.metadata!.workspaceDir);
    await writeFile(join(f.workspacesRootDir, 'alice', 'private'), 'secret');
    await f.provider.release!('alice'); await f.provider.ensure('alice');
    assert.equal(await readFile(join(f.workspacesRootDir, 'alice', 'private'), 'utf8'), 'secret');
    await symlink(join(f.workspacesRootDir, 'alice'), join(f.workspacesRootDir, 'mallory'));
    await assert.rejects(f.provider.ensure('mallory'), /real directories/);
    assert.throws(() => createLocalBwrapProvider({ agentDir: f.agentDir, workspacesRootDir: f.agentDir }), /disjoint/);
    assert.throws(() => createLocalBwrapProvider({ agentDir: '/', workspacesRootDir: f.workspacesRootDir }), /disjoint/);
    const runtimeRoot = createLocalBwrapProvider({ agentDir: f.agentDir, workspacesRootDir: '/usr' });
    await assert.rejects(runtimeRoot.ensure('alice'), /runtime mount/);
    await assert.rejects(async () => alice.sandbox.commands.run('pwd', { cwd: '/etc' }), /cwd/);
    await f.provider.close!(); await assert.rejects(f.provider.ensure('alice'), /closed/);
  } finally { await f.provider.close!(); await rm(f.dir, { recursive: true, force: true }); }
});

let bwrapUnavailable = '';
try { execFileSync('bwrap', ['--unshare-all', '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64', '--', '/bin/true'], { stdio: 'pipe' }); }
catch (error) { bwrapUnavailable = `bubblewrap/user namespaces unavailable: ${(error as Error).message}`; }
test('local dual mount fails closed without a working namespace runtime', { skip: !bwrapUnavailable }, async () => {
  const f = await localFixture();
  try { const alice = await f.provider.ensure('alice'); await assert.rejects(async () => { const r = await alice.sandbox.commands.run('true'); if (r.exitCode !== 0) throw new Error(r.stderr); }); }
  finally { await f.provider.close!(); await rm(f.dir, { recursive: true, force: true }); }
});

test('local dual mount isolates users and agent files', { skip: bwrapUnavailable || false }, async () => {
  const f = await localFixture();
  try {
    const a = (await f.provider.ensure('alice')).sandbox, b = (await f.provider.ensure('bob')).sandbox;
    assert.equal((await a.commands.run('echo alice > /workspace/private')).exitCode, 0);
    assert.notEqual((await b.commands.run('cat /workspace/private')).exitCode, 0);
    assert.notEqual((await b.commands.run('echo bob >> /workspace/../alice/private')).exitCode, 0);
    assert.notEqual((await a.commands.run('echo evil > /agent/SOUL.md')).exitCode, 0);
    assert.notEqual((await a.commands.run(`cat '${await realpath(f.workspacesRootDir)}/bob/private'`)).exitCode, 0);
    assert.equal((await a.commands.run('test ! -e /etc/passwd && test ! -e /proc/self/environ && test -z "$ACS_API_KEY"')).exitCode, 0);
    const config = loadConfig(env, { workspaceProvider: f.provider });
    const resolved = await createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice']), workspaceProvider: f.provider })(encodeSessionId('bot', 'alice'));
    assert.match(resolved.systemPrompt as string, /Shared soul/);
    assert.match(await readFile(join(f.workspacesRootDir, 'alice', 'USER.md'), 'utf8'), /alice/);
    await assert.rejects(a.commands.run('sleep 20', { timeoutMs: 20 }), /timed out/);
    const running = a.commands.run('sleep 20'); const rejection = assert.rejects(running, /aborted/);
    await f.provider.release!('alice'); await rejection;
  } finally { await f.provider.close!(); await rm(f.dir, { recursive: true, force: true }); }
});

test('startFramework composes custom/local/Aliyun providers with real Host and no cloud storage collection for local/custom', async () => {
  const logs: unknown[][] = [];
  const logger = { debug() {}, info(...args: unknown[]) { logs.push(args); }, warn() {}, error() {} };
  const collections: string[] = [];
  const cursor = { project() { return this; }, sort() { return this; }, limit() { return this; }, async toArray() { return []; } };
  const db = { collection(name: string) { collections.push(name); return { find: () => cursor }; } };
  const patches = [
    mock.method(MongoClient.prototype, 'connect', async function(this: MongoClient) { return this; }),
    mock.method(MongoClient.prototype, 'db', () => db as unknown as Db),
    mock.method(MongoClient.prototype, 'close', async () => {}),
    mock.method(Redis.prototype, 'connect', async () => {}),
    mock.method(Redis.prototype, 'duplicate', function(this: Redis) { return this; }),
    mock.method(Redis.prototype, 'psubscribe', async () => 1),
    mock.method(Redis.prototype, 'punsubscribe', async () => 1),
    mock.method(Redis.prototype, 'disconnect', () => {}),
  ];
  const f = await localFixture();
  let closed = 0;
  const ali = createAliyunAgenticFsProvider({ userWorkspaceStore: { async ensureUserWorkspace() { return doc; } }, acsSandbox: { async ensure() { return sandbox; }, async release() {} } });
  try {
    for (const provider of [{ ...custom, async close() { closed++; } }, f.provider, ali]) {
      const config = loadConfig(env, { workspaceProvider: provider });
      const app = await startFramework(config, { authenticate: async () => {}, logger }, {}, provider);
      assert.equal(app.workspaceProvider, provider);
      const first = app.stop(); assert.equal(app.stop(), first); await first;
    }
    const config = loadConfig({ ...env, WORKSPACE_PROVIDER: 'local-bwrap', LOCAL_AGENT_DIR: f.agentDir, LOCAL_WORKSPACES_ROOT_DIR: f.workspacesRootDir });
    const app = await startFramework(config, { authenticate: async () => {} });
    assert.equal(app.workspaceProvider.name, 'local-bwrap'); await app.stop();
    assert.equal(closed, 1); assert.ok(!collections.includes('user_workspaces'));
    assert.ok(logs.some(args => args.includes('agent-runtime started')), 'Host must receive the configured logger');
  } finally { patches.forEach(p => p.mock.restore()); await f.provider.close!(); await rm(f.dir, { recursive: true, force: true }); }
});

test('startup failure closes an injected provider and preserves the original infrastructure error', async () => {
  const error = new Error('Mongo connection failed'); let closed = 0, mongoClosed = 0;
  const patches = [
    mock.method(MongoClient.prototype, 'connect', async () => { throw error; }),
    mock.method(MongoClient.prototype, 'close', async () => { mongoClosed++; }),
    mock.method(Redis.prototype, 'disconnect', () => {}),
  ];
  const provider = { ...custom, async close() { closed++; } };
  try {
    await assert.rejects(startFramework(loadConfig(env, { workspaceProvider: provider }), { authenticate: async () => {} }, {}, provider), e => e === error);
    assert.equal(closed, 1); assert.equal(mongoClosed, 1);
  } finally { patches.forEach(p => p.mock.restore()); }
});


test('ACS release attempts every tracked ID and retries only failures', async () => {
  const attempts: string[] = [];
  const failure = new Error('first sandbox kill failed'); let serial = 0, fail = true;
  const acs = createAcsSandbox({ agentSharedPvName: 'agent' }, {
    async list() { return []; }, async connect() { return sandbox; },
    async create() { return { ...sandbox, sandboxId: `sb-${++serial}` }; },
    async kill(id) { attempts.push(id); if (id === 'sb-1' && fail) throw failure; },
  }, volumes);
  await acs.ensure('alice', doc); await acs.ensure('alice', doc); await acs.ensure('alice', doc);
  await assert.rejects(acs.release('alice'), error => error instanceof AggregateError &&
    error.errors.length === 1 && error.errors[0] === failure);
  assert.deepEqual(attempts, ['sb-1', 'sb-2', 'sb-3']);
  fail = false; await acs.release('alice'); await acs.release('alice');
  assert.deepEqual(attempts, ['sb-1', 'sb-2', 'sb-3', 'sb-1']);
});

test('local provider revalidates agent/root/user symlinks and directory swaps before every command', async () => {
  for (const target of ['agent', 'root', 'workspace'] as const) {
    const f = await localFixture();
    try {
      const session = await f.provider.ensure('alice');
      const dir = target === 'agent' ? f.agentDir : target === 'root' ? f.workspacesRootDir : join(f.workspacesRootDir, 'alice');
      const saved = `${dir}-original`;
      await rename(dir, saved); await symlink(saved, dir);
      await assert.rejects(session.sandbox.commands.run('echo must-not-run'), /symlinked components/);
      await rm(dir); await mkdir(dir, { mode: 0o700 });
      await assert.rejects(session.sandbox.commands.run('echo must-not-run'), /directory replaced/);
      await rm(dir, { recursive: true }); await rename(saved, dir);
    } finally { await f.provider.close!(); await rm(f.dir, { recursive: true, force: true }); }
  }
});

test('local provider enforces 0700 and fails closed on writable paths at ensure and command time', async () => {
  const f = await localFixture();
  try {
    const session = await f.provider.ensure('alice');
    const userDir = join(f.workspacesRootDir, 'alice');
    for (const dir of [f.workspacesRootDir, userDir]) assert.equal((await stat(dir)).mode & 0o777, 0o700);
    for (const mode of [0o720, 0o702, 0o777]) {
      for (const dir of [f.agentDir, f.workspacesRootDir, userDir, f.dir]) {
        const original = (await stat(dir)).mode & 0o777;
        await chmod(dir, mode);
        await assert.rejects(f.provider.ensure('alice'), /writable workspace/);
        await assert.rejects(session.sandbox.commands.run('echo must-not-run'), /writable workspace/);
        await chmod(dir, original);
      }
    }
    for (const dir of [f.workspacesRootDir, userDir]) await chmod(dir, 0o755);
    await f.provider.ensure('alice');
    for (const dir of [f.workspacesRootDir, userDir]) assert.equal((await stat(dir)).mode & 0o777, 0o700);
    for (const dir of [f.workspacesRootDir, userDir]) await chmod(dir, 0o755);
    await session.sandbox.commands.run('true'); // Binary/namespace availability does not affect the permission checks.
    for (const dir of [f.workspacesRootDir, userDir]) assert.equal((await stat(dir)).mode & 0o777, 0o700);
  } finally { await f.provider.close!(); await rm(f.dir, { recursive: true, force: true }); }
});

test('local provider rejects symlinked ancestors at ensure and command time', async () => {
  const f = await localFixture();
  const saved = `${f.dir}-original`;
  try {
    const session = await f.provider.ensure('alice');
    await rename(f.dir, saved); await symlink(saved, f.dir);
    await assert.rejects(f.provider.ensure('alice'), /symlinked components/);
    await assert.rejects(session.sandbox.commands.run('echo must-not-run'), /symlinked components/);
  } finally { await f.provider.close!(); await rm(f.dir, { recursive: true, force: true }); await rm(saved, { recursive: true, force: true }); }
});

test('local provider rejects untrusted directory ownership', { skip: process.geteuid?.() !== 0 }, async () => {
  const f = await localFixture();
  try {
    const session = await f.provider.ensure('alice');
    const userDir = join(f.workspacesRootDir, 'alice');
    await chown(userDir, 65534, 65534);
    await assert.rejects(f.provider.ensure('alice'), /ownership/);
    await assert.rejects(session.sandbox.commands.run('echo must-not-run'), /ownership/);
  } finally { await f.provider.close!(); await rm(f.dir, { recursive: true, force: true }); }
});

test('local release cancels commands still verifying host paths before spawn', async () => {
  const f = await localFixture();
  try {
    const session = await f.provider.ensure('alice');
    const running = session.sandbox.commands.run('echo must-not-run');
    const rejected = assert.rejects(running, /aborted/);
    await f.provider.release!('alice');
    await rejected;
  } finally { await f.provider.close!(); await rm(f.dir, { recursive: true, force: true }); }
});

// Exercise startFramework's real Mongo adapter and Host, backed by the upstream
// memory store only at the database boundary (no network services or LLM needed).
for (const mode of ['automatic', 'custom', 'release-error', 'callback-error'] as const) {
  test(`startFramework releases workspace after Host lock release: ${mode}`, { timeout: 10_000 }, async () => {
    const store = createMemoryDocStore();
    const calls: string[] = [], warnings: unknown[][] = [];
    const failure = new Error(mode);
    let complete!: () => void;
    const completed = new Promise<void>(resolve => { complete = resolve; });
    const sessionId = encodeSessionId('bot', 'ou_Alice');
    await seedGroup(store, 'bot', 'ou_Alice');
    const db = { collection(name: string) { return {
      deleteMany: (filter: Parameters<DocStore['deleteMany']>[1]) => store.deleteMany(name, filter),
      insertOne: (doc: Parameters<DocStore['insertOne']>[1]) => store.insertOne(name, doc),
      async updateOne(filter: Parameters<DocStore['updateOne']>[1], update: Parameters<DocStore['updateOne']>[2], opts: Parameters<DocStore['updateOne']>[3]) {
        const result = await store.updateOne(name, filter, update, opts);
        return { ...result, upsertedCount: result.upserted ? 1 : 0 };
      },
      findOne: (filter: Parameters<DocStore['findOne']>[1], opts: Parameters<DocStore['findOne']>[2]) => store.findOne(name, filter, opts),
      findOneAndUpdate: (filter: Parameters<DocStore['findOneAndUpdate']>[1], update: Parameters<DocStore['findOneAndUpdate']>[2], opts: Parameters<DocStore['findOneAndUpdate']>[3]) => store.findOneAndUpdate(name, filter, update, opts),
      find(filter: Parameters<DocStore['find']>[1]) {
        const opts: NonNullable<Parameters<DocStore['find']>[2]> = {};
        return { project(projection: typeof opts.projection) { opts.projection = projection; return this; },
          sort(sort: typeof opts.sort) { opts.sort = sort; return this; },
          limit(limit: number) { opts.limit = limit; return this; },
          toArray: () => store.find(name, filter, opts) };
      },
    }; } };
    const patches = [
      mock.method(MongoClient.prototype, 'connect', async function(this: MongoClient) { return this; }),
      mock.method(MongoClient.prototype, 'db', () => db as unknown as Db),
      mock.method(MongoClient.prototype, 'close', async () => {}),
      mock.method(Redis.prototype, 'connect', async () => {}),
      mock.method(Redis.prototype, 'duplicate', function(this: Redis) { return this; }),
      mock.method(Redis.prototype, 'psubscribe', async () => 1),
      mock.method(Redis.prototype, 'punsubscribe', async () => 1),
      mock.method(Redis.prototype, 'publish', async function(this: Redis, channel: string, payload: string) {
        this.emit('pmessage', 'trigger:session:*', channel, payload); return 1;
      }),
      mock.method(Redis.prototype, 'subscribe', async () => 1),
      mock.method(Redis.prototype, 'unsubscribe', async () => 1),
      mock.method(Redis.prototype, 'disconnect', () => {}),
    ];
    const provider: WorkspaceProvider = { ...custom,
      async ensure(userId) { calls.push(`ensure:${userId}`); return custom.ensure(userId); },
      async release(userId) {
        const session = await store.findOne('sessions', { _id: sessionId });
        assert.ok(!session?.activeRun, 'Host must release activeRun before workspace cleanup');
        calls.push(`release:${userId}`);
        if (mode === 'release-error') throw failure;
        if (mode === 'automatic') complete();
      },
    };
    let app: Awaited<ReturnType<typeof startFramework>> | undefined;
    try {
      app = await startFramework(loadConfig(env, { workspaceProvider: provider }), {
        authenticate: async () => {},
        hooks: { afterFetch(state) { state.exit = { kind: 'skip' }; } },
        logger: { debug() {}, info() {}, error() {}, warn(...args: unknown[]) { warnings.push(args); complete(); } },
        ...(mode === 'automatic' ? {} : { async onTurnReleased(event: { sessionId: string }) {
          assert.equal(event.sessionId, sessionId); calls.push('callback');
          if (mode === 'callback-error') throw failure;
          if (mode === 'custom') complete();
        } }),
      }, {}, provider);
      await app.host.injectMessage({ sessionId, userId: 'ou_Alice', userName: 'Alice', content: 'hello' });
      await completed;
      assert.deepEqual(calls, ['ensure:ou_Alice', 'release:ou_Alice', ...(mode === 'automatic' ? [] : ['callback'])]);
      if (mode.endsWith('error')) {
        assert.equal(warnings.length, 1);
        assert.equal((warnings[0]![0] as { err: unknown }).err, failure);
        assert.match(String(warnings[0]![1]), /onTurnReleased failed/);
      } else assert.deepEqual(warnings, []);
    } finally { await app?.stop(); patches.forEach(p => p.mock.restore()); }
  });
}
