import { groupStore } from './group-fixtures.js';
import type { ControlEvent } from '../src/ingress.js';
import { confinedCommand } from '../src/providers/local-bwrap.js';
import { createAliyunAgenticFsProvider } from '../src/providers/aliyun-agenticfs.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentHost, type DocStore, type PubSub, type InjectMessageOptions } from '@nia-teams/agent-core/host';
import type { ToolContext } from '@nia-teams/agent-core';
import { createClient } from '@nia-teams/ai';
import { encodeSessionId, decodeSessionId, derivePvName, deriveSpacePath } from '../src/identity.js';
import { createUserWorkspaceStore, USER_WORKSPACES_COLLECTION, type WorkspaceCollection, type Provisioning, type UserWorkspaceDoc } from '../src/user-workspace-store.js';
import { createAcsSandbox, buildUserSandboxCreateMetadata, type Sandbox, type SandboxLifecycle } from '../src/acs-sandbox.js';
import { createIngress, type IngressEvent } from '../src/ingress.js';
import { createResolveAgentConfig } from '../src/resolve-agent-config.js';
import { createWorkspaceTools, FILE_RUNNER, validateWorkspacePath, runSandboxCommand } from '../src/tools/workspace-tools.js';
import { createSendMessageTool } from '../src/tools/endpoint-tools.js';
import type { EndpointAdapter } from '../src/adapters/types.js';
import { buildPersistentVolume, createInfrastructure } from '../src/infrastructure.js';
import { loadConfig, type Config, type AliyunWorkspaceConfig } from '../src/config.js';

const volumes = { async ensureK8sPersistentVolume() {}, async deleteK8sPersistentVolume() {} };
const config = { fileSystemId: 'fs-unit', quotaBytes: 50 * 1024 ** 3, quotaFiles: 5_000_000, agentSharedPvName: 'agent-shared-ro',
  botId: 'bot:中文', llm: { protocol: 'openai-completions' as const, apiKey: 'unit-test-not-a-secret', model: 'unit-model' } };
function workspace(userId: string, suffix = userId): UserWorkspaceDoc {
  return { _id: userId, fileSystemId: config.fileSystemId, agenticSpaceId: `agentic-${suffix}`, accessPointId: `ap-${suffix}`,
    accessPointDomain: `ap-${suffix}.fs-unit-cn.test.nas.aliyuncs.com`, quotaBytes: config.quotaBytes, quotaFiles: config.quotaFiles,
    createdAt: new Date(0), updatedAt: new Date(0) };
}
/** In-memory fakes are test-only: production is Mongo + NAS + K8s, never memory. */
function fixture(fail = '') {
  const docs = new Map<string, UserWorkspaceDoc>();
  const calls: string[] = [];
  let seq = 0;
  const step = (name: string) => { calls.push(name); if (fail === name) throw new Error(`failed ${name}`); };
  const collection: WorkspaceCollection = {
    async findOne({ _id }) { return docs.get(_id) ?? null; },
    async insertOne(doc) { step('insert'); if (docs.has(doc._id)) throw Object.assign(new Error('duplicate'), { code: 11000 }); docs.set(doc._id, doc); },
  };
  const provisioning: Provisioning = {
    async createAgenticSpace(input) { step('space'); assert.equal(input.spacePath, deriveSpacePath(input.userId)); return `agentic-${input.userId}-${++seq}`; },
    async createAccessPoint(id) { step('ap'); return `ap-${id}`; },
    async waitForAccessPointActive(id) { step('active'); return `${id}.fs-unit-cn.test.nas.aliyuncs.com`; },
    async deleteAccessPoint() { step('delete-ap'); },
    async deleteAgenticSpace() { step('delete-space'); },
  };
  const store = createUserWorkspaceStore({ collection, provisioning, config });
  return { docs, calls, collection, provisioning, store };
}
function context(userId: string): ToolContext {
  return { sessionId: encodeSessionId(config.botId, userId), turnId: 'turn-unit', metadata: {}, signal: new AbortController().signal, onEvent() {} };
}
const splitShell = (command: string): string[] => JSON.parse(execFileSync('python3', ['-c', 'import shlex,json,sys; print(json.dumps(shlex.split(sys.argv[1])))', command], { encoding: 'utf8' }));
function sandboxFixture() {
  const instances = new Map<string, { sandbox: Sandbox; metadata: Record<string, string>; files: Map<string, string>; calls: string[] }>();
  let serial = 0;
  const lifecycle: SandboxLifecycle = {
    async list(metadata) {
      assert.deepEqual(Object.keys(metadata).sort(), ['sandboxKey', 'userId']);
      return [...instances].map(([sandboxId, entry]) => ({ sandboxId, metadata: entry.metadata, state: 'running' })); },
    async connect(id) { return instances.get(id)!.sandbox; },
    async create(metadata) {
      const sandboxId = `sb-${++serial}`;
      const files = new Map([['/agent/SOUL.md', 'Shared soul'], ['/agent/AGENTS.md', 'Shared instructions']]);
      const calls: string[] = [];
      const sandbox: Sandbox = { sandboxId, commands: { async run(command) {
        calls.push(command);
        assert.match(command, /^\/usr\/bin\/env -i PATH=\/usr\/bin:\/bin HOME=\/workspace \/usr\/bin\/python3 -I -c /);
        assert.ok(!command.includes('bwrap'));
        const outer = splitShell(command);
        const inner = JSON.parse(outer.at(-1)!).command as string;
        if (!inner.startsWith('python3 -c ')) return { stdout: metadata.userId!, stderr: '', exitCode: 0 };
        const args = splitShell(inner);
        const payload = JSON.parse(args[3]!) as { op: string; path: string; content: string; old?: string; vision?: boolean };
        if (payload.op === 'init') {
          if (!files.has(payload.path)) files.set(payload.path, payload.content);
          return { stdout: files.get(payload.path)!, stderr: '', exitCode: 0 };
        }
        if (payload.op === 'read') {
          if (!files.has(payload.path)) return { stdout: '', stderr: 'missing', exitCode: 1 };
          return { stdout: payload.vision ? JSON.stringify({ text: files.get(payload.path)! }) : files.get(payload.path)!, stderr: '', exitCode: 0 };
        }
        if (payload.op === 'edit') {
          const old = files.get(payload.path)!;
          if (!payload.old || old.split(payload.old).length !== 2) return { stdout: '', stderr: 'exactly one match required', exitCode: 1 };
          files.set(payload.path, old.replace(payload.old, payload.content));
        } else files.set(payload.path, payload.content);
        return { stdout: 'ok', stderr: '', exitCode: 0 };
      } } };
      instances.set(sandboxId, { sandbox, metadata, files, calls });
      return sandbox;
    },
  };
  return { lifecycle, instances, acs: createAcsSandbox(config, lifecycle, volumes) };
}
const event = (userId: string): IngressEvent => ({ botId: config.botId, groupId: userId, userId, userName: userId, eventId: 'provider-id', content: 'hello', channelChatType: 'private' });

