import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAcsSandbox, type SandboxLifecycle, type PersistentVolumeProjection } from '../src/acs-sandbox.js';
import { createUserWorkspaceStore, type UserWorkspaceDoc } from '../src/user-workspace-store.js';
import { createAliyunAgenticFsProvider } from '../src/providers/aliyun-agenticfs.js';
import { buildPersistentVolume, createInfrastructure } from '../src/infrastructure.js';
import type { AliyunWorkspaceConfig } from '../src/config.js';

const doc: UserWorkspaceDoc = { _id: 'alice', fileSystemId: 'fs', agenticSpaceId: 'space', accessPointId: 'ap',
  accessPointDomain: 'ap.fs.nas.aliyuncs.com', quotaBytes: 42, quotaFiles: 10, createdAt: new Date(0), updatedAt: new Date(0) };
function fixture() {
  const calls: string[] = [];
  const remote = new Map<string, { sandboxId: string; metadata: Record<string, string>; state?: string }>();
  let serial = 0;
  const raw = (sandboxId: string) => ({ sandboxId, commands: { async run() { return { stdout: '', stderr: '', exitCode: 0 }; } } });
  const lifecycle: SandboxLifecycle = {
    async list() { calls.push('list'); return [...remote.values()]; },
    async create(metadata) { calls.push('create'); const sandboxId = `sb-${++serial}`; remote.set(sandboxId, { sandboxId, metadata }); return raw(sandboxId); },
    async connect(id) { calls.push('connect'); return raw(id); },
    async kill(id) { calls.push(`kill:${id}`); remote.delete(id); },
  };
  const volumes: PersistentVolumeProjection = {
    async ensureK8sPersistentVolume(userId, domain, quota) { assert.equal(userId, 'alice'); assert.equal(domain, doc.accessPointDomain); assert.equal(quota, doc.quotaBytes); calls.push('pv'); },
    async deleteK8sPersistentVolume() { calls.push('delete-pv'); },
  };
  return { calls, remote, lifecycle, volumes, acs: () => createAcsSandbox({ agentSharedPvName: 'agent' }, lifecycle, volumes) };
}

test('existing durable record wakes, reconnects, releases and reprojects without cloud allocation', async () => {
  const f = fixture();
  const store = createUserWorkspaceStore({ collection: { async findOne() { return doc; }, async insertOne() { assert.fail('no insert'); } },
    provisioning: { async createAgenticSpace() { assert.fail('no cloud calls'); }, async createAccessPoint() { assert.fail(); },
      async waitForAccessPointActive() { assert.fail(); }, async deleteAccessPoint() { assert.fail(); }, async deleteAgenticSpace() { assert.fail(); } }, config: doc });
  const provider = createAliyunAgenticFsProvider({ userWorkspaceStore: store, acsSandbox: f.acs() });
  const first = await provider.ensure('alice');
  assert.equal((await provider.ensure('alice')).sandbox.sandboxId, first.sandbox.sandboxId);
  await provider.release!('alice');
  assert.deepEqual(f.calls, ['pv', 'list', 'create', 'pv', 'list', 'connect', 'list', 'kill:sb-1', 'list', 'delete-pv']);
  assert.strictEqual(await store.ensureUserWorkspace('alice'), doc);
  assert.notEqual((await provider.ensure('alice')).sandbox.sandboxId, first.sandbox.sandboxId);
});

test('release discovers all owned runtimes after restart, ignores other users and works after external GC', async () => {
  const f = fixture(); const acs = f.acs();
  await acs.ensure('alice', doc);
  f.remote.set('second', { sandboxId: 'second', metadata: { userId: 'alice', sandboxKey: 'nia-bot-user-alice' }, state: 'paused' });
  f.remote.set('bob', { sandboxId: 'bob', metadata: { userId: 'bob', sandboxKey: 'nia-bot-user-bob' } });
  await f.acs().release('alice');
  assert.deepEqual([...f.remote.keys()], ['bob']);
  assert.equal(f.calls.at(-1), 'delete-pv');
  await f.acs().release('alice'); assert.equal(f.calls.at(-1), 'delete-pv');
});

for (const mode of ['no-reference', 'ambiguous-create', 'list-fails', 'cleanup-fails'] as const) {
  test(`failed startup cleanup: ${mode}`, async () => {
    const f = fixture(); const originalCreate = f.lifecycle.create;
    f.lifecycle.create = async metadata => {
      if (mode === 'ambiguous-create') await originalCreate(metadata);
      if (mode === 'list-fails') f.lifecycle.list = async () => { throw new Error('list unavailable'); };
      throw new Error('create failed');
    };
    if (mode === 'cleanup-fails') f.volumes.deleteK8sPersistentVolume = async () => { throw new Error('cleanup failed'); };
    await assert.rejects(f.acs().ensure('alice', doc), mode === 'list-fails' || mode === 'cleanup-fails' ? AggregateError : /create failed/);
    assert.equal(f.calls.includes('delete-pv'), mode === 'no-reference');
  });
}

