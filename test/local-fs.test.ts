import assert from 'node:assert/strict';
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLocalFsProvider } from '../src/providers/local-fs.js';
import type { ToolContext } from '@nia-teams/agent-core';
import { encodeSessionId } from '../src/identity.js';
import { createWorkspaceTools, inspectWorkspaceFile, readWorkspaceBinary, readWorkspaceTranscript, stageWorkspaceAttachment, stageWorkspaceTranscript,
  workspaceAttachmentExists, workspaceFileOperation } from '../src/tools/workspace-tools.js';
import { loadConfig, startFramework, createSessionGateHooks, projectIngressMessage } from '../src/index.js';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'local-fs-'));
  const agentDir = join(root, 'shared agent'), workspacesRootDir = join(root, 'user folders');
  await mkdir(join(agentDir, 'skills'), { recursive: true });
  await writeFile(join(agentDir, 'SOUL.md'), 'Shared agent');
  const provider = createLocalFsProvider({ agentDir, workspacesRootDir });
  t.after(async () => { await provider.close!(); await rm(root, { recursive: true, force: true }); });
  return { root, agentDir, workspacesRootDir, provider };
}

test('local-fs uses virtual file paths, rejects unsafe entries, and stages binary files and transcripts natively', async t => {
  const f = await fixture(t);
  const { sandbox } = await f.provider.ensure('alice');
  const other = (await f.provider.ensure('Alice')).sandbox;
  const workspace = sandbox.mounts!.workspaceDir;
  assert.notEqual(workspace.toLowerCase(), other.mounts!.workspaceDir.toLowerCase());
  assert.equal((await stat(workspace)).mode & 0o777, 0o700);
  await chmod(workspace, 0o755);
  await f.provider.ensure('alice');
  assert.equal((await stat(workspace)).mode & 0o777, 0o700);
  const fileOnly = { ...sandbox, commands: { async run(): Promise<never> { assert.fail('Native file tools must not invoke a command or Python'); } } };
  const file = (input: Parameters<typeof workspaceFileOperation>[1]) => workspaceFileOperation(fileOnly, input);
  assert.equal(await file({ op: 'read', path: '/agent/SOUL.md' }), 'Shared agent');
  await assert.rejects(file({ op: 'write', path: '/agent/SOUL.md', content: 'changed' }), /permitted mount/);
  await assert.rejects(file({ op: 'read', path: '/workspace/../agent/SOUL.md' }), /traversal/);
  await assert.rejects(file({ op: 'read', path: '/tmp/private' }), /permitted mount/);
  const init = '/workspace/USER.md';
  const initializations = await Promise.all([file({ op: 'init', path: init, content: 'Alice' }), file({ op: 'init', path: init, content: 'Other Alice' })]);
  assert.equal(initializations[0], initializations[1]);
  assert.equal(await file({ op: 'init', path: init, content: 'never clobbered' }), initializations[0]);
  const path = '/workspace/note.txt';
  assert.equal(await file({ op: 'write', path, content: 'A long note' }), 'ok');
  assert.equal(await file({ op: 'edit', path, old: 'A long note', content: 'new' }), 'ok');
  assert.deepEqual(await inspectWorkspaceFile(fileOnly, path), { text: 'new' });
  assert.equal(await readFile(join(workspace, 'note.txt'), 'utf8'), 'new');
  await assert.rejects(file({ op: 'edit', path, old: 'missing', content: 'changed' }), /exactly one match/);
  await assert.rejects(workspaceFileOperation(other, { op: 'read', path }), /ENOENT/);
  await symlink(join(f.agentDir, 'SOUL.md'), join(workspace, 'symlink.txt'));
  await symlink(f.agentDir, join(workspace, 'alias'));
  await link(join(f.agentDir, 'SOUL.md'), join(workspace, 'hardlink.txt'));
  await assert.rejects(file({ op: 'write', path: '/workspace/symlink.txt', content: 'changed' }));
  await assert.rejects(file({ op: 'read', path: '/workspace/alias/SOUL.md' }), /symlink/);
  await assert.rejects(file({ op: 'write', path: '/workspace/hardlink.txt', content: 'changed' }), /exactly one link/);
  const png = Buffer.from([137,80,78,71,13,10,26,10,1,2,3]);
  const target = await stageWorkspaceAttachment(fileOnly, { eventId: 'evt', index: 0, attachment: { kind: 'image', key: 'img', mimeType: 'image/png' }, data: png });
  assert.equal(await workspaceAttachmentExists(fileOnly, target), true);
  assert.deepEqual(await readWorkspaceBinary(fileOnly, target), png);
  assert.deepEqual(await inspectWorkspaceFile(fileOnly, target, true), { mediaType: 'image/png', data: png.toString('base64'), size: png.length });
  assert.equal(await readWorkspaceTranscript(fileOnly, target), undefined);
  await stageWorkspaceTranscript(fileOnly, target, 'speech');
  assert.equal(await readWorkspaceTranscript(fileOnly, target), 'speech');
  await f.provider.release!('alice');
  assert.equal(await workspaceFileOperation((await f.provider.ensure('alice')).sandbox, { op: 'read', path }), 'new');
});