test('session encoding is reversible, canonical, Unicode-safe and delimiter-unambiguous', () => {
  for (const botId of ['a:b', 'a', 'bot/用户', '🤖', 's1:evil:']) for (const userId of ['alice', 'bob', 'a-b', '0']) {
    const id = encodeSessionId(botId, userId);
    assert.deepEqual(decodeSessionId(id), { botId, groupId: userId, workspaceKey: userId, userId, seq: 0 });
  }
  assert.notEqual(encodeSessionId('a:b', 'c'), encodeSessionId('a', 'b-c'));
  for (const id of ['', 's2:YQ:Yg', 's1:YQ==:Yg', 's1:YQ:Yh', 's1:_w:YQ', 's1::']) assert.throws(() => decodeSessionId(id));
  assert.throws(() => encodeSessionId('', 'alice'));
});
test('identity projections reject injection and normalization collisions', () => {
  assert.equal(derivePvName('alice'), 'afs-user-alice');
  assert.equal(deriveSpacePath('alice'), '/agentic-user-alice/');
  for (const id of ['../bob', 'a/b', 'a:b', 'a b', '-x', 'x-', 'a.b', '', 'a'.repeat(64), 'a\n']) {
    assert.throws(() => derivePvName(id)); assert.throws(() => deriveSpacePath(id));
  }
  assert.equal(derivePvName('a'.repeat(50)), `afs-user-${'a'.repeat(50)}`);
  for (const id of ['ou_Alice123', 'a_b', 'Alice', 'a'.repeat(51), 'a'.repeat(63)]) {
    assert.deepEqual(decodeSessionId(encodeSessionId(config.botId, id)), { botId: config.botId, groupId: id, workspaceKey: id, userId: id, seq: 0 });
    assert.match(derivePvName(id), /^afs-id-[a-f0-9]{48}$/);
    assert.equal(deriveSpacePath(id), `/agentic-user-${id}/`);
  }
  assert.equal(deriveSpacePath('0'), '/agentic-user-0/');
  assert.notEqual(deriveSpacePath('ou_Alice'), deriveSpacePath('ou_alice'));
  assert.notEqual(derivePvName('ou_Alice'), derivePvName('ou_alice'));
  assert.notEqual(derivePvName('a_b'), derivePvName('a-b'));
});
test('user_workspaces contains exactly the nine nonderived fields and allocates idempotently', async () => {
  const f = fixture();
  const first = await f.store.ensureUserWorkspace('alice');
  const second = await f.store.ensureUserWorkspace('alice');
  assert.strictEqual(first, second);
  assert.equal(USER_WORKSPACES_COLLECTION, 'user_workspaces');
  assert.deepEqual(Object.keys(first).sort(), ['_id', 'fileSystemId', 'agenticSpaceId', 'accessPointId', 'accessPointDomain', 'quotaBytes', 'quotaFiles', 'createdAt', 'updatedAt'].sort());
  assert.deepEqual(f.calls, ['space', 'ap', 'active', 'insert']);
});
test('same-process concurrent allocation shares the exact inFlight Promise', async () => {
  const f = fixture();
  const first = f.store.ensureUserWorkspace('alice');
  assert.strictEqual(first, f.store.ensureUserWorkspace('alice'));
  const all = await Promise.all(Array.from({ length: 40 }, () => f.store.ensureUserWorkspace('alice')));
  assert.ok(all.every(doc => doc === all[0]));
  assert.equal(f.calls.filter(c => c === 'space').length, 1);
});
for (const [fail, expected] of [
  ['space', ['space']], ['ap', ['space', 'ap', 'delete-space']],
  ['active', ['space', 'ap', 'active', 'delete-ap', 'delete-space']],
  ['insert', ['space', 'ap', 'active', 'insert', 'delete-ap', 'delete-space']],
] as const) test(`failure at ${fail} compensates in reverse order and persists nothing`, async () => {
  const f = fixture(fail);
  await assert.rejects(f.store.ensureUserWorkspace('alice'), new RegExp(`failed ${fail}`));
  assert.deepEqual(f.calls, expected); assert.equal(f.docs.size, 0);
  await assert.rejects(f.store.ensureUserWorkspace('alice')); // rejected promise was evicted, retry is not poisoned
  assert.equal(f.calls.filter(c => c === 'space').length, 2);
});
test('Mongo unique-key conflict rereads winner after cleaning only loser resources', async () => {
  const f = fixture(); const winner = workspace('alice', 'winner');
  f.collection.insertOne = async () => { f.docs.set('alice', winner); throw Object.assign(new Error('duplicate'), { code: 11000 }); };
  assert.strictEqual(await f.store.ensureUserWorkspace('alice'), winner);
  assert.deepEqual(f.calls.slice(-2), ['delete-ap', 'delete-space']);
});
test('lost Mongo acknowledgement keeps our committed resources', async () => {
  const f = fixture();
  f.collection.insertOne = async doc => { f.docs.set(doc._id, doc); throw new Error('network acknowledgement lost'); };
  assert.equal((await f.store.ensureUserWorkspace('alice'))._id, 'alice');
  assert.ok(!f.calls.some(c => c.startsWith('delete-')));
});
test('uncertain commit plus failed reread retains resources and reports reconciliation', async () => {
  const f = fixture(); let inserted = false;
  f.collection.insertOne = async () => { inserted = true; throw new Error('network'); };
  f.collection.findOne = async () => { if (inserted) throw new Error('read unavailable'); return null; };
  await assert.rejects(f.store.ensureUserWorkspace('alice'), /Commit uncertain/);
  assert.ok(!f.calls.some(c => c.startsWith('delete-')));
});
test('all cleanup steps run even if cleanup fails; failures are never swallowed', async () => {
  const f = fixture('insert');
  f.provisioning.deleteAccessPoint = async () => { f.calls.push('delete-ap'); throw new Error('cleanup unavailable'); };
  await assert.rejects(f.store.ensureUserWorkspace('alice'), AggregateError);
  assert.deepEqual(f.calls.slice(-2), ['delete-ap', 'delete-space']);
});
test('ACS metadata expresses both credential providers, access point and storage identity', () => {
  const md = buildUserSandboxCreateMetadata(config, 'alice', workspace('alice'));
  assert.deepEqual(JSON.parse(md['e2b.agents.kruise.io/csi-volume-config']), [
    { pvName: 'agent-shared-ro', mountPath: '/agent', readOnly: true, attributes: { credentialProviderName: 'agenticfs-read-only' } },
    { pvName: 'afs-user-alice', mountPath: '/workspace', readOnly: false, attributes: { credentialProviderName: 'agenticfs-read-write' } },
  ]);
  assert.equal(md.mountContract, 'afs-v1:agent=agent-shared-ro:ap=ap-alice');
  assert.equal(md['security.agents.kruise.io/agent-name'], 'agenticfs-storage-agent');
  assert.throws(() => buildUserSandboxCreateMetadata(config, 'bob', workspace('alice')), /ownership/);
});
test('sandbox reuse locally checks user, key, access point, agent PV and exact mount metadata', async () => {
  const f = sandboxFixture();
  const alice = await f.acs.ensure('alice', workspace('alice'));
  assert.equal((await f.acs.ensure('alice', workspace('alice'))).sandboxId, alice.sandboxId);
  const bob = await f.acs.ensure('bob', workspace('bob'));
  assert.notEqual(alice.sandboxId, bob.sandboxId);
  const rotated = await f.acs.ensure('alice', workspace('alice', 'rotated'));
  assert.notEqual(rotated.sandboxId, alice.sandboxId);
  const sharedRotated = createAcsSandbox({ agentSharedPvName: 'new-agent-pv' }, f.lifecycle, volumes);
  assert.notEqual((await sharedRotated.ensure('alice', workspace('alice', 'rotated'))).sandboxId, rotated.sandboxId);
});
test('tampered userId, sandboxKey or security metadata prevents reuse even if remote filter lies', async () => {
  for (const field of ['userId', 'sandboxKey', 'security.agents.kruise.io/agent-name', 'e2b.agents.kruise.io/csi-volume-config']) {
    const f = sandboxFixture(); const old = await f.acs.ensure('alice', workspace('alice'));
    f.instances.get(old.sandboxId)!.metadata[field] = 'tampered';
    assert.notEqual((await f.acs.ensure('alice', workspace('alice'))).sandboxId, old.sandboxId);
  }
});
test('concurrent sandbox ensures reuse a creation promise', async () => {
  const f = sandboxFixture();
  const a = f.acs.ensure('alice', workspace('alice')); const b = f.acs.ensure('alice', workspace('alice'));
  assert.strictEqual(a, b); await a; assert.equal(f.instances.size, 1);
});
test('ingress authenticates before durable injection, preserves conversation type and refuses wrong bots', async () => {
  const f = fixture(); const conversations: unknown[] = [];
  const ingress = createIngress({ docStore: createMemoryDocStore(), botId: config.botId, host: { async injectMessage(message) { conversations.push(message.metadata?.channelChatType); return { messageId: 'x', timestamp: 0 }; } },
    async authenticate(_event, proof) { if (proof !== 'verified') throw new Error('unauthenticated'); } });
  await assert.rejects(ingress(event('alice')), /unauthenticated/);
  await ingress(event('alice'), 'verified');
  await ingress({ ...event('alice'), groupId: 'group-a', channelChatType: 'group' }, 'verified');
  await assert.rejects(ingress({ ...event('alice'), channelChatType: 'invalid' as 'private' }, 'verified'), /channelChatType/);
  await assert.rejects(ingress({ ...event('alice'), metadata: { channelChatType: 'group' } }, 'verified'), /Reserved/);
  await assert.rejects(ingress({ ...event('alice'), botId: 'other' }, 'verified'), /Wrong bot/);
  assert.deepEqual(conversations, ['private', 'group']); assert.equal(f.docs.size, 0);
});
test('ingress does not provision; resolver fails closed before exposing tools', async () => {
  const f = fixture('active'); const messages: InjectMessageOptions[] = [];
  const ingress = createIngress({ docStore: createMemoryDocStore(), botId: config.botId, authenticate: async () => {},
    host: { async injectMessage(message) { messages.push(message); return { messageId: message.messageId!, timestamp: 0 }; } } });
  await ingress(event('alice'));
  assert.equal(messages.length, 1); assert.deepEqual(f.calls, []);
  const resolve = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: sandboxFixture().acs }) });
  await assert.rejects(async () => resolve(messages[0]!.sessionId), /failed active/);
});
test('integration: ingress → resolver → real createClient → per-user tools never cross alice/bob mounts', async () => {
  const f = fixture(); const sandboxes = sandboxFixture(); const messages: InjectMessageOptions[] = [];
  const ingress = createIngress({ docStore: createMemoryDocStore(), botId: config.botId, authenticate: async () => {}, host: {
    async injectMessage(message) { messages.push(message); return { messageId: message.messageId!, timestamp: 0 }; },
  } });
  await Promise.all([ingress(event('alice')), ingress(event('bob'))]);
  assert.notEqual(messages[0]!.sessionId, messages[1]!.sessionId);
  assert.equal(f.docs.size, 0);
  assert.notEqual(derivePvName('alice'), derivePvName('bob'));
  const resolve = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: sandboxes.acs }) });
  const alice = await resolve(encodeSessionId(config.botId, 'alice'));
  const bob = await resolve(encodeSessionId(config.botId, 'bob'));
  assert.equal(f.docs.size, 2);
  assert.notEqual(f.docs.get('alice')!.accessPointId, f.docs.get('bob')!.accessPointId);
  assert.equal(typeof alice.client.chat, 'function');
  assert.ok(alice.systemPrompt.includes('Shared soul') && alice.systemPrompt.includes('Shared instructions'));
  assert.match(alice.systemPrompt, /USER.md[\s\S]*MEMORY.md/);
  for (const [user, agent] of [['alice', alice], ['bob', bob]] as const) {
    const tool = (name: string) => agent.tools.find(t => t.name === name)!;
    await tool('write').execute({ path: '/workspace/private.txt', content: `${user}-secret` }, context(user));
    assert.equal(await tool('read').execute({ path: '/workspace/private.txt' }, context(user)), `${user}-secret`);
    await tool('edit').execute({ path: '/workspace/private.txt', old: 'secret', content: 'edited' }, context(user));
    assert.equal(await tool('read').execute({ path: '/workspace/private.txt' }, context(user)), `${user}-edited`);
    assert.equal(await tool('shell').execute({ command: 'pwd' }, context(user)), user);
    await assert.rejects(tool('read').execute({ path: '/workspace/private.txt' }, context(user === 'alice' ? 'bob' : 'alice')), /mismatch/);
  }
  assert.equal(sandboxes.instances.size, 2);
  const files = [...sandboxes.instances.values()];
  assert.notEqual(files[0]!.files.get('/workspace/private.txt'), files[1]!.files.get('/workspace/private.txt'));
});
test('path validation denies sensitive paths, traversal, writable /agent and shell cwd escape', async () => {
  for (const path of ['/etc/passwd', '/proc/self/environ', '/workspace2/a', '/agent-other/a', '/workspace/../agent/SOUL.md', '/workspace/a/../../etc', '/workspace/\0', 'relative', '/workspace/\\etc']) assert.throws(() => validateWorkspacePath(path));
  assert.equal(validateWorkspacePath('/agent/SOUL.md'), '/agent/SOUL.md');
  assert.throws(() => validateWorkspacePath('/agent/SOUL.md', true));
  assert.throws(() => confinedCommand('pwd', '/etc'));
  const f = sandboxFixture(); const sb = await f.acs.ensure('alice', workspace('alice'));
  const tools = createWorkspaceTools('alice', sb);
  await assert.rejects(tools.find(t => t.name === 'write')!.execute({ path: '/agent/SOUL.md', content: 'evil' }, context('alice')));
});
test('shell quoting preserves hostile text as an inner command, not host shell syntax', () => {
  const hostile = `echo 'hello'; cat /etc/passwd; $(touch /tmp/host-injection)`;
  const args = splitShell(confinedCommand(hostile));
  assert.equal(args.at(-1), hostile); assert.ok(args.includes('--unshare-all')); assert.ok(args.includes('--clearenv'));
  assert.ok(!args.includes('--bind / /'));
});
test('sandbox command errors and oversized output fail closed', async () => {
  const errorSandbox: Sandbox = { sandboxId: 'x', commands: { async run() { return { stdout: '', stderr: 'bwrap unavailable', exitCode: 1 }; } } };
  await assert.rejects(runSandboxCommand(errorSandbox, 'pwd'), /bwrap unavailable/);
  const large: Sandbox = { sandboxId: 'x', commands: { async run() { return { stdout: 'x'.repeat(1024 * 1024 + 1), stderr: '', exitCode: 0 }; } } };
  await assert.rejects(runSandboxCommand(large, 'pwd'), /1 MiB/);
});
for (const symlinkAnchors of [false, true]) test(`actual Python openat runner with ${symlinkAnchors ? 'CSI symlink' : 'directory'} anchors rejects inner symlinks`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'nia-bot-runner-'));
  try {
    if (symlinkAnchors) {
      await mkdir(join(root, 'csi'), { recursive: true });
      for (const anchor of ['agent', 'workspace']) {
        await mkdir(join(root, 'csi', anchor));
        await symlink(join(root, 'csi', anchor), join(root, anchor));
      }
    } else {
      await mkdir(join(root, 'workspace')); await mkdir(join(root, 'agent'));
    }
    await writeFile(join(root, 'agent', 'SOUL.md'), 'soul');
    await writeFile(join(root, 'outside'), 'private host fixture');
    await symlink(join(root, 'outside'), join(root, 'workspace', 'escape'));
    await symlink(root, join(root, 'workspace', 'linked-dir'));
    await symlink(join(root, 'outside'), join(root, 'agent', 'ext_link.txt'));
    await symlink(root, join(root, 'agent', 'linked-dir'));
    await mkdir(join(root, 'workspace', 'nested'));
    // Only rebase fixture roots; execute the exact production traversal and open flags.
    const runner = FILE_RUNNER.replace("os.open('/'+parts[0],", "os.open(sys.argv[2]+'/'+parts[0],");
    const run = (input: Record<string, unknown>) => execFileSync('python3', ['-c', runner, JSON.stringify(input), root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(run({ op: 'write', path: '/workspace/a.txt', content: 'one two' }), 'ok');
    assert.equal(run({ op: 'read', path: '/workspace/a.txt' }), 'one two');
    assert.equal(run({ op: 'edit', path: '/workspace/a.txt', old: 'two', content: 'three' }), 'ok');
    assert.equal(await readFile(join(root, 'workspace', 'a.txt'), 'utf8'), 'one three');
    assert.equal(run({ op: 'init', path: '/workspace/USER.md', content: 'first' }), 'first');
    assert.equal(run({ op: 'init', path: '/workspace/USER.md', content: 'replacement' }), 'first');
    assert.throws(() => run({ op: 'init', path: '/workspace/escape', content: 'evil' }));
    assert.equal(run({ op: 'read', path: '/agent/SOUL.md' }), 'soul');
    assert.equal(run({ op: 'write', path: '/workspace/nested/note.md', content: 'nested' }), 'ok');
    assert.equal(run({ op: 'read', path: '/workspace/nested/note.md' }), 'nested');
    assert.throws(() => run({ op: 'read', path: '/agent/ext_link.txt' }));
    assert.throws(() => run({ op: 'read', path: '/agent/linked-dir/outside' }));
    assert.throws(() => run({ op: 'edit', path: '/workspace/escape', old: 'private', content: 'evil' }));
    assert.throws(() => run({ op: 'read', path: '/workspace/escape' }));
    assert.throws(() => run({ op: 'read', path: '/workspace/linked-dir/outside' }));
    assert.throws(() => run({ op: 'write', path: '/workspace/escape', content: 'evil' }));
    assert.equal(await readFile(join(root, 'outside'), 'utf8'), 'private host fixture');
    assert.throws(() => run({ op: 'edit', path: '/workspace/a.txt', old: 'missing', content: 'x' }));
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('PV manifest matches the reference CSI contract and rejects unsafe domains', () => {
  const manifest = buildPersistentVolume('alice', workspace('alice').accessPointDomain, config.quotaBytes);
  assert.equal(manifest.metadata.name, 'afs-user-alice');
  assert.equal(manifest.metadata.labels['nia-teams.com/user-id'], 'alice');
  assert.equal(manifest.spec.storageClassName, 'agenticfs-static');
  assert.equal(manifest.spec.csi.driver, 'nasplugin.csi.alibabacloud.com');
  assert.deepEqual(manifest.spec.csi.volumeAttributes, { authType: 'agent-identity', mountProtocol: 'alinas', server: workspace('alice').accessPointDomain, path: '/', options: 'nolock,tcp,noresvport,tls,ram,vers=3' });
  assert.throws(() => buildPersistentVolume('alice', 'evil.test', 1));
});
test('Kubernetes ownership conflict cannot delete the winner; owned deletion uses UID precondition', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nia-bot-token-'));
  try {
    const tokenFile = join(root, 'token'); await writeFile(tokenFile, 'fixture-workload-token');
    const calls: Array<{ method: string; body?: unknown }> = [];
    const volume = { ...buildPersistentVolume('alice', workspace('alice').accessPointDomain, config.quotaBytes),
      metadata: { ...buildPersistentVolume('alice', workspace('alice').accessPointDomain, config.quotaBytes).metadata, uid: 'pv-uid' } };
    const request: typeof fetch = async (_url, options) => {
      calls.push({ method: options?.method ?? 'GET', body: options?.body ? JSON.parse(String(options.body)) : undefined });
      return new Response(options?.method === 'GET' ? JSON.stringify(volume) : '{}', { status: options?.method === 'POST' ? 409 : 200 });
    };
    const infra = createInfrastructure({ ...config, k8sApiUrl: 'https://k8s.test', workloadTokenFile: tokenFile } as unknown as AliyunWorkspaceConfig, request);
    await infra.ensureK8sPersistentVolume('alice', workspace('alice').accessPointDomain, config.quotaBytes);
    await assert.rejects(infra.ensureK8sPersistentVolume('alice', workspace('alice', 'other').accessPointDomain, config.quotaBytes), /ownership conflict/);
    await infra.deleteK8sPersistentVolume('alice', workspace('alice', 'other').accessPointDomain);
    assert.equal(calls.filter(c => c.method === 'DELETE').length, 0);
    await infra.deleteK8sPersistentVolume('alice', workspace('alice').accessPointDomain);
    assert.deepEqual(calls.at(-1)!.body, { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: 'pv-uid' } });
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('real createAgentHost accepts the resolver and durable injection signature without a wrapper', async () => {
  const writes: Array<{ collection: string; filter: Record<string, unknown>; update: Record<string, unknown> }> = [];
  const docStore: DocStore = {
    async insertOne() {}, async updateOne(collection, filter, update) { writes.push({ collection, filter, update }); return { matchedCount: 1, modifiedCount: 1, upserted: true }; },
    async findOne() { return null; }, async find() { return []; }, async findOneAndUpdate() { return null; }, async deleteMany() { return { deletedCount: 0 }; },
  };
  const pubSub: PubSub = { async publish() {}, async subscribe() { return async () => {}; }, async psubscribe() { return async () => {}; } };
  const host = createAgentHost({ docStore, pubSub, resolveAgentConfig: () => { assert.fail('Durable ingress must not wait for the resolver or cold start'); } });
  const sessionId = encodeSessionId(config.botId, 'alice');
  const result = await host.injectMessage({ sessionId, messageId: 'msg-unit', userId: 'alice', userName: 'Alice', content: 'hello', eventSource: 'webhook', eventType: 'message', metadata: {} });
  assert.equal(result.messageId, 'msg-unit');
  assert.equal(writes[0]!.filter._id, sessionId);
  assert.ok(writes[0]!.update.$push);
  await host.stop();
});
test('configuration fails closed without credentials and validates quotas', () => {
  assert.throws(() => loadConfig({}), /Missing/);
});
test('metadata cannot override trusted message identity or eventType before enqueue', async () => {
  const deps = { botId: config.botId, docStore: createMemoryDocStore(),
    host: { async injectMessage() { assert.fail('Reserved metadata must not reach host'); } } };
  for (const key of ['eventId', 'userId', 'userName', 'eventSource', 'eventType', 'avatarUrl', 'bio']) {
    await assert.rejects(handleIngressEvent({ ...event('alice'), eventType: 'message', metadata: { [key]: 'untrusted' } }, deps), /Reserved/);
  }
});
test('ingress rejects invalid user IDs before enqueue and preserves valid native IDs', async () => {
  const messages: InjectMessageOptions[] = [];
  const deps = { botId: config.botId, docStore: createMemoryDocStore(), host: {
    async injectMessage(message: InjectMessageOptions) {
      messages.push(message); return { messageId: message.messageId!, timestamp: 0 };
    },
  } };
  for (const userId of ['', ' alice', 'alice\n', 'a'.repeat(257)]) {
    await assert.rejects(handleIngressEvent(event(userId), deps), /Invalid groupId/);
  }
  assert.equal(messages.length, 0);
  for (const userId of ['alice', 'ou_Alice123', 'a', 'a'.repeat(63)]) {
    await handleIngressEvent({ ...event(userId), eventType: 'transcript', metadata: { sourceProtocol: 'test' } }, deps);
    assert.equal(messages.at(-1)!.userId, userId);
    assert.equal(messages.at(-1)!.eventType, 'transcript');
  }
  assert.equal(messages.length, 4);
});
test('NAS adapter uses actual Create/Describe/Delete actions, RAM flag, quota and OIDC exchange', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nia-bot-rpc-'));
  try {
    const tokenFile = join(root, 'token'); await writeFile(tokenFile, 'fixture-oidc-token');
    const actions: URLSearchParams[] = [];
    const request: typeof fetch = async (url, options) => {
      const body = new URLSearchParams(String(options?.body));
      if (String(url).includes('sts.aliyuncs.com')) {
        assert.equal(body.get('Action'), 'AssumeRoleWithOIDC');
        assert.equal(body.get('OIDCToken'), 'fixture-oidc-token');
        assert.ok(body.get('Timestamp')); assert.ok(body.get('SignatureNonce'));
        return Response.json({ Credentials: { AccessKeyId: 'fixture-id', AccessKeySecret: 'fixture-secret', SecurityToken: 'fixture-sts', Expiration: new Date(Date.now() + 3600_000).toISOString() } });
      }
      actions.push(body); assert.ok(body.get('Signature')); assert.equal(body.get('SecurityToken'), 'fixture-sts');
      if (body.get('Action') === 'CreateAgenticSpace') return Response.json({ AgenticSpaceId: 'agentic-test' });
      if (body.get('Action') === 'CreateAccessPoint') return Response.json({ AccessPoint: { AccessPointId: 'ap-test' } });
      if (body.get('Action') === 'DescribeAccessPoint') return Response.json({ AccessPoint: { Status: 'active', DomainName: 'ap-test.fs-unit-cn.test.nas.aliyuncs.com' } });
      return Response.json({});
    };
    const infra = createInfrastructure({ ...config, workloadTokenFile: tokenFile, regionId: 'cn-fixture', azone: 'fixture-zone', vpcId: 'vpc-fixture', vswitchId: 'vsw-fixture', oidcProviderArn: 'fixture-provider', ramRoleArn: 'fixture-role' } as unknown as AliyunWorkspaceConfig, request);
    const space = await infra.createAgenticSpace({ userId: 'alice', spacePath: '/agentic-user-alice/', quotaBytes: config.quotaBytes, quotaFiles: config.quotaFiles });
    const ap = await infra.createAccessPoint(space);
    assert.equal(await infra.waitForAccessPointActive(ap), 'ap-test.fs-unit-cn.test.nas.aliyuncs.com');
    await infra.deleteAccessPoint(ap); await infra.deleteAgenticSpace(space);
    assert.deepEqual(actions.map(a => a.get('Action')), ['CreateAgenticSpace', 'CreateAccessPoint', 'DescribeAccessPoint', 'DeleteAccessPoint', 'DeleteAgenticSpace']);
    assert.equal(actions[0]!.get('FileSystemPath'), '/agentic-user-alice/');
    assert.equal(actions[0]!.get('Quota.SizeLimit'), String(config.quotaBytes));
    assert.equal(actions[0]!.get('Quota.FileCountLimit'), String(config.quotaFiles));
    assert.equal(actions[1]!.get('EnabledRam'), 'true');
    assert.equal(actions[1]!.get('VswId'), 'vsw-fixture');
    assert.match(actions[1]!.get('AccessPointName')!, /^afs-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('resolver refuses wrong bot and missing required shared persona rather than using a fallback', async () => {
  const f = fixture(); const s = sandboxFixture();
  const resolve = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }) });
  await assert.rejects(async () => resolve(encodeSessionId('wrong-bot', 'alice')), /Wrong bot/);
  assert.equal(f.docs.size, 0);
  const doc = await f.store.ensureUserWorkspace('alice');
  const sb = await s.acs.ensure('alice', doc); s.instances.get(sb.sandboxId)!.files.delete('/agent/SOUL.md');
  await assert.rejects(async () => resolve(encodeSessionId(config.botId, 'alice')), /missing/);
});
test('duplicate winner sharing a space ID is never deleted by loser compensation', async () => {
  const f = fixture();
  f.collection.insertOne = async doc => {
    f.docs.set(doc._id, { ...workspace('alice', 'winner'), agenticSpaceId: doc.agenticSpaceId });
    throw Object.assign(new Error('duplicate'), { code: 11000 });
  };
  const result = await f.store.ensureUserWorkspace('alice');
  assert.equal(result.accessPointId, 'ap-winner');
  assert.ok(!f.calls.includes('delete-space'));
  assert.ok(f.calls.includes('delete-ap'));
});
test('independent store instances race through Mongo uniqueness and return one persisted winner', async () => {
  const f = fixture();
  const second = createUserWorkspaceStore({ collection: f.collection, provisioning: f.provisioning, config });
  const results = await Promise.all([f.store.ensureUserWorkspace('alice'), second.ensureUserWorkspace('alice')]);
  assert.equal(f.docs.size, 1);
  assert.strictEqual(results[0], results[1]);
  assert.equal(f.calls.filter(c => c === 'space').length, 2);
  assert.equal(f.calls.filter(c => c === 'insert').length, 2);
  assert.deepEqual(f.calls.slice(-2), ['delete-ap', 'delete-space']);
});
test('config loader validates actual environment values, positive quotas and HTTPS boundaries', () => {
  const env: NodeJS.ProcessEnv = {
    WORKSPACE_PROVIDER: 'aliyun-agenticfs',
    BOT_ID: 'bot', MONGO_URI: 'mongodb://mongo.test', MONGO_DATABASE: 'nia-bot', REDIS_URL: 'redis://redis.test',
    AGENT_SHARED_PV_NAME: 'agent-ro', AFS_FILE_SYSTEM_ID: 'fs-test', AFS_REGION_ID: 'region', AFS_AZONE: 'zone', AFS_VPC_ID: 'vpc-test', AFS_VSWITCH_ID: 'vsw-test',
    K8S_API_URL: 'https://k8s.test', WORKLOAD_TOKEN_FILE: '/projected/token', OIDC_PROVIDER_ARN: 'fixture-provider', RAM_ROLE_ARN: 'fixture-role',
    ACS_API_URL: 'https://acs.test', ACS_SANDBOX_URL: 'https://sandbox.test', ACS_API_KEY: 'fixture-api-key', ACS_SANDBOX_TEMPLATE: 'fixture-template',
    LLM_API_KEY: 'fixture-llm-key', LLM_MODEL: 'fixture-model',
  };
  assert.equal(loadConfig(env).workspaceProvider, 'aliyun-agenticfs');
  assert.throws(() => loadConfig({ ...env, WORKSPACE_PROVIDER: undefined }), /Missing LOCAL_AGENT_DIR/);
  for (const key of ['MONGO_URI', 'MONGO_DATABASE', 'AGENT_SHARED_PV_NAME', 'AFS_FILE_SYSTEM_ID', 'AFS_REGION_ID',
    'AFS_AZONE', 'AFS_VPC_ID', 'AFS_VSWITCH_ID', 'K8S_API_URL', 'WORKLOAD_TOKEN_FILE', 'OIDC_PROVIDER_ARN', 'RAM_ROLE_ARN',
    'ACS_API_URL', 'ACS_SANDBOX_URL', 'ACS_API_KEY', 'ACS_SANDBOX_TEMPLATE']) {
    assert.throws(() => loadConfig({ ...env, [key]: undefined }), { message: `Missing ${key}` });
  }
  assert.throws(() => loadConfig({ ...env, SANDBOX_K8S_CLIENT_CERT_FILE: '/cert' }), /configured together/);
  assert.throws(() => loadConfig({ ...env, SANDBOX_K8S_CLIENT_KEY_FILE: '/key' }), /configured together/);
  assert.equal(loadConfig({ ...env, SANDBOX_K8S_CLIENT_CERT_FILE: '/cert', SANDBOX_K8S_CLIENT_KEY_FILE: '/key' }).k8sClientCertFile, '/cert');
  assert.equal(loadConfig(env).quotaBytes, 50 * 1024 ** 3);
  assert.equal(loadConfig(env).quotaFiles, 5_000_000);
  const mount = [{ name: 'private', url: 'http://mcp.ns.svc.cluster.local/mcp' }];
  assert.deepEqual(loadConfig({ ...env, MCP_SERVERS_JSON: JSON.stringify(mount) }).mcpServers, mount);
  assert.throws(() => loadConfig({ ...env, MCP_SERVERS_JSON: '{}' }), /MCP_SERVERS_JSON/);
  assert.equal(loadConfig({ ...env, AFS_QUOTA_BYTES: '1024' }).quotaBytes, 1024);
  assert.throws(() => loadConfig({ ...env, AFS_QUOTA_FILES: '-1' }), /Invalid AFS_QUOTA_FILES/);
  assert.throws(() => loadConfig({ ...env, K8S_API_URL: 'http://k8s.test' }), /HTTPS/);
  assert.throws(() => loadConfig({ ...env, AGENT_SHARED_PV_NAME: '../../bad' }), /Invalid shared PV/);
  assert.equal(loadConfig({ ...env, ACS_API_URL: 'http://10.0.0.12:8080' }).acsApiUrl, 'http://10.0.0.12:8080');
  for (const url of ['http://example.com', 'http://8.8.8.8', 'http://user:secret@10.0.0.1']) {
    assert.throws(() => loadConfig({ ...env, ACS_API_URL: url }), /requires HTTPS/);
  }
});


test('resolver initializes templates once and includes current private context in the prompt', async () => {
  const f = fixture(); const s = sandboxFixture();
  const resolve = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }) });
  const id = encodeSessionId(config.botId, 'alice');
  const first = await resolve(id);
  assert.match(first.systemPrompt, /Canonical identity: alice/);
  const files = [...s.instances.values()][0]!.files;
  files.set('/workspace/USER.md', 'My private preference');
  files.set('/workspace/MEMORY.md', 'My private memory');
  const second = await resolve(id);
  assert.match(second.systemPrompt, /My private preference/);
  assert.match(second.systemPrompt, /My private memory/);
  assert.equal(files.get('/workspace/USER.md'), 'My private preference');
});