test('failed connect preserves PV while any remote sandbox remains', async () => {
  const f = fixture(); await f.acs().ensure('alice', doc);
  f.lifecycle.connect = async () => { throw new Error('connect failed'); };
  await assert.rejects(f.acs().ensure('alice', doc), /connect failed/);
  assert.ok(!f.calls.includes('delete-pv'));
});

for (const mode of ['kill-fails', 'still-running', 'list-fails', 'delete-fails'] as const) {
  test(`release fails closed and is retryable: ${mode}`, async () => {
    const f = fixture(); const acs = f.acs(); await acs.ensure('alice', doc);
    const kill = f.lifecycle.kill!, list = f.lifecycle.list, del = f.volumes.deleteK8sPersistentVolume;
    if (mode === 'kill-fails') f.lifecycle.kill = async () => { throw new Error('kill failed'); };
    if (mode === 'still-running') f.lifecycle.kill = async () => {};
    if (mode === 'list-fails') f.lifecycle.list = async () => { throw new Error('list failed'); };
    if (mode === 'delete-fails') f.volumes.deleteK8sPersistentVolume = async () => { throw new Error('delete failed'); };
    await assert.rejects(acs.release('alice'));
    assert.ok(!f.calls.includes('delete-pv'));
    f.lifecycle.kill = kill; f.lifecycle.list = list; f.volumes.deleteK8sPersistentVolume = del;
    await acs.release('alice'); assert.equal(f.calls.at(-1), 'delete-pv');
  });
}

test('ensure → release → ensure is serialized, without coalescing across the release boundary', async () => {
  const f = fixture(); const acs = f.acs();
  let proceed!: () => void;
  const gate = new Promise<void>(resolve => { proceed = resolve; });
  const create = f.lifecycle.create;
  f.lifecycle.create = async metadata => { await gate; return create(metadata); };
  const first = acs.ensure('alice', doc);
  assert.strictEqual(acs.ensure('alice', doc), first);
  const released = acs.release('alice'); const second = acs.ensure('alice', doc);
  assert.notStrictEqual(first, second); proceed();
  const [a, , b] = await Promise.all([first, released, second]);
  assert.notEqual(a.sandboxId, b.sandboxId);
  assert.deepEqual(f.calls, ['pv', 'list', 'create', 'list', 'kill:sb-1', 'list', 'delete-pv', 'pv', 'list', 'create']);
});