test('local-fs shell maps virtual cwd, uses real paths in env, and is cancellable', async t => {
  const f = await fixture(t);
  const { sandbox } = await f.provider.ensure('alice');
  const run = sandbox.commands.run;
  const ws = sandbox.mounts!.workspaceDir;
  await mkdir(join(ws, 'nested'));
  assert.equal((await run('printf "%s|%s|%s" "$PWD" "$HOME" "$WORKSPACE_DIR"')).stdout, `${ws}|${ws}|${ws}`);
  assert.equal((await run('pwd', { cwd: '/workspace/nested' })).stdout.trim(), join(ws, 'nested'));
  assert.equal((await run('cat "$AGENT_DIR/SOUL.md"; printf "%s" "${LLM_API_KEY-}"', { cwd: '/agent' })).stdout, 'Shared agent');
  await assert.rejects(run('true', { cwd: '/etc' }), /permitted mount/);
  await assert.rejects(run('sleep 20', { timeoutMs: 25 }), /timed out/);
  await assert.rejects(run('printf abc', { maxOutputBytes: 2 }), { name: 'Error', message: 'Output exceeds 2 bytes' });
  const running = assert.rejects(run('sleep 20'), /aborted/);
  await f.provider.release!('alice');
  await running;
  await symlink(f.agentDir, join(f.workspacesRootDir, 'bob'));
  await assert.rejects(f.provider.ensure('bob'), /symlink/);
  await assert.rejects(f.provider.ensure('../bad'), /identifier/);
  assert.throws(() => createLocalFsProvider({ agentDir: f.agentDir, workspacesRootDir: join(f.agentDir, 'nested') }), /disjoint/);
  await f.provider.close!();
  await assert.rejects(run('true'), /closed/);
});

test('local-fs only drops group EPERM after close if the group is gone', async t => {
  const { provider } = await fixture(t);
  const { sandbox } = await provider.ensure('alice');
  const denied = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  const realKill = process.kill;
  for (const probe of ['ESRCH', 'EPERM', 'present']) {
    const kill = t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
      if (pid < 0 && signal === 'SIGKILL') throw denied;
      if (pid < 0 && signal === 0) {
        if (probe !== 'present') throw Object.assign(new Error(`kill ${probe}`), { code: probe });
        return true;
      }
      return realKill(pid, signal);
    });
    try {
      await assert.rejects(sandbox.commands.run('printf abc', { maxOutputBytes: 2 }), error => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'Output exceeds 2 bytes');
        if (probe === 'ESRCH') assert.equal(error.constructor, Error);
        else {
          assert.ok(error instanceof AggregateError);
          assert.equal(error.errors[0], error.cause);
          assert.equal(error.errors[1], denied);
        }
        return true;
      });
      const lastSignal = kill.mock.calls.at(-1)?.arguments;
      assert.deepEqual(lastSignal, [kill.mock.calls[0]!.arguments[0], 0]);
      assert.equal(kill.mock.calls[0]!.arguments[1], 'SIGKILL');
    } finally { kill.mock.restore(); }
  }
});

test('built-in local providers can start without database or broker settings', async t => {
  const f = await fixture(t);
  for (const provider of [undefined, 'local-fs', 'local-bwrap']) {
    const env = { BOT_ID: 'bot', LLM_API_KEY: 'unit', LLM_MODEL: 'unit', WORKSPACE_PROVIDER: provider,
      LOCAL_AGENT_DIR: f.agentDir, LOCAL_WORKSPACES_ROOT_DIR: f.workspacesRootDir };
    const config = loadConfig(env);
    assert.equal(config.mongoUri, undefined); assert.equal(config.redisUrl, undefined);
    assert.throws(() => loadConfig({ ...env, MONGO_URI: 'mongodb://localhost' }), /MONGO_DATABASE/);
    const framework = await startFramework(config, { authenticate: async () => {} });
    try { assert.equal(framework.workspaceProvider.name, provider ?? 'local-fs'); }
    finally { await framework.stop(); }
  }
});

test('programmatic configuration without a provider starts local-fs only with workspace paths', async t => {
  const f = await fixture(t);
  const config = { botId: 'bot', llm: { protocol: 'openai-completions' as const, apiKey: 'unit', model: 'unit' } };
  const adapters = { authenticate: async () => {} };
  await assert.rejects(startFramework(config, adapters), /Missing local workspace configuration/);
  const framework = await startFramework({ ...config, localWorkspace: { agentDir: f.agentDir, workspacesRootDir: f.workspacesRootDir } }, adapters);
  try { assert.equal(framework.workspaceProvider.name, 'local-fs'); }
  finally { await framework.stop(); }
});