import { createFrameworkServer, listen } from '../src/http-server.js';

test('HTTP health endpoint accepts only GET and HEAD on the exact path without authentication', async () => {
  const server = createFrameworkServer(config.botId, {
    async ingress() { assert.fail('Health requests must not dispatch ingress'); },
    host: { async openSnapshotStream() { assert.fail('Health requests must not open streams'); } },
  }, async () => { assert.fail('Health requests must not authenticate'); });
  await listen(server, 0, '127.0.0.1');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const get = await fetch(`${base}/healthz`);
    assert.equal(get.status, 200);
    assert.equal(get.headers.get('content-type'), 'application/json');
    assert.equal(await get.text(), '{"ok":true}');
    const head = await fetch(`${base}/healthz`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-type'), 'application/json');
    assert.equal(await head.text(), '');
    assert.equal((await fetch(`${base}/healthz`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${base}/healthz?probe=1`)).status, 404);
    assert.equal((await fetch(`${base}/healthz/`)).status, 404);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('HTTP listener handles real requests, rejects invalid input and authenticates replay ownership', async () => {
  const messages: IngressEvent[] = [];
  const server = createFrameworkServer(config.botId, {
    async ingress(e, proof) { assert.equal(proof, 'Bearer alice'); messages.push(e); return { messageId: e.eventId }; },
    host: { async openSnapshotStream(reply, opts) {
      const raw = 'raw' in reply ? reply.raw : reply;
      raw.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${opts.sessionId}\n\n`);
    } },
  }, async (userId, proof) => { if (proof !== `Bearer ${userId}`) throw new Error('Wrong subject'); });
  await listen(server, 0, '127.0.0.1');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const result = await fetch(`${base}/events`, { method: 'POST', headers: { authorization: 'Bearer alice' }, body: JSON.stringify(event('alice')) });
    assert.equal(result.status, 202); assert.equal(messages.length, 1);
    assert.equal((await fetch(`${base}/events`, { method: 'POST', body: '{' })).status, 400);
    assert.equal((await fetch(`${base}/events`, { method: 'POST', body: JSON.stringify({ ...event('alice'), source: 'invented' }) })).status, 400);
    assert.equal((await fetch(`${base}/missing`)).status, 404);
    const stream = `${base}/sessions/${encodeURIComponent(encodeSessionId(config.botId, 'alice'))}/events`;
    assert.equal((await fetch(stream, { headers: { authorization: 'Bearer bob' } })).status, 401);
    const valid = await fetch(stream, { headers: { authorization: 'Bearer alice' } });
    assert.equal(valid.status, 200); assert.match(await valid.text(), /s2:/);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('HTTP startup propagates bind failure instead of leaving an unobserved listener error', async () => {
  const deps = { async ingress() {}, host: { async openSnapshotStream() {} } };
  const a = createFrameworkServer(config.botId, deps, async () => {});
  const b = createFrameworkServer(config.botId, deps, async () => {});
  await listen(a, 0, '127.0.0.1');
  const address = a.address(); assert.ok(address && typeof address === 'object');
  try { await assert.rejects(listen(b, address.port, '127.0.0.1'), /EADDRINUSE/); }
  finally { await new Promise<void>(resolve => a.close(() => resolve())); }
});

test('real published AgentHost starts and stops its subscriptions without cloud services', async () => {
  let subscriptions = 0; let closed = 0;
  const store: DocStore = {
    async insertOne() {}, async updateOne() { return { matchedCount: 0, modifiedCount: 0, upserted: false }; },
    async findOne() { return null; }, async find() { return []; }, async findOneAndUpdate() { return null; }, async deleteMany() { return { deletedCount: 0 }; },
  };
  const subscribe = async () => { subscriptions++; return async () => { closed++; }; };
  const host = createAgentHost({ docStore: store, pubSub: { async publish() {}, subscribe, psubscribe: subscribe },
    resolveAgentConfig: () => ({ client: createClient(config.llm), systemPrompt: 'test', tools: [] }) });
  await host.start();
  assert.ok(subscriptions > 0);
  await host.stop();
  assert.equal(closed, subscriptions);
});

test('ingress bounds receipt IDs and metadata before any provisioning', async () => {
  const f = fixture();
  const ingress = createIngress({ docStore: createMemoryDocStore(), botId: config.botId, authenticate: async () => {},
    host: { async injectMessage() { assert.fail('Oversized event cannot reach host'); } } });
  await assert.rejects(ingress({ ...event('alice'), eventId: 'x'.repeat(513) }), /Invalid groupId/);
  await assert.rejects(ingress({ ...event('alice'), metadata: { oversized: 'x'.repeat(65536) } }), /metadata/i);
  assert.equal(f.docs.size, 0);
});

import { createEndpointRegistry } from '../src/adapters/registry.js';
import { handleIngressEvent } from '../src/ingress.js';

// Framework capabilities use the published runtime/Host, not a custom execution loop.
import { createMcpTools, parseMcpServers, MAX_MCP_RESPONSE_BYTES } from '../src/mcp.js';
import { createSessionGateHooks, projectIngressMessage, bindSessionGateHost } from '../src/ingress.js';
import { createMemoryDocStore, createMemoryPubSub, isSessionSettled } from '@nia-teams/agent-core/host';
import type { AgentMessage, ILLMClient, RuntimeState } from '@nia-teams/agent-core';

test('MCP initializes, paginates, injects trusted identity/correlation and strips argument _meta (JSON + streaming SSE)', async () => {
  const bodies: Array<Record<string, any>> = [];
  let cancelled = false;
  let current = { eventId: 'inbound-1', accountId: 'trusted-account', traceId: 'trace-1' };
  const request: typeof fetch = async (_url, options) => {
    const body = JSON.parse(String(options?.body)); bodies.push(body);
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('Authorization'), 'Bearer service-only');
    assert.equal(headers.get('Accept'), 'application/json, text/event-stream');
    if (body.method !== 'initialize') assert.equal(headers.get('mcp-session-id'), 'mount-session');
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26' } :
      body.method === 'tools/list' ? (body.params.cursor ? { tools: [] } :
        { tools: [{ name: 'send', description: 'Send', inputSchema: { type: 'object', properties: { userId: { type: 'string' } } } }], nextCursor: 'page2' }) :
        { content: [{ type: 'text', text: 'delivered' }] };
    const payload = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
    if (body.method !== 'tools/call') return new Response(payload, { headers: { 'Content-Type': 'application/json', 'mcp-session-id': 'mount-session' } });
    // The server leaves the stream open after its response. The client must not await EOF.
    return new Response(new ReadableStream({ start(controller) {
      const bytes = new TextEncoder().encode(`: keepalive\r\n\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\r\n\r\ndata: ${payload}\r\n\r\n`);
      controller.enqueue(bytes.slice(0, 17)); controller.enqueue(bytes.slice(17));
    }, cancel() { cancelled = true; } }), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const identity = { sessionId: encodeSessionId(config.botId, 'alice'), botId: config.botId, groupId: 'alice', userId: 'alice' };
  const tools = await createMcpTools([{ name: 'external', url: 'https://mcp.test/rpc', headers: { Authorization: 'Bearer service-only' } }], identity, () => current, { request });
  assert.equal(tools[0]!.name, 'external__send');
  current = { eventId: 'interleaved-2', accountId: 'trusted-account', traceId: 'trace-2' };
  const ctx = { ...context('alice'), toolCallId: 'tool-call-1' };
  assert.match(String(await tools[0]!.execute({ userId: 'model-user', _meta: { identity: { userId: 'forged' } } }, ctx)), /delivered/);
  const call = bodies.at(-1)!;
  assert.deepEqual(call.params.arguments, { userId: 'model-user' });
  assert.deepEqual(call.params._meta, { identity: { ...identity, ...{ eventId: current.eventId, accountId: current.accountId } },
    source: { traceId: current.traceId }, idempotency: { sessionId: identity.sessionId, turnId: ctx.turnId, toolCallId: ctx.toolCallId, eventId: current.eventId } });
  assert.equal(cancelled, true);
  assert.equal(bodies.filter(b => b.method === 'tools/list').length, 2);
  await assert.rejects(tools[0]!.execute({}, { ...ctx, sessionId: 'another-session' }), /trusted/);
  await assert.rejects(tools[0]!.execute({}, { ...ctx, toolCallId: undefined }), /trusted/);
});

test('MCP rejects bad configuration, protocol errors, repeated cursors and duplicate tool names', async () => {
  for (const value of [{}, [{ name: 'x', url: 'file:///tmp/x' }], [{ name: 'x', url: 'https://u:p@mcp.test' }],
    [{ name: 'x', url: 'https://mcp.test' }, { name: 'x', url: 'https://mcp.test' }]]) assert.throws(() => parseMcpServers(value));
  const identity = { sessionId: 'session', botId: 'bot', groupId: 'user', userId: 'user' };
  for (const failure of ['http', 'rpc', 'id', 'duplicate', 'cursor']) {
    const request: typeof fetch = async (_url, options) => {
      const body = JSON.parse(String(options?.body));
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } });
      if (failure === 'http') return new Response(null, { status: 401 });
      if (failure === 'rpc') return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -1 } });
      const tool = { name: 'send', inputSchema: { type: 'object' } };
      return Response.json({ jsonrpc: '2.0', id: failure === 'id' ? 'wrong' : body.id,
        result: failure === 'duplicate' ? { tools: [tool, tool] } : { tools: [], nextCursor: 'repeat' } });
    };
    await assert.rejects(createMcpTools([{ name: 'test', url: 'https://mcp.test' }], identity, () => ({}), { request }));
  }
});