test('PV deletion is stateless, owner checked, UID guarded, 404 idempotent; terminating PV is not reused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dynamic-pv-'));
  try {
    const token = join(dir, 'token'); await writeFile(token, 'test-token');
    const volume = buildPersistentVolume('alice', doc.accessPointDomain, doc.quotaBytes);
    let current: unknown = { ...volume, metadata: { ...volume.metadata, uid: 'uid-1' } };
    let deleted = 0, deleteStatus = 200;
    const infra = createInfrastructure({ workloadTokenFile: token, k8sApiUrl: 'https://kube.test' } as AliyunWorkspaceConfig, async (_url, options) => {
      if (options?.method === 'POST') return new Response('{}', { status: 409 });
      if (options?.method === 'DELETE') {
        deleted++; assert.deepEqual(JSON.parse(String(options.body)).preconditions, { uid: 'uid-1' });
        return new Response('{}', { status: deleteStatus });
      }
      return new Response(JSON.stringify(current), { status: current ? 200 : 404 });
    });
    await infra.deleteK8sPersistentVolume('alice'); assert.equal(deleted, 1);
    deleteStatus = 404; await infra.deleteK8sPersistentVolume('alice');
    deleteStatus = 409; await assert.rejects(infra.deleteK8sPersistentVolume('alice'), /409/);
    for (const labels of [{ ...volume.metadata.labels, 'nia-teams.com/user-id': 'bob' }, { ...volume.metadata.labels, 'app.kubernetes.io/managed-by': 'other' }]) {
      current = { ...volume, metadata: { ...volume.metadata, labels, uid: 'uid-1' } };
      await infra.deleteK8sPersistentVolume('alice'); assert.equal(deleted, 3);
    }
    current = { ...volume, metadata: { ...volume.metadata, deletionTimestamp: '2026-01-01T00:00:00Z' } };
    await assert.rejects(infra.ensureK8sPersistentVolume('alice', doc.accessPointDomain, doc.quotaBytes), /ownership conflict/);
    current = null; await infra.deleteK8sPersistentVolume('alice'); assert.equal(deleted, 3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('PV ensure failure cleans up an acknowledged-lost projection without starting a sandbox', async () => {
  const f = fixture();
  f.volumes.ensureK8sPersistentVolume = async () => { f.calls.push('pv'); throw new Error('lost PV acknowledgement'); };
  await assert.rejects(f.acs().ensure('alice', doc), /lost PV acknowledgement/);
  assert.deepEqual(f.calls, ['pv', 'list', 'delete-pv']);
});

test('release queued first cannot delete the PV projected by a subsequent ensure', async () => {
  const f = fixture(); const acs = f.acs();
  const release = acs.release('alice'); const ensure = acs.ensure('alice', doc);
  await Promise.all([release, ensure]);
  assert.deepEqual(f.calls, ['list', 'list', 'delete-pv', 'pv', 'list', 'create']);
});

test('post-release ensures coalesce while the first ensure runs and survive its settlement cleanup', async () => {
  const f = fixture(); const acs = f.acs();
  let finishFirst!: () => void, finishRelease!: () => void, markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const firstGate = new Promise<void>(resolve => { finishFirst = resolve; });
  const releaseGate = new Promise<void>(resolve => { finishRelease = resolve; });
  const create = f.lifecycle.create, kill = f.lifecycle.kill!;
  let creations = 0;
  f.lifecycle.create = async metadata => { if (++creations === 1) { markStarted(); await firstGate; } return create(metadata); };
  f.lifecycle.kill = async id => { await releaseGate; await kill(id); };
  const first = acs.ensure('alice', doc);
  await started;
  const released = acs.release('alice');
  const second = acs.ensure('alice', doc);
  const third = acs.ensure('alice', doc);
  assert.notStrictEqual(second, first);
  assert.strictEqual(third, second);
  finishFirst();
  const firstSandbox = await first;
  // The first promise's finally has now run, but the post-release segment is still queued.
  assert.strictEqual(acs.ensure('alice', doc), second);
  finishRelease();
  const [, secondSandbox] = await Promise.all([released, second]);
  assert.notEqual(firstSandbox.sandboxId, secondSandbox.sandboxId);
  assert.equal(creations, 2);
  assert.deepEqual(f.calls, ['pv', 'list', 'create', 'list', 'kill:sb-1', 'list', 'delete-pv', 'pv', 'list', 'create']);
});

test('local acquisitions cover list visibility lag and already externally terminated runtimes', async () => {
  const f = fixture(); const acs = f.acs();
  const first = await acs.ensure('alice', doc);
  // Simulate ACS list lag; release must still kill the runtime acquired by this process.
  f.lifecycle.list = async () => [];
  await acs.release('alice');
  assert.ok(f.calls.includes(`kill:${first.sandboxId}`));
  const second = await acs.ensure('alice', doc);
  f.remote.delete(second.sandboxId); // External GC; idempotent kill also succeeds for missing IDs.
  await acs.release('alice');
  assert.ok(f.calls.includes(`kill:${second.sandboxId}`));
  assert.equal(f.calls.at(-1), 'delete-pv');
  const kills = f.calls.filter(c => c.startsWith('kill:')).length;
  await acs.release('alice');
  assert.equal(f.calls.filter(c => c.startsWith('kill:')).length, kills);
});

test('409 PV reuse requires the requested capacity; owner-only deletion does not', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pv-capacity-'));
  try {
    const token = join(dir, 'token'); await writeFile(token, 'test-token');
    const quotaBytes = 1024 ** 3 + 1;
    const desired = buildPersistentVolume('alice', doc.accessPointDomain, quotaBytes);
    assert.equal(desired.spec.capacity.storage, '2Gi');
    assert.equal(buildPersistentVolume('alice', doc.accessPointDomain, 1).spec.capacity.storage, '1Gi');
    let storage = '1Gi', deletes = 0;
    const infra = createInfrastructure({ workloadTokenFile: token, k8sApiUrl: 'https://kube.test' } as AliyunWorkspaceConfig, async (_url, options) => {
      if (options?.method === 'POST') {
        assert.equal(JSON.parse(String(options.body)).spec.capacity.storage, '2Gi');
        return new Response('{}', { status: 409 });
      }
      if (options?.method === 'DELETE') { deletes++; return new Response('{}'); }
      return new Response(JSON.stringify({ ...desired, metadata: { ...desired.metadata, uid: 'capacity-uid' },
        spec: { ...desired.spec, capacity: { storage } } }));
    });
    await assert.rejects(infra.ensureK8sPersistentVolume('alice', doc.accessPointDomain, quotaBytes), /capacity conflict/);
    storage = '2Gi';
    await infra.ensureK8sPersistentVolume('alice', doc.accessPointDomain, quotaBytes);
    storage = '3Gi';
    await assert.rejects(infra.ensureK8sPersistentVolume('alice', doc.accessPointDomain, quotaBytes), /capacity conflict/);
    await infra.deleteK8sPersistentVolume('alice'); assert.equal(deletes, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