test('local-fs resolves configured ancestor aliases but rejects workspace and mount leaf symlinks', async t => {
  const f = await fixture(t);
  const alias = join(f.root, 'host-alias');
  await symlink(f.root, alias);
  const agentDir = join(alias, 'shared agent');
  const workspacesRootDir = join(alias, 'new-folders', 'deep');
  const provider = createLocalFsProvider({ agentDir, workspacesRootDir });
  t.after(() => provider.close!());
  const { sandbox } = await provider.ensure('alice');
  const canonicalRoot = join(f.root, 'new-folders', 'deep');
  const workspaceDir = join(canonicalRoot, 'alice');
  assert.deepEqual(sandbox.mounts, { agentDir: f.agentDir, workspaceDir });

  const tools = createWorkspaceTools('alice', sandbox);
  const ctx: ToolContext = { sessionId: encodeSessionId('bot', 'alice'), turnId: 'turn', signal: new AbortController().signal,
    metadata: {}, onEvent() {} };
  const invoke = (name: string, input: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute(input, ctx);
  assert.equal(await invoke('read', { path: '/agent/SOUL.md' }), 'Shared agent');
  await invoke('write', { path: '/workspace/note.txt', content: 'before' });
  await invoke('edit', { path: '/workspace/note.txt', old: 'before', content: 'after' });
  assert.equal(await invoke('read', { path: '/workspace/note.txt' }), 'after');
  const attachment = { eventId: 'alias-event', index: 0, attachment: { kind: 'file' as const, key: 'plain', name: 'data.txt' }, data: Buffer.from('payload') };
  const target = await stageWorkspaceAttachment(sandbox, attachment);
  assert.equal(await invoke('read', { path: target }), 'payload');
  assert.equal(await invoke('shell', { command: 'cat "$WORKSPACE_DIR/note.txt" "$AGENT_DIR/SOUL.md"', cwd: '/workspace/inbox' }), 'afterShared agent');

  await symlink(f.agentDir, join(workspaceDir, 'inner-link'));
  await assert.rejects(async () => invoke('read', { path: '/workspace/inner-link/SOUL.md' }), /symlink/);
  await assert.rejects(async () => invoke('write', { path: '/workspace/inner-link/note.txt', content: 'denied' }), /symlink/);
  await assert.rejects(async () => invoke('shell', { command: 'pwd', cwd: '/workspace/inner-link' }), /symlink/);
  await rm(join(workspaceDir, 'inbox'), { recursive: true });
  await symlink(f.agentDir, join(workspaceDir, 'inbox'));
  await assert.rejects(stageWorkspaceAttachment(sandbox, attachment), /symlink/);
  await symlink(workspaceDir, join(canonicalRoot, 'bob'));
  await assert.rejects(provider.ensure('bob'), /symlink/);

  const agentLink = join(f.root, 'agent-link');
  await symlink(f.agentDir, agentLink);
  await assert.rejects(createLocalFsProvider({ agentDir: agentLink, workspacesRootDir }).ensure('alice'), /symlink/);
  const rootLink = join(f.root, 'root-link');
  await symlink(canonicalRoot, rootLink);
  await assert.rejects(createLocalFsProvider({ agentDir, workspacesRootDir: rootLink }).ensure('alice'), /symlink/);
});

test('minimal agent directory with only SOUL.md and AGENTS.md runs without a skills folder', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'local-fs-minimal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, 'agent'), workspacesRootDir = join(root, 'workspaces');
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, 'SOUL.md'), '# Soul\nMinimal persona.');
  await writeFile(join(agentDir, 'AGENTS.md'), '# Agents\nMinimal rules.');

  const prompts: string[] = [];
  let notifyTurn!: () => void;
  const turnSeen = () => new Promise<void>(resolve => { notifyTurn = resolve; });
  const config = loadConfig({ BOT_ID: 'min-bot', LOCAL_AGENT_DIR: agentDir, LOCAL_WORKSPACES_ROOT_DIR: workspacesRootDir,
    LLM_API_KEY: 'unit', LLM_MODEL: 'unit-model' });
  const framework = await startFramework(config, {
    async authenticate() {},
    hooks: createSessionGateHooks(),
    formatMessagesForLLM: projectIngressMessage,
    client: {
      getProviderName: () => 'unit',
      getModelName: () => 'unit-model',
      async chat(req) {
        prompts.push(req.systemPrompt ?? '');
        notifyTurn();
        return { content: 'ok', stopReason: 'end_turn', toolCalls: [] };
      },
    },
  });
  t.after(() => framework.stop());

  const first = turnSeen();
  await framework.ingress({ eventId: 'e-1', botId: 'min-bot', groupId: 'alice', channelChatType: 'private',
    userId: 'alice', userName: 'Alice', content: 'hello' }, 'proof');
  await first;
  assert.doesNotMatch(prompts[0]!, /Available skills/);

  await mkdir(join(agentDir, 'skills', 'greet'), { recursive: true });
  await writeFile(join(agentDir, 'skills', 'greet', 'SKILL.md'), '# Greet skill');
  const second = turnSeen();
  await framework.ingress({ eventId: 'e-2', botId: 'min-bot', groupId: 'alice', channelChatType: 'private',
    userId: 'alice', userName: 'Alice', content: 'hello again' }, 'proof');
  await second;
  assert.match(prompts[1]!, /Available skills[\s\S]*\/agent\/skills\/greet\/SKILL\.md/);
});