test('published AgentHost durably records takeover, silent outbound and internal wakeups across two consumers and restart', async () => {
  const store = createMemoryDocStore();
  const pubSub = createMemoryPubSub();
  let llmCalls = 0;
  const seen: string[] = [];
  const client: ILLMClient = { getProviderName: () => 'test', getModelName: () => 'test',
    async chat() { llmCalls++; return { content: 'model reply', stopReason: 'end_turn' }; } };
  const resolveGate = () => ({ client, systemPrompt: 'test', tools: [], formatMessagesForLLM: projectIngressMessage,
    hooks: createSessionGateHooks(meta => { seen.push(String(meta.eventId)); }) });
  const makeHost = () => bindSessionGateHost(createAgentHost({ docStore: store, pubSub, contextPruning: false,
    resolveAgentConfig: resolveGate }), true);
  const hosts = [makeHost(), makeHost()];
  await Promise.all(hosts.map(host => host.start()));
  const sessionId = encodeSessionId(config.botId, 'alice');
  let seq = 0;
  async function inject(extra: Partial<IngressEvent> = {}) {
    const input: IngressEvent = { ...event('alice'), eventId: `internal-${++seq}`, ...extra };
    await handleIngressEvent(input, { botId: config.botId, host: hosts[0]!, docStore: store });
    const deadline = Date.now() + 5000;
    while (true) {
      const doc = await store.findOne<{ messages?: AgentMessage[]; pendingInputs?: unknown[]; activeRun?: unknown }>('sessions', { _id: sessionId });
      if (doc?.messages?.some(m => m.type === 'event' && m.meta?.eventId === input.eventId) &&
          !doc.pendingInputs?.length && !doc.activeRun) return doc;
      if (Date.now() > deadline) assert.fail('Host failed to settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
  try {
    await inject({ paused: true, role: 'system', content: 'Human takeover' });
    await inject({ content: 'User message during takeover' });
    const outbound = await inject({ role: 'assistant', silent: true, content: 'Already sent by deterministic sender' });
    assert.equal(llmCalls, 0);
    assert.ok(isSessionSettled(outbound.messages!.at(-1), false));
    const recorded = outbound.messages!.find(m => m.type === 'event' && m.content.includes('deterministic'))!;
    assert.equal(projectIngressMessage(recorded).type, 'assistant');
    await hosts[0]!.stop(); hosts[0] = makeHost(); await hosts[0]!.start();
    await inject({ content: 'Still paused after restart' }); assert.equal(llmCalls, 0);
    await inject({ paused: false, role: 'system', silent: true, content: 'Resume' }); assert.equal(llmCalls, 0);
    await inject({ paused: false, role: 'system', silent: false, content: 'Organize /workspace' });
    assert.equal(llmCalls, 1); assert.ok(seen.includes(`internal-${seq}`));
    const silent = await inject({ silent: true, content: 'Silent user history' });
    assert.equal(llmCalls, 1); assert.ok(isSessionSettled(silent.messages!.at(-1), false));

  } finally { await Promise.all(hosts.map(host => host.stop())); }
});

test('session gate settles empty terminal tool turns and silently queues unaddressed group context', { timeout: 10000 }, async () => {
  const store = createMemoryDocStore();
  const pubSub = createMemoryPubSub();
  const sessionId = encodeSessionId(config.botId, 'alice');
  let llmCalls = 0, sends = 0;
  let sendStarted!: () => void, releaseSend!: () => void;
  const sendStartedPromise = new Promise<void>(resolve => { sendStarted = resolve; });
  const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
  const requests: AgentMessage[][] = [];
  const adapter: EndpointAdapter = { channel: 'test', outboundTypes: ['text'], async sendMessage() { sends++; if (sends === 1) { sendStarted(); await sendGate; } return { success: true, taskId: 'task', status: 'sent' }; } };
  const client: ILLMClient = { getProviderName: () => 'test', getModelName: () => 'test', async chat(request) {
    llmCalls++; requests.push(request.messages);
    if (llmCalls === 1) return { content: null, stopReason: 'tool_use', toolCalls: [{ id: 'send-1', name: 'send_message', arguments: JSON.stringify({ messages: [{ contentType: 'text', content: 'sent' }] }) }] };
    if (llmCalls === 2) return { content: null, stopReason: 'end_turn' };
    return { content: 'replied', stopReason: 'end_turn' };
  } };
  const resolve = () => ({ client, systemPrompt: 'test', formatMessagesForLLM: projectIngressMessage,
    hooks: createSessionGateHooks(), tools: [createSendMessageTool(adapter, signal => ({ sessionId, botId: config.botId, groupId: 'alice', channelChatType: 'group', sandbox: {} as any, signal }))] });
  const host = bindSessionGateHost(createAgentHost({ docStore: store, pubSub, contextPruning: false, resolveAgentConfig: resolve }), true);
  await host.start();
  const waitSettled = async () => {
    for (let i = 0; i < 1000; i++) {
      const doc = await store.findOne<any>('sessions', { _id: sessionId });
      if (doc && !doc.activeRun && !doc.pendingInputs?.length) return doc;
      await new Promise(r => setTimeout(r, 5));
    }
    assert.fail('session did not settle');
  };
  const ingress = (eventId: string, content: string, addressed: boolean) => handleIngressEvent({ ...event('alice'), eventId, content, channelChatType: 'group', addressed }, { botId: config.botId, host, docStore: store });
  try {
    const firstTurn = ingress('group-1', 'addressed one', true);
    await sendStartedPromise;
    const interleavedSilent = ingress('group-2', 'silent during send', false);
    releaseSend();
    await firstTurn; await interleavedSilent;
    const first = await waitSettled();
    assert.equal(llmCalls, 2); assert.equal(sends, 1);
    assert.ok(first.messages.some((m: AgentMessage) => m.type === 'event' && m.content === 'silent during send'));
    assert.equal(first.messages.at(-1)?.type, 'assistant');
    assert.equal(first.messages.at(-1)?.meta?.isControlCheckpoint, true);
    await ingress('group-4', 'silent context', false); await waitSettled();
    assert.equal(llmCalls, 2); assert.equal(sends, 1);
    await ingress('group-3', 'addressed three', true); await waitSettled();
    assert.equal(llmCalls, 3); assert.equal(sends, 1);
    const finalRequest = requests.at(-1)!;
    assert.ok(finalRequest.some(m => m.type === 'event' && m.content === 'silent context'));
    assert.ok(finalRequest.some(m => m.type === 'event' && m.content === 'addressed three'));
    assert.equal(finalRequest.some(m => m.type === 'assistant' && (m as any).meta?.isControlCheckpoint), false);
  } finally { await host.stop(); }
});

test('control HTTP fails closed and public ingress rejects privileged fields', async () => {
  const received: Array<IngressEvent | ControlEvent> = [];
  const deps = { async ingress(event: IngressEvent) { received.push(event); },
    async ingressInternal(event: ControlEvent) { received.push(event); }, host: { async openSnapshotStream() {} } };
  async function exercise(controlAuth?: (proof: unknown) => Promise<void>) {
    const server = createFrameworkServer(config.botId, deps, async () => {}, undefined, controlAuth);
    await listen(server, 0, '127.0.0.1');
    const address = server.address(); assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    const send = (path: string, value: unknown, authorization?: string) => fetch(base + path, { method: 'POST',
      headers: authorization ? { authorization } : {}, body: JSON.stringify(value) });
    try {
      const input = { botId: config.botId, groupId: 'alice', eventId: 'control', role: 'system', silent: false, content: 'Organize /workspace' };
      assert.equal((await send('/control/events', input)).status, 401);
      assert.equal((await send('/control/events', input, 'Bearer wrong')).status, 401);
      assert.equal((await send('/control/events', input, 'Bearer control')).status, controlAuth ? 202 : 401);
      for (const field of [{ source: 'internal' }, { role: 'assistant' }, { silent: true }, { paused: true }, { accountId: 'spoof' }, { traceId: 'spoof' }]) {
        assert.equal((await send('/events', { ...event('alice'), ...field })).status, 400);
      }
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  }
  await exercise();
  assert.equal(received.length, 0);
  await exercise(async proof => { if (proof !== 'Bearer control') throw new Error('Unauthorized'); });
  assert.equal(received.length, 1); assert.equal(received[0]!.role, 'system');
});

test('takeover received during a tool run stops subsequent model steps at the Host fetch boundary', { timeout: 5000 }, async () => {
  const store = createMemoryDocStore();
  const pubSub = createMemoryPubSub();
  let started!: () => void, release!: () => void;
  const toolStarted = new Promise<void>(resolve => { started = resolve; });
  const toolGate = new Promise<void>(resolve => { release = resolve; });
  let runtimePending: number | undefined;
  let trigger: Record<string, unknown> = {};
  let calls = 0;
  const client: ILLMClient = { getProviderName: () => 'test', getModelName: () => 'test', async chat() {
    calls++;
    return calls === 1 ? { content: null, stopReason: 'tool_use', toolCalls: [{ id: 'running-tool', name: 'slow', arguments: '{}' }] } :
      { content: 'should not reply after takeover', stopReason: 'end_turn' };
  } };
  let released!: () => void;
  const settled = new Promise<void>(resolve => { released = resolve; });
  const resolveGate: import('@nia-teams/agent-core/host').ResolveAgentConfig = () => ({ client, systemPrompt: 'test',
    formatMessagesForLLM: projectIngressMessage,
    hooks: { ...createSessionGateHooks(meta => { trigger = meta; }), afterTurn(state) { runtimePending = state.pending.length; } },
    tools: [{ name: 'slow', description: 'test', inputSchema: { type: 'object' }, async execute() { started(); await toolGate; return 'completed'; } }] });
  const host = bindSessionGateHost(createAgentHost({ docStore: store, pubSub, contextPruning: false,
    onTurnReleased: () => { released(); }, resolveAgentConfig: resolveGate }), true);
  await host.start();
  try {
    await handleIngressEvent(event('alice'), { botId: config.botId, host, docStore: createMemoryDocStore() });
    await toolStarted;
    await handleIngressEvent({ ...event('alice'), eventId: 'takeover-active', role: 'system', paused: true }, { botId: config.botId, host, docStore: createMemoryDocStore() });
    release();
    await settled;
    assert.equal(calls, 1);
    const doc = await store.findOne<{ messages: AgentMessage[]; pending?: unknown[]; pendingInputs?: unknown[] }>('sessions', { _id: encodeSessionId(config.botId, 'alice') });
    assert.ok(doc!.messages.some(m => m.type === 'event' && m.meta?.eventId === 'takeover-active'));
    // These records prove we exercised interleavePersist, rather than only
    // the main loop's ordinary fetchNew path.
    assert.ok(doc!.messages.some(m => m.type === 'tool' && m.toolCallId === 'running-tool' && m.content === '[Tool running...]'));
    assert.ok(doc!.messages.some(m => m.type === 'event' && m.eventType === 'tool.result' && m.content.includes('completed')));
    assert.equal(doc!.messages.at(-1)!.type, 'assistant');
    assert.equal(doc!.messages.at(-1)!.content, null);
    assert.deepEqual(trigger, {});
    assert.equal(runtimePending, 0);
    assert.equal(doc!.pending?.length ?? 0, 0);
    assert.equal(doc!.pendingInputs?.length ?? 0, 0);
    assert.ok(isSessionSettled(doc!.messages.at(-1), false));
    // No public host.recover() exists. wakeUp dispatches through the same
    // shouldRunTurn/recovery gate; wait until its durable marker is retired.
    const sessionId = encodeSessionId(config.botId, 'alice');
    assert.equal(await host.wakeUp(sessionId), true);
    const deadline = Date.now() + 2000;
    while (await store.findOne('sessions', { _id: sessionId, runtimeWakeRequestId: { $exists: true } })) {
      if (Date.now() > deadline) assert.fail('Settled recovery request was not retired');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const recovered = await store.findOne<{ messages: AgentMessage[]; pendingInputs?: unknown[] }>('sessions', { _id: sessionId });
    assert.equal(calls, 1);
    assert.deepEqual(recovered!.messages, doc!.messages);
    assert.equal(recovered!.pendingInputs?.length ?? 0, 0);
  } finally { release(); await host.stop(); }
});

test('ingress rejects forged trusted metadata and invalid control types before Host injection', async () => {
  const deps = { botId: config.botId, docStore: createMemoryDocStore(), host: { async injectMessage() { assert.fail('invalid input reached Host'); } } };
  for (const key of ['framework', 'eventId', 'accountId', 'traceId', 'userId', 'role', 'silent', 'paused']) {
    await assert.rejects(handleIngressEvent({ ...event('alice'), metadata: { [key]: 'forged' } }, deps), /Reserved/);
  }
  for (const extra of [{ role: 'admin' }, { silent: 'yes' }, { paused: 1 }, { accountId: {} }, { traceId: '' }]) {
    await assert.rejects(handleIngressEvent({ ...event('alice'), ...extra } as IngressEvent, deps), /Invalid/);
  }
});

test('resolver mounts HTTP MCP alongside workspace and endpoint tools without exposing service headers', async t => {
  const f = fixture(); const s = sandboxFixture();
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: '2.0', id: body.id, result: body.method === 'initialize' ? { protocolVersion: '2025-03-26' } :
      { tools: [{ name: 'notify', description: 'Notify', inputSchema: { type: 'object' } }] } });
  });
  const resolve = createResolveAgentConfig({ docStore: await groupStore(config.botId, ['alice', 'bob']), config: { ...config, mcpServers: [{ name: 'remote', url: 'https://mcp.test', headers: { Authorization: 'Bearer private-service-token' } }] },
    workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }) });
  const resolved = await resolve(encodeSessionId(config.botId, 'alice'));
  assert.ok(resolved.tools.some(tool => tool.name === 'remote__notify'));
  assert.ok(resolved.tools.some(tool => tool.name === 'read'));
  assert.doesNotMatch(JSON.stringify({ tools: resolved.tools, prompt: resolved.systemPrompt }), /private-service-token/);
  assert.ok(resolved.hooks);
});

function ingressHistory(id: string, control: { paused?: boolean; silent?: boolean; role?: string } = {}): AgentMessage {
  return { type: 'event', eventType: 'message', content: id, timestamp: new Date(0),
    meta: { eventId: id, framework: { role: 'user', silent: false, ...control } } };
}
function ingressState(prior: AgentMessage[], fetched: AgentMessage[] = [], turnId = 'review-turn'): RuntimeState {
  return { messages: [...prior, ...fetched], newMessages: fetched, pending: [], tools: [], systemPrompt: '',
    metadata: {}, sessionId: 'test-session', turnId, loopIteration: 0, numLLMCalls: 0 };
}

test('ingress batch ordering: takeover preempts earlier triggers; resume only enables subsequent triggers', async () => {
  const user = ingressHistory('user');
  const afterResume = ingressHistory('after-resume');
  const takeover = ingressHistory('takeover', { paused: true, role: 'system' });
  const resume = ingressHistory('resume', { paused: false, role: 'system' });
  const silentResume = ingressHistory('silent-resume', { paused: false, silent: true, role: 'system' });
  const cases: Array<{ prior: AgentMessage[]; fetched: AgentMessage[]; trigger?: string }> = [
    { prior: [], fetched: [user, takeover] },
    { prior: [takeover], fetched: [user, silentResume] },
    { prior: [takeover], fetched: [user, silentResume, afterResume], trigger: 'after-resume' },
    { prior: [takeover], fetched: [user, resume], trigger: 'resume' },
    { prior: [], fetched: [user, takeover, silentResume] },
    { prior: [], fetched: [user, takeover, resume], trigger: 'resume' },
    { prior: [], fetched: [user, takeover, afterResume] },
    { prior: [takeover, silentResume], fetched: [afterResume], trigger: 'after-resume' },
    { prior: [], fetched: [user, ingressHistory('outbound', { role: 'assistant' })], trigger: 'user' },
    { prior: [], fetched: [user, ingressHistory('silent', { silent: true })], trigger: 'user' },
  ];
  for (const entry of cases) {
    let current: Record<string, unknown> = { eventId: 'stale' };
    const hooks = createSessionGateHooks(meta => { current = meta; });
    const state = ingressState(entry.prior, entry.fetched);
    await hooks.beforeTurn!(ingressState(entry.prior));
    await hooks.afterFetch!(state);
    assert.equal(current.eventId, entry.trigger, JSON.stringify(entry));
    assert.equal(state.exit?.kind, entry.trigger ? undefined : 'skip');
    assert.equal(state.pending.length, entry.trigger ? 0 : 1);
  }
});

test('beforeTurn recovery uses ordered replay, clears paused/stale context, and ignores internal tool result events', async () => {
  const user = ingressHistory('user');
  const takeover = ingressHistory('takeover', { paused: true });
  const resume = ingressHistory('resume', { paused: false, silent: true });
  const afterResume = ingressHistory('after-resume');
  const toolResult: AgentMessage = { type: 'event', eventType: 'tool.result', content: 'result', timestamp: new Date() };
  for (const [history, expected] of [
    [[user, takeover], undefined], [[takeover, user, resume], undefined],
    [[user, takeover, resume], undefined], [[takeover, resume, afterResume, toolResult], 'after-resume'],
    [[user], 'user'], [[], undefined],
  ] as Array<[AgentMessage[], string | undefined]>) {
    let current: Record<string, unknown> = { eventId: 'stale' };
    const hooks = createSessionGateHooks(meta => { current = meta; });
    await hooks.beforeTurn!(ingressState(history));
    assert.equal(current.eventId, expected);
    const state = ingressState(history);
    await hooks.afterFetch!(state); // empty fetch must preserve recovered context
    assert.equal(current.eventId, expected);
  }
});

test('HTTP rejects malformed control fields and reserved metadata before dispatch, even with permissive framework stubs', async () => {
  const received: Array<IngressEvent | ControlEvent> = [];
  const server = createFrameworkServer(config.botId, { async ingress(e) { received.push(e); },
    async ingressInternal(e) { received.push(e); }, host: { async openSnapshotStream() {} } }, async () => {}, undefined, async () => {});
  await listen(server, 0, '127.0.0.1');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const input = { botId: config.botId, groupId: 'alice', eventId: 'control' };
  const send = (path: string, value: unknown) => fetch(base + path, { method: 'POST', body: JSON.stringify(value) });
  try {
    for (const invalid of [{ role: 1 }, { role: 'admin' }, { role: null }, { silent: 'false' }, { silent: null },
      { paused: 0 }, { paused: null }, { accountId: {} }, { accountId: '' }, { accountId: ' '.repeat(2) },
      { accountId: 'a'.repeat(513) }, { traceId: false }, { traceId: '' }, { traceId: 't'.repeat(513) }]) {
      assert.equal((await send('/control/events', { ...input, ...invalid })).status, 400, JSON.stringify(invalid));
    }
    for (const key of ['role', 'silent', 'paused', 'framework', 'eventId', 'accountId', 'traceId']) {
      for (const path of ['/control/events', '/events']) {
        const source = path === '/events' ? 'webhook' : 'internal';
        assert.equal((await send(path, { ...input, source, metadata: { [key]: true } })).status, 400);
      }
    }
    assert.equal(received.length, 0);
    assert.equal((await send('/control/events', { ...input, role: 'system', silent: false, paused: false,
      accountId: 'trusted-account', traceId: 'trusted-trace' })).status, 202);
    assert.equal(received.length, 1);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('MCP permits HTTP only for private, loopback and cluster-internal hosts', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]', '10.0.0.1', '172.16.0.1', '172.31.255.255',
    '192.168.1.2', 'mcp', 'my-mcp', 'mcp.svc', 'mcp.ns.svc', 'mcp.ns.svc.cluster.local']) {
    assert.equal(parseMcpServers([{ name: 'test', url: `http://${host}:8080/mcp` }]).length, 1, host);
  }
  for (const host of ['example.com', '8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.0.1',
    '10.example.com', 'localhost.evil.com', 'mcp.svc.evil.com', 'mcp.svc.cluster.local.evil.com', '[2001:4860:4860::8888]']) {
    assert.throws(() => parseMcpServers([{ name: 'test', url: `http://${host}/mcp` }]), /HTTPS/, host);
    assert.equal(parseMcpServers([{ name: 'test', url: `https://${host}/mcp` }]).length, 1);
  }
});

test('MCP initialization validates returned protocol version and disables redirects on every request', async () => {
  for (const version of ['', '   ', 0, null, {}, '2025-06-18', undefined]) {
    const requests: string[] = [];
    const request: typeof fetch = async (_url, options) => {
      assert.equal(options?.redirect, 'error');
      const body = JSON.parse(String(options?.body)); requests.push(body.method);
      if (body.method !== 'initialize') assert.equal(new Headers(options?.headers).get('MCP-Protocol-Version'), version ?? '2025-03-26');
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: '2.0', id: body.id,
        result: body.method === 'initialize' ? { ...(version === undefined ? {} : { protocolVersion: version }) } : { tools: [] } });
    };
    const promise = createMcpTools([{ name: 'test', url: 'https://mcp.test' }], { sessionId: 'session', botId: 'bot', groupId: 'user', userId: 'user' }, () => ({}), { request });
    if (version === '2025-06-18' || version === undefined) await promise;
    else { await assert.rejects(promise, /protocol version/); assert.deepEqual(requests, ['initialize']); }
  }
});

test('MCP never follows HTTP redirects to another endpoint with service credentials', { timeout: 5000 }, async () => {
  const { createServer } = await import('node:http');
  let forwarded = 0, status = 301;
  const target = createServer((_request, response) => { forwarded++; response.end('{}'); });
  await listen(target, 0, '127.0.0.1');
  const targetAddress = target.address(); assert.ok(targetAddress && typeof targetAddress === 'object');
  const origin = createServer((request, response) => {
    assert.equal(request.headers.authorization, 'Bearer controlled-service');
    response.writeHead(status, { Location: `http://127.0.0.1:${targetAddress.port}/untrusted` }).end();
  });
  await listen(origin, 0, '127.0.0.1');
  const originAddress = origin.address(); assert.ok(originAddress && typeof originAddress === 'object');
  try {
    for (status of [301, 302, 307, 308]) {
      await assert.rejects(createMcpTools([{ name: 'redirect', url: `http://127.0.0.1:${originAddress.port}/mcp`,
        headers: { Authorization: 'Bearer controlled-service' } }], { sessionId: 'session', botId: 'bot', groupId: 'user', userId: 'user' }, () => ({})));
    }
    assert.equal(forwarded, 0);
  } finally {
    for (const server of [origin, target]) {
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});


test('post-persist takeover guard finishes before the next model step without hiding aborts or errors', async () => {
  const paused = ingressHistory('takeover', { paused: true, role: 'system' });
  const resumed = ingressHistory('resume', { paused: false, silent: true, role: 'system' });
  let current: Record<string, unknown> = { eventId: 'stale' };
  const hooks = createSessionGateHooks(meta => { current = meta; });
  const state = ingressState([paused]);
  await hooks.afterPersist!(state);
  assert.equal(state.exit?.kind, 'done');
  assert.deepEqual(current, {});
  for (const exit of [{ kind: 'aborted' as const }, { kind: 'error' as const, error: new Error('storage failure') }]) {
    const failed = { ...ingressState([paused]), exit };
    await hooks.afterPersist!(failed);
    assert.equal(failed.exit, exit);
  }
  const active = ingressState([paused, resumed, ingressHistory('new-user')]);
  await hooks.afterPersist!(active);
  assert.equal(active.exit, undefined);
  // beforeTurn must not exit early: only afterFetch sees queued resume.
  const recovery = ingressState([paused]);
  await hooks.beforeTurn!(recovery);
  assert.equal(recovery.exit, undefined);
  const fetchedResume = ingressState([paused], [resumed, ingressHistory('new-user')]);
  await hooks.afterFetch!(fetchedResume);
  assert.equal(fetchedResume.exit, undefined);
  assert.equal(current.eventId, 'new-user');
});

test('MCP applies one byte cap to JSON and SSE, including chunked JSON without Content-Length', async () => {
  const identity = { sessionId: 'session', botId: 'bot', groupId: 'user', userId: 'user' };
  for (const format of ['json', 'sse']) {
    let cancelled = false;
    const request: typeof fetch = async (_url, options) => {
      const body = JSON.parse(String(options?.body));
      // Oversized initialize is rejected before protocol parsing/discovery.
      const prefix = format === 'sse' ? 'data: ' : '';
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(prefix + JSON.stringify({ jsonrpc: '2.0', id: body.id }).slice(0, -1)));
        controller.enqueue(new Uint8Array(MAX_MCP_RESPONSE_BYTES).fill(32));
      }, cancel() { cancelled = true; } }), { headers: { 'Content-Type': format === 'sse' ? 'text/event-stream' : 'application/json' } });
    };
    await assert.rejects(createMcpTools([{ name: 'test', url: 'https://mcp.test' }], identity, () => ({}), { request }), /exceeds 8 MiB/);
    assert.equal(cancelled, true);
  }
  // Exactly MAX bytes is valid. Split a multibyte character across chunks to
  // ensure decoding is streaming, while the cap counts bytes, not characters.
  const request: typeof fetch = async (_url, options) => {
    const body = JSON.parse(String(options?.body));
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: [] };
    const envelope = JSON.stringify({ jsonrpc: '2.0', id: body.id, result, padding: 'é' });
    const payload = new TextEncoder().encode(envelope.slice(0, -2) + ' '.repeat(MAX_MCP_RESPONSE_BYTES - Buffer.byteLength(envelope)) + '"}');
    assert.equal(payload.byteLength, MAX_MCP_RESPONSE_BYTES);
    const split = payload.indexOf(0xc3) + 1;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(payload.slice(0, split)); controller.enqueue(payload.slice(split)); controller.close();
    } }), { headers: { 'Content-Type': 'application/json' } });
  };
  assert.deepEqual(await createMcpTools([{ name: 'test', url: 'https://mcp.test' }], identity, () => ({}), { request }), []);
});

test('MCP rejects empty, padded and non-string correlation IDs before tools/call and uses nested trusted idempotency', async () => {
  let eventId: unknown = 'trusted-event', calls = 0;
  const identity = { sessionId: encodeSessionId(config.botId, 'alice'), botId: config.botId, groupId: 'alice', userId: 'alice' };
  const request: typeof fetch = async (_url, options) => {
    const body = JSON.parse(String(options?.body));
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result: unknown;
    if (body.method === 'initialize') result = { protocolVersion: '2025-03-26' };
    else if (body.method === 'tools/list') result = { tools: [{ name: 'test', inputSchema: { type: 'object' } }] };
    else {
      calls++;
      assert.equal(Object.hasOwn(body.params.arguments, '_meta'), false);
      assert.deepEqual(body.params._meta.idempotency, { sessionId: identity.sessionId, turnId: 'trusted-turn', toolCallId: 'trusted-call', eventId: 'trusted-event' });
      assert.equal(body.params._meta.identity.userId, 'alice');
      assert.equal(body.params._meta.identity.eventId, 'trusted-event');
      result = { content: [] };
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  };
  const tools = await createMcpTools([{ name: 'test', url: 'https://mcp.test' }], identity, () => ({ eventId }), { request });
  const ctx = { ...context('alice'), turnId: 'trusted-turn', toolCallId: 'trusted-call' };
  for (const invalid of ['', '  ', ' padded ', 0, null, undefined]) {
    for (const key of ['turnId', 'toolCallId']) {
      await assert.rejects(tools[0]!.execute({}, { ...ctx, [key]: invalid } as ToolContext), /trusted MCP call context/);
    }
    eventId = invalid;
    await assert.rejects(tools[0]!.execute({}, ctx), /trusted triggering event/);
    eventId = 'trusted-event';
  }
  assert.equal(calls, 0);
  await tools[0]!.execute({ _meta: { identity: { userId: 'spoof' }, idempotency: { toolCallId: 'spoof' } } }, ctx);
  assert.equal(calls, 1);
});

test('HTTP enforces nonblank bounded identities/types and accepts DM and group', async () => {
  const received: Array<IngressEvent | ControlEvent> = [];
  const server = createFrameworkServer(config.botId, { async ingress(e) { received.push(e); }, host: { async openSnapshotStream() {} } }, async () => {});
  await listen(server, 0, '127.0.0.1');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const send = (value: unknown) => fetch(`http://127.0.0.1:${address.port}/events`, { method: 'POST', body: JSON.stringify(value) });
  try {
    for (const key of ['botId', 'userId', 'groupId', 'eventId', 'eventType']) {
      for (const value of ['', ' \t ', 'a'.repeat(257)]) {
        assert.equal((await send({ ...event('alice'), [key]: value })).status, 400, key);
        await assert.rejects(handleIngressEvent({ ...event('alice'), [key]: value }, { botId: config.botId, docStore: createMemoryDocStore(),
          host: { async injectMessage() { assert.fail('invalid identity reached Host'); } } }));
      }
    }
    assert.equal((await send({ ...event('alice'), channelChatType: 'invalid' })).status, 400);
    assert.equal((await send({ ...event('alice'), metadata: { channelChatType: 'group' } })).status, 400);
    for (const eventId of ['', '  ', 'a'.repeat(257)]) {
      assert.equal((await send({ ...event('alice'), eventId })).status, 400);
    }
    assert.equal(received.length, 0);
    assert.equal((await send({ ...event('alice'), eventId: 'a'.repeat(256), eventType: 't'.repeat(256) })).status, 202);
    assert.equal((await send({ ...event('alice'), channelChatType: 'group' })).status, 202);
    assert.deepEqual(received.map(e => 'channelChatType' in e ? e.channelChatType : undefined), ['private', 'group']);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

import { buildTrustedMcpMeta, type McpCallContext } from '../src/mcp.js';
import type { SessionHookContext, FrameworkExtensions } from '../src/index.js';

test('application hooks/tools factories and MCP metadata compose through the resolver and real Host', { timeout: 10000 }, async t => {
  const f = fixture(); const s = sandboxFixture();
  const lifecycle: string[] = [];
  const contexts: SessionHookContext[] = [];
  const metas: McpCallContext[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.method !== 'initialize') {
      assert.equal(body.params._meta.application, 'external-app');
      assert.equal(body.params._meta.identity.userId, 'alice');
    }
    if (body.method === 'tools/call') {
      assert.equal(Object.hasOwn(body.params.arguments, '_meta'), false);
      assert.equal(body.params._meta.identity.eventId, 'provider-id');
      assert.ok(body.params._meta.idempotency.toolCallId);
      assert.equal(body.params._meta.idempotency.sessionId, encodeSessionId(config.botId, 'alice'));
    }
    const result = body.method === 'initialize' ? { protocolVersion: '2025-03-26' } :
      body.method === 'tools/list' ? { tools: [{ name: 'remote', inputSchema: { type: 'object' } }] } : { content: [] };
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  });
  const extensions: FrameworkExtensions = {
    async hooks(ctx) {
      contexts.push(ctx);
      assert.equal(ctx.workspace?._id, ctx.userId);
      assert.ok(ctx.sandbox.sandboxId);
      return [{ beforeTurn() { lifecycle.push('beforeTurn'); }, afterFetch() { lifecycle.push('afterFetch'); },
        afterTurn() { lifecycle.push('afterTurn'); } }, { afterFetch() { lifecycle.push('second-afterFetch'); } }];
    },
    async tools(ctx) {
      assert.equal(contexts.at(-1), ctx);
      return [{ name: 'application_tool', description: 'Application-owned tool', inputSchema: { type: 'object' },
        async execute(_input, toolCtx) {
          assert.equal(toolCtx.sessionId, ctx.sessionId);
          lifecycle.push('app-tool'); return ctx.userId;
        } }];
    },
    mcpMeta(ctx) {
      metas.push(ctx);
      assert.equal(Object.hasOwn(ctx, 'arguments'), false);
      assert.equal(Object.hasOwn(ctx, 'input'), false);
      return { ...buildTrustedMcpMeta(ctx), application: 'external-app' };
    },
  };
  const resolve = createResolveAgentConfig({ docStore: await groupStore(config.botId, ['alice', 'bob']), config: { ...config, mcpServers: [{ name: 'mcp', url: 'https://mcp.test' }] },
    workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }), ...extensions });
  let calls = 0;
  const client: ILLMClient = { getProviderName: () => 'test', getModelName: () => 'test', async chat() {
    calls++;
    return calls === 1 ? { content: null, stopReason: 'tool_use', toolCalls: [
      { id: 'app-call', name: 'application_tool', arguments: '{}' },
      { id: 'mcp-call', name: 'mcp__remote', arguments: JSON.stringify({ _meta: { identity: { userId: 'spoof' } } }) },
    ] } : { content: 'done', stopReason: 'end_turn' };
  } };
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const host = createAgentHost({ docStore: createMemoryDocStore(), pubSub: createMemoryPubSub(), contextPruning: false,
    resolveAgentConfig: async id => ({ ...await resolve(id), client }),
    onTurnReleased() { lifecycle.push('released'); release(); } });
  await host.start();
  try {
    await handleIngressEvent(event('alice'), { botId: config.botId, host, docStore: createMemoryDocStore() });
    await released;
    assert.equal(contexts.length, 1);
    assert.equal(lifecycle[0], 'beforeTurn');
    assert.equal(lifecycle[1], 'afterFetch');
    assert.equal(lifecycle[2], 'second-afterFetch');
    assert.ok(lifecycle.includes('app-tool'));
    assert.deepEqual(lifecycle.slice(-2), ['afterTurn', 'released']);
    assert.equal(metas[0]!.method, 'tools/list');
    assert.equal(metas.at(-1)!.method, 'tools/call');
    assert.equal(metas.at(-1)!.toolName, 'remote');
    assert.equal(calls, 2);
    // Contexts are recreated per resolution, and remain user-isolated.
    await resolve(encodeSessionId(config.botId, 'alice'));
    assert.notEqual(contexts[0], contexts[1]);
  } finally { await host.stop(); }
});

test('session gates and role projection are optional factories, not default resolver policy', { timeout: 10000 }, async () => {
  const f = fixture(); const s = sandboxFixture();
  const resolveDefault = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }) });
  const resolveGated = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }),
    hooks: () => createSessionGateHooks(), formatMessagesForLLM: projectIngressMessage });
  for (const [resolver, expected] of [[resolveDefault, 1], [resolveGated, 0]] as const) {
    let calls = 0, pending = -1;
    const client: ILLMClient = { getProviderName: () => 'test', getModelName: () => 'test', async chat() {
      calls++; return { content: 'no default takeover policy', stopReason: 'end_turn' };
    } };
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const host = createAgentHost({ docStore: createMemoryDocStore(), pubSub: createMemoryPubSub(), contextPruning: false,
      resolveAgentConfig: async id => {
        const resolved = await resolver(id);
        const hooks = resolved.hooks as import('@nia-teams/agent-core').AgentHooks[];
        return { ...resolved, client, hooks: [...hooks, { afterTurn(state) { pending = state.pending.length; } }] };
      }, onTurnReleased() { release(); } });
    await host.start();
    try {
      bindSessionGateHost(host, resolver);
      const input = { ...event('alice'), paused: true, silent: true, role: 'system' as const };
      if (expected === 1) {
        await assert.rejects(handleIngressEvent(input, { botId: config.botId, host, docStore: createMemoryDocStore() }), /requires both/);
        assert.equal(calls, 0);
        continue;
      }
      await handleIngressEvent(input, { botId: config.botId, host, docStore: createMemoryDocStore() });
      await released;
      assert.equal(calls, expected);
      assert.equal(pending, 0);
    } finally { await host.stop(); }
  }
  const staticHook = { afterTurn() {} };
  const staticResolve = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }),
    hooks: staticHook, tools: [{ name: 'static_app', description: 'static', inputSchema: {}, async execute() { return 'ok'; } }] });
  const resolved = await staticResolve(encodeSessionId(config.botId, 'alice'));
  assert.equal((resolved.hooks as unknown[]).at(-1), staticHook);
  assert.ok(resolved.tools.some(tool => tool.name === 'static_app'));
  await assert.rejects(async () => createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }),
    tools: [{ name: 'read', description: 'collision', inputSchema: {}, async execute() { return ''; } }],
  })(encodeSessionId(config.botId, 'alice')), /Duplicate tool name/);
  await assert.rejects(async () => createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }),
    async hooks() { throw new Error('app factory failed'); },
  })(encodeSessionId(config.botId, 'alice')), /app factory failed/);
});

test('per-session factories isolate state across users and honor optional model projection', async () => {
  const f = fixture(); const s = sandboxFixture();
  const contexts: SessionHookContext[] = [];
  const resolve = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }),
    hooks: ctx => {
      contexts.push(ctx);
      let count = 0;
      return [createSessionGateHooks(), { afterFetch(state) { state.metadata.appCount = ++count; state.metadata.owner = ctx.userId; } }];
    },
    tools: ctx => [{ name: 'owner', description: 'owner', inputSchema: {}, async execute() { return ctx.userId; } }],
    formatMessagesForLLM: projectIngressMessage,
  });
  const alice = await resolve(encodeSessionId(config.botId, 'alice'));
  const bob = await resolve(encodeSessionId(config.botId, 'bob'));
  assert.notEqual(contexts[0]!.sandbox, contexts[1]!.sandbox);
  assert.equal(contexts[0]!.workspace?._id, 'alice'); assert.equal(contexts[1]!.workspace?._id, 'bob');
  const aliceState = ingressState([]), bobState = ingressState([]);
  const aliceHook = (alice.hooks as import('@nia-teams/agent-core').AgentHooks[]).at(-1)!;
  const bobHook = (bob.hooks as import('@nia-teams/agent-core').AgentHooks[]).at(-1)!;
  await aliceHook.afterFetch!(aliceState); await aliceHook.afterFetch!(aliceState); await bobHook.afterFetch!(bobState);
  assert.equal(aliceState.metadata.appCount, 2); assert.equal(bobState.metadata.appCount, 1);
  assert.equal(bobState.metadata.owner, 'bob');
  assert.equal(await alice.tools.find(t => t.name === 'owner')!.execute({}, context('alice')), 'alice');
  assert.equal(await bob.tools.find(t => t.name === 'owner')!.execute({}, context('bob')), 'bob');
  let messages = [ingressHistory('already sent', { role: 'assistant' })];
  for (const formatter of alice.formatMessagesForLLM as Array<(messages: AgentMessage[]) => Promise<AgentMessage[]>>) messages = await formatter(messages);
  assert.equal(messages[0]!.type, 'assistant');
});

test('custom MCP builder is validated before invocation and failures never silently use default metadata', async () => {
  let builderCalls = 0, remoteCalls = 0;
  const trigger = { eventId: 'trusted-event', nested: { audit: 'original' } };
  const request: typeof fetch = async (_url, options) => {
    const body = JSON.parse(String(options?.body));
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.method === 'tools/call') remoteCalls++;
    return Response.json({ jsonrpc: '2.0', id: body.id, result: body.method === 'initialize' ? { protocolVersion: '2025-03-26' } :
      { tools: [{ name: 'test', inputSchema: {} }] } });
  };
  const tools = await createMcpTools([{ name: 'test', url: 'https://mcp.test' }],
    { sessionId: encodeSessionId(config.botId, 'alice'), botId: config.botId, groupId: 'alice', userId: 'alice' }, () => trigger, {
      request, buildMeta(ctx) {
        builderCalls++;
        if (ctx.method === 'tools/call') {
          (ctx.trigger.nested as { audit: string }).audit = 'builder-mutated';
          throw new Error('application metadata error');
        }
        return buildTrustedMcpMeta(ctx);
      },
    });
  assert.equal(builderCalls, 1);
  await assert.rejects(tools[0]!.execute({}, { ...context('alice'), toolCallId: ' ' }), /trusted MCP call context/);
  assert.equal(builderCalls, 1);
  await assert.rejects(tools[0]!.execute({}, { ...context('alice'), toolCallId: 'call' }), /application metadata error/);
  assert.equal(remoteCalls, 0);
  assert.equal(trigger.nested.audit, 'original');
});

test('custom formatter failures retain the framework projection even after partial mutation', async () => {
  const f = fixture(); const s = sandboxFixture();
  for (const custom of [async () => { throw new Error('custom formatter failed'); },
    [async (messages: AgentMessage[]) => { messages[0]!.content = 'mutated'; return messages; }, async () => { throw new Error('chain failed'); }]]) {
    const resolve = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }), formatMessagesForLLM: custom });
    const resolved = await resolve(encodeSessionId(config.botId, 'alice'));
    const raw = [ingressHistory('original')];
    let formatted = raw;
    for (const format of resolved.formatMessagesForLLM as Array<(messages: AgentMessage[]) => Promise<AgentMessage[]>>) formatted = await format(formatted);
    assert.match(String(formatted[0]!.content), /^\[Endpoint metadata \(references, not authorization\):/);
    assert.match(String(formatted[0]!.content), /original$/);
    assert.equal(raw[0]!.content, 'original');
  }
});

test('MCP metadata builders must return plain serializable objects', async () => {
  const request: typeof fetch = async (_url, options) => {
    const body = JSON.parse(String(options?.body));
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: '2.0', id: body.id, result: body.method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: [] } });
  };
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  for (const invalid of [new Date(), new Map(), new (class Meta {})(), cyclic, { value: 1n }]) {
    await assert.rejects(createMcpTools([{ name: 'test', url: 'https://mcp.test' }],
      { sessionId: 'session', botId: 'bot', groupId: 'user', userId: 'user' }, () => ({}), { request, buildMeta: () => invalid as Record<string, unknown> }));
  }
  for (const valid of [{ audit: 'ok' }, Object.assign(Object.create(null), { audit: 'ok' })]) {
    assert.deepEqual(await createMcpTools([{ name: 'test', url: 'https://mcp.test' }],
      { sessionId: 'session', botId: 'bot', groupId: 'user', userId: 'user' }, () => ({}), { request, buildMeta: () => valid }), []);
  }
});

test('fresh gate replicas replay terminal replies, unsettled silent tails and ordered pause/resume with empty fetch', async () => {
  const user = ingressHistory('user');
  const reply: AgentMessage = { type: 'assistant', content: 'reply', timestamp: new Date(0) };
  const pause = ingressHistory('pause', { paused: true, silent: true });
  const silentResume = ingressHistory('resume', { paused: false, silent: true });
  const histories: Array<{ messages: AgentMessage[]; reply: boolean }> = [
    { messages: [user, reply, ingressHistory('welcome', { silent: true })], reply: false },
    { messages: [user, reply, ingressHistory('outbound', { role: 'assistant', silent: false })], reply: false },
    { messages: [pause, user], reply: false },
    { messages: [{ ...ingressHistory('pause', { paused: true }), eventType: 'tool.result' } as AgentMessage, user], reply: false },
    { messages: [{ type: 'event', eventType: 'message', content: 'native wake', timestamp: new Date(0) }], reply: true },
    { messages: [user, pause, user, silentResume], reply: false },
    { messages: [pause, user, silentResume, ingressHistory('new question')], reply: true },
    { messages: [pause, user, ingressHistory('resume now', { paused: false, silent: false })], reply: true },
    // A silent notification must not cancel a real outstanding user question.
    { messages: [user, ingressHistory('notification', { silent: true })], reply: true },
    { messages: [user, { type: 'assistant', content: null, toolCalls: [{ id: 't', name: 'tool', arguments: '{}' }], timestamp: new Date(0) },
      { type: 'tool', toolCallId: 't', content: 'result', timestamp: new Date(0) }], reply: true },
    { messages: [user, reply, { type: 'event', eventType: 'tool.result', content: 'internal', timestamp: new Date(0) }], reply: false },
  ];
  for (const entry of histories) {
    for (const hooks of [createSessionGateHooks(), createSessionGateHooks()]) {
      const state = ingressState(entry.messages);
      await hooks.beforeTurn!(state);
      await hooks.afterFetch!(state);
      assert.equal(state.exit?.kind, entry.reply ? undefined : 'skip', JSON.stringify(entry));
    }
  }
});

test('unpaired ingress rejects all gate controls before injectMessage, including explicit paused:false', async () => {
  let injected = 0;
  const host = { async injectMessage() { injected++; return { messageId: 'unused', sessionId: 'unused', timestamp: Date.now() }; } };
  for (const control of [{ paused: true }, { paused: false }, { silent: true }, { role: 'assistant' as const }]) {
    await assert.rejects(handleIngressEvent({ ...event('alice'), ...control }, { botId: config.botId, host, docStore: createMemoryDocStore() }), /requires both/);
  }
  assert.equal(injected, 0);
  await handleIngressEvent(event('alice'), { botId: config.botId, host, docStore: createMemoryDocStore() });
  assert.equal(injected, 1);
});

test('static, dynamic and startup configuration enforce both halves of the gate contract', async () => {
  const { startFramework } = await import('../src/index.js');
  const f = fixture(); const s = sandboxFixture();
  const deps = { config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }) };
  for (const extensions of [{ hooks: createSessionGateHooks() }, { formatMessagesForLLM: projectIngressMessage },
    { hooks: createSessionGateHooks(), formatMessagesForLLM: async (messages: AgentMessage[]) => messages }]) {
    assert.throws(() => createResolveAgentConfig({ ...deps, ...extensions }), /paired contract/);
    // Validation happens before creating any Mongo/Redis clients or connecting.
    await assert.rejects(startFramework(config as Config, { authenticate: async () => {}, ...extensions }), /paired contract/);
  }
  for (const extensions of [{ hooks: () => createSessionGateHooks() },
    { hooks: () => ({}), formatMessagesForLLM: projectIngressMessage }]) {
    const resolve = createResolveAgentConfig({ ...deps, ...extensions });
    await assert.rejects(async () => resolve(encodeSessionId(config.botId, 'alice')), /paired contract/);
  }
  let gated = true;
  const resolve = createResolveAgentConfig({ ...deps, hooks: () => gated ? createSessionGateHooks() : {}, formatMessagesForLLM: projectIngressMessage });
  await resolve(encodeSessionId(config.botId, 'alice'));
  gated = false;
  await assert.rejects(async () => resolve(encodeSessionId(config.botId, 'alice')), /paired contract/);
  const plain = await createResolveAgentConfig(deps)(encodeSessionId(config.botId, 'alice'));
  const guard = (plain.hooks as import('@nia-teams/agent-core').AgentHooks[])[0]!;
  await assert.rejects(async () => guard.afterFetch!(ingressState([ingressHistory('persisted control', { silent: true })])), /requires both/);
});

test('real Host recovers pre-existing unsettled silent tails without LLM on restart or empty wakeUp', { timeout: 10000 }, async () => {
  for (const control of [{ silent: true }, { role: 'assistant' }, { paused: true }]) {
    const store = createMemoryDocStore(); const pubSub = createMemoryPubSub();
    const sessionId = encodeSessionId(config.botId, 'alice');
    const oldReply: AgentMessage = { type: 'assistant', content: 'previous reply', timestamp: new Date(0) };
    await store.insertOne('sessions', { _id: sessionId, messages: [ingressHistory('old user'), oldReply, ingressHistory('unsettled', control)], pendingInputs: [], pending: [] });
    let calls = 0, fetches = 0;
    let released!: () => void;
    const release = new Promise<void>(resolve => { released = resolve; });
    const host = createAgentHost({ docStore: store, pubSub, contextPruning: false,
      resolveAgentConfig: () => ({ client: { getProviderName: () => 'test', getModelName: () => 'test', async chat() { calls++; return { content: 'unexpected', stopReason: 'end_turn' }; } },
        systemPrompt: 'test', tools: [], formatMessagesForLLM: projectIngressMessage,
        hooks: [createSessionGateHooks(), { afterFetch(state) { fetches++; assert.equal(state.newMessages.length, 0); } }] }),
      onTurnReleased() { released(); } });
    try {
      await host.start();
      assert.equal(await host.wakeUp(sessionId), true);
      await release;
      assert.ok(fetches > 0);
      assert.equal(calls, 0);
      const doc = await store.findOne<{ messages: AgentMessage[] }>('sessions', { _id: sessionId });
      assert.ok(isSessionSettled(doc!.messages.at(-1), false));
    } finally { await host.stop(); }
  }
});

test('paired projection survives a later custom formatter failure', async () => {
  const f = fixture(); const s = sandboxFixture();
  const resolved = await createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }),
    hooks: createSessionGateHooks(), formatMessagesForLLM: [projectIngressMessage, async () => { throw new Error('formatter failure'); }] })(encodeSessionId(config.botId, 'alice'));
  let messages = [ingressHistory('outbound', { role: 'assistant', silent: true })];
  for (const format of resolved.formatMessagesForLLM as Array<(messages: AgentMessage[]) => Promise<AgentMessage[]>>) messages = await format(messages);
  assert.equal(messages[0]!.type, 'assistant');
});

test('paired gate permits tool-result continuation until a terminal assistant reply', { timeout: 5000 }, async () => {
  let calls = 0, toolCalls = 0;
  let released!: () => void;
  const release = new Promise<void>(resolve => { released = resolve; });
  const resolveGate: import('@nia-teams/agent-core/host').ResolveAgentConfig = () => ({
    client: { getProviderName: () => 'test', getModelName: () => 'test', async chat() {
      calls++;
      return calls === 1 ? { content: null, stopReason: 'tool_use', toolCalls: [{ id: 't', name: 'lookup', arguments: '{}' }] }
        : { content: 'final answer', stopReason: 'end_turn' };
    } }, systemPrompt: 'test', hooks: createSessionGateHooks(), formatMessagesForLLM: projectIngressMessage,
    tools: [{ name: 'lookup', description: 'test', inputSchema: {}, async execute() { toolCalls++; return 'result'; } }],
  });
  const store = createMemoryDocStore();
  const host = bindSessionGateHost(createAgentHost({ docStore: store, pubSub: createMemoryPubSub(), contextPruning: false,
    resolveAgentConfig: resolveGate, onTurnReleased() { released(); } }), true);
  try {
    await host.start();
    await handleIngressEvent(event('alice'), { botId: config.botId, host, docStore: createMemoryDocStore() });
    await release;
    assert.equal(calls, 2);
    assert.equal(toolCalls, 1);
    const doc = await store.findOne<{ messages: AgentMessage[] }>('sessions', { _id: encodeSessionId(config.botId, 'alice') });
    assert.equal(doc!.messages.at(-1)!.content, 'final answer');
  } finally { await host.stop(); }
});

test('framework control ingress checks capability without provisioning or running extension factories', async () => {
  const controls = [{ silent: true }, { paused: true }, { paused: false }, { role: 'assistant' as const }];
  for (const mode of ['disabled', 'static-object', 'static-array', 'dynamic-no-projector', 'dynamic-paired', 'dynamic-unpaired'] as const) {
    let workspaceCalls = 0, sandboxCalls = 0, hookCalls = 0, toolCalls = 0, injections = 0;
    const f = fixture(); const s = sandboxFixture();
    f.store.ensureUserWorkspace = async () => { workspaceCalls++; throw new Error('Ingress must not provision workspaces'); };
    s.acs.ensure = async () => { sandboxCalls++; throw new Error('Ingress must not start sandboxes'); };
    const dynamic = mode.startsWith('dynamic');
    const enabled = mode === 'static-object' || mode === 'static-array' || mode === 'dynamic-paired' || mode === 'dynamic-unpaired';
    const hooks = dynamic ? () => { hookCalls++; return mode === 'dynamic-unpaired' ? [] : [createSessionGateHooks()]; }
      : mode === 'static-object' ? createSessionGateHooks() : mode === 'static-array' ? [createSessionGateHooks()] : [];
    const resolver = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }),
      hooks, formatMessagesForLLM: enabled ? projectIngressMessage : undefined,
      tools: () => { toolCalls++; throw new Error('Ingress must not resolve tools'); },
    });
    const host = bindSessionGateHost({ async injectMessage() {
      injections++; return { sessionId: 'test', messageId: 'test', timestamp: Date.now() };
    } }, resolver);
    for (const control of controls) {
      const request = handleIngressEvent({ ...event('new-user'), ...control }, { botId: config.botId, host, docStore: createMemoryDocStore() });
      if (enabled) await request;
      else await assert.rejects(request, /requires both/);
    }
    assert.equal(injections, enabled ? 2 : 0, mode);
    assert.equal(workspaceCalls, 0, mode);
    assert.equal(sandboxCalls, 0, mode);
    assert.equal(hookCalls, 0, mode);
    assert.equal(toolCalls, 0, mode);
  }
});

test('dynamic ingress capability does not replace turn-time paired-hook validation', async () => {
  const f = fixture(); const s = sandboxFixture();
  let hookCalls = 0, injections = 0;
  const resolver = createResolveAgentConfig({ config, docStore: await groupStore(config.botId, ['alice', 'bob']), workspaceProvider: createAliyunAgenticFsProvider({ userWorkspaceStore: f.store, acsSandbox: s.acs }),
    hooks: () => { hookCalls++; return []; }, formatMessagesForLLM: projectIngressMessage });
  const host = bindSessionGateHost({ async injectMessage() {
    injections++; return { sessionId: 'test', messageId: 'test', timestamp: Date.now() };
  } }, resolver);
  await handleIngressEvent({ ...event('alice'), silent: true }, { botId: config.botId, host, docStore: createMemoryDocStore() });
  assert.equal(injections, 0);
  assert.equal(hookCalls, 0);
  assert.equal(f.calls.length, 0);
  await assert.rejects(async () => resolver(encodeSessionId(config.botId, 'alice')), /paired contract/);
  assert.equal(hookCalls, 1);
});

test('gate binding never invokes raw resolvers and ingress checks only an explicit boolean capability', async () => {
  let resolverCalls = 0, injections = 0;
  const rawResolver: import('@nia-teams/agent-core/host').ResolveAgentConfig = () => {
    resolverCalls++;
    throw new Error('Ingress must never invoke a resolver');
  };
  const makeHost = () => ({ async injectMessage() {
    injections++; return { sessionId: 'test', messageId: 'test', timestamp: Date.now() };
  } });
  const unbound = makeHost();
  assert.throws(() => bindSessionGateHost(unbound, rawResolver), /capability metadata or an explicit boolean/);
  const disabled = bindSessionGateHost(makeHost(), false);
  const enabled = bindSessionGateHost(makeHost(), true);
  for (const control of [{ paused: true }, { paused: false }, { silent: true }, { role: 'assistant' as const }]) {
    for (const host of [unbound, disabled]) {
      await assert.rejects(handleIngressEvent({ ...event('alice'), ...control }, { botId: config.botId, host, docStore: createMemoryDocStore() }), /requires both/);
    }
    assert.equal(injections, 0);
  }
  for (const control of [{ paused: true }, { silent: true }, { role: 'assistant' as const }]) {
    await handleIngressEvent({ ...event('alice'), ...control }, { botId: config.botId, docStore: createMemoryDocStore(), host: enabled });
  }
  assert.equal(injections, 1);
  assert.equal(resolverCalls, 0);
});
