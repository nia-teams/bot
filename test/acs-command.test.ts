import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACS_COMMAND_RUNNER, acsCommandOptions, nativeAcsCommand, runNativeAcsCommand } from '../src/providers/acs-command.js';
import { createAcsSandbox, type Sandbox } from '../src/acs-sandbox.js';

test('ACS native command has an empty environment and no nested namespace; validates both mount cwd roots', () => {
  const command = `printf '%s' 'a; $(touch /tmp/not-executed)'`;
  const wrapped = nativeAcsCommand(command, { cwd: '/agent/skills', timeoutMs: 1234 });
  assert.match(wrapped, /^\/usr\/bin\/env -i PATH=\/usr\/bin:\/bin HOME=\/workspace \/usr\/bin\/python3 -I -c /);
  assert.ok(!wrapped.includes('bwrap'));
  const args: string[] = JSON.parse(execFileSync('python3', ['-c', 'import shlex,json,sys; print(json.dumps(shlex.split(sys.argv[1])))', wrapped], { encoding: 'utf8' }));
  assert.deepEqual(JSON.parse(args.at(-1)!), { command, cwd: '/agent/skills', timeoutMs: 1234 });
  assert.equal(args.at(-2), ACS_COMMAND_RUNNER);
  assert.equal(acsCommandOptions().cwd, '/workspace');
  for (const cwd of ['/etc', '/workspace2', '/agent2', '/workspace/../etc', '/agent/../workspace', 'relative', '/workspace/\0', '/workspace/\\x']) {
    assert.throws(() => nativeAcsCommand('pwd', { cwd }), /cwd/);
  }
  for (const timeoutMs of [0, -1, NaN, Infinity, 1.1, 60_001]) assert.throws(() => nativeAcsCommand('pwd', { timeoutMs }), /timeoutMs/);
});

test('actual ACS process runner scrubs secrets, bounds both streams, kills timeouts and rejects cwd symlink escapes', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'acs-process-'));
  const workspace = join(root, 'workspace'), agent = join(root, 'agent');
  try {
    await mkdir(workspace); await mkdir(agent); await symlink('/etc', join(workspace, 'escape'));
    // Relocate ONLY mount roots for an unprivileged local process test; no cloud/mount isolation claim.
    const runner = ACS_COMMAND_RUNNER.replace("roots=[os.path.realpath('/workspace'),os.path.realpath('/agent')]", `roots=${JSON.stringify([workspace, agent])}`);
    const run = (command: string, cwd = workspace, timeoutMs = 5000) => spawnSync('python3', ['-I', '-c', runner, JSON.stringify({ command, cwd, timeoutMs })], {
      encoding: 'utf8', timeout: 10000, maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, SECRET_SENTINEL: 'must-not-leak', BASH_ENV: '/must-not-source' },
    });
    let result = run('printf "secret=%s home=%s" "${SECRET_SENTINEL-unset}" "$HOME"; pwd');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /secret=unset home=\/workspace/); assert.ok(result.stdout.includes(workspace));
    result = run('pwd', agent); assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), agent);
    result = run('pwd', join(workspace, 'escape')); assert.notEqual(result.status, 0); assert.match(result.stderr, /outside permitted mount/);
    result = run('sleep 10', workspace, 100); assert.equal(result.status, 124); assert.match(result.stderr, /timed out/);
    for (const stream of ['stdout', 'stderr']) {
      result = run(`python3 -c "import sys; sys.${stream}.write('x'*1100000)"`);
      assert.equal(result.status, 125); assert.match(result.stderr, /Output exceeds 1 MiB/);
      assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) < 1024 * 1024 + 100);
    }
    result = run('exit 7'); assert.equal(result.status, 7);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('ACS validates the opened cwd and inherits it without resolving the path again', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'acs-cwd-'));
  const workspace = join(root, 'workspace'), cwd = join(workspace, 'nested');
  const moved = join(workspace, 'moved'), outside = join(root, 'outside');
  try {
    await mkdir(cwd, { recursive: true }); await mkdir(outside);
    await writeFile(join(cwd, 'marker'), 'inside'); await writeFile(join(outside, 'marker'), 'outside');
    const runner = ACS_COMMAND_RUNNER.replace("roots=[os.path.realpath('/workspace'),os.path.realpath('/agent')]", `roots=${JSON.stringify([workspace])}`);
    const swap = `os.rename(cwd,${JSON.stringify(moved)})\nos.symlink(${JSON.stringify(outside)},cwd)\n`;
    const run = (source: string) => spawnSync('python3', ['-I', '-c', source,
      JSON.stringify({ cwd, command: 'cat marker', timeoutMs: 1000 })], { encoding: 'utf8', timeout: 5000 });
    // Simulate a path substitution after the initial check, before open.
    const denied = run(runner.replace('fd=os.open(', `${swap}fd=os.open(`));
    assert.notEqual(denied.status, 0); assert.match(denied.stderr, /outside permitted mount/); assert.equal(denied.stdout, '');
    await rm(cwd);
    await rename(moved, cwd);
    // Once the actual directory has been validated, a replacement path cannot redirect spawn.
    const allowed = run(runner.replace('proc=subprocess.Popen(', `${swap}proc=subprocess.Popen(`));
    assert.equal(allowed.status, 0, allowed.stderr); assert.equal(allowed.stdout, 'inside');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('ACS only ignores group EPERM if the child has exited and the group disappears', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'acs-group-'));
  try {
    const runner = ACS_COMMAND_RUNNER.replace("roots=[os.path.realpath('/workspace'),os.path.realpath('/agent')]", `roots=${JSON.stringify([root])}`);
    const run = (groupGone: boolean, command = 'printf abc') => {
      // Force EPERM on the signal while leaving Popen's real wait logic intact.
      // The bounded wait must reap the leader before probing the group.
      const stub = `def killpg(pid,sig):\n if sig: raise PermissionError('group EPERM')\n assert proc.returncode is not None\n if ${groupGone ? 'True' : 'False'}: raise ProcessLookupError()\nos.killpg=killpg\n`;
      return spawnSync('python3', ['-I', '-c', runner.replace('sel=selectors.DefaultSelector()', `${stub}sel=selectors.DefaultSelector()`),
        JSON.stringify({ cwd: root, command, timeoutMs: 1000, maxOutputBytes: 2 })], { encoding: 'utf8', timeout: 5000 });
    };
    const gone = run(true);
    assert.equal(gone.status, 125, gone.stderr); assert.equal(gone.stderr, 'Output exceeds 2 bytes\n');
    for (const denied of [run(false), run(true, 'printf abc; exec sleep 3')]) {
      assert.equal(denied.status, 1);
      assert.match(denied.stderr, /Output exceeds 2 bytes/);
      assert.match(denied.stderr, /^PermissionError: group EPERM$/m);
      // Match the exception line, not the source shown in Python 3.13+ tracebacks.
      assert.doesNotMatch(denied.stderr, /^subprocess\.TimeoutExpired:/m);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('native ACS adapter passes safe options, rejects oversized returned output and respects pre-abort', async () => {
  let calls = 0;
  const raw: Sandbox = { sandboxId: 'native', commands: { async run(command, options) {
    calls++; assert.ok(!command.includes('bwrap')); assert.equal(options?.cwd, '/agent'); assert.equal(options?.timeoutMs, 300);
    return { stdout: 'ok', stderr: '', exitCode: 0 };
  } } };
  const acs = createAcsSandbox({ agentSharedPvName: 'agent-ro' }, { async list() { return []; }, async create() { return raw; }, async connect() { return raw; } },
    { async ensureK8sPersistentVolume() {}, async deleteK8sPersistentVolume() {} });
  const sandbox = await acs.ensure('alice', { _id: 'alice', fileSystemId: 'fs', agenticSpaceId: 'space', accessPointId: 'ap',
    accessPointDomain: 'ap.fs.nas.aliyuncs.com', quotaBytes: 1024, quotaFiles: 10, createdAt: new Date(), updatedAt: new Date() });
  assert.equal((await sandbox.commands.run('pwd', { cwd: '/agent', timeoutMs: 300 })).stdout, 'ok');
  await assert.rejects(sandbox.commands.run('pwd', { cwd: '/etc' }), /cwd/);
  await assert.rejects(sandbox.commands.run('pwd', { signal: AbortSignal.abort() })); assert.equal(calls, 1);
  const large: Sandbox = { sandboxId: 'large', commands: { async run() { return { stdout: '', stderr: 'x'.repeat(1024 * 1024 + 1), exitCode: 0 }; } } };
  await assert.rejects(runNativeAcsCommand(large, 'pwd'), /1 MiB/);
});

// Rebase only the two container anchors; exercise production realpath/cwd logic unchanged.
test('native ACS resolves CSI symlink anchors for shell cwd and skill discovery', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'acs-csi-'));
  try {
    const agent = join(root, 'agent'), workspace = join(root, 'workspace');
    const agentTarget = join(root, 'csi', 'agent'), workspaceTarget = join(root, 'csi', 'workspace');
    await mkdir(join(agentTarget, 'skills', 'hello'), { recursive: true });
    await mkdir(workspaceTarget, { recursive: true });
    await writeFile(join(agentTarget, 'skills', 'hello', 'SKILL.md'), 'skill');
    await symlink(agentTarget, agent); await symlink(workspaceTarget, workspace);
    await symlink('/etc', join(workspaceTarget, 'escape'));
    const runner = ACS_COMMAND_RUNNER
      .replace("os.path.realpath('/workspace')", `os.path.realpath(${JSON.stringify(workspace)})`)
      .replace("os.path.realpath('/agent')", `os.path.realpath(${JSON.stringify(agent)})`);
    const run = (command: string, cwd: string) => spawnSync('python3', ['-I', '-c', runner,
      JSON.stringify({ command, cwd, timeoutMs: 1000 })], { encoding: 'utf8', timeout: 5000 });
    for (const [anchor, target] of [[agent, agentTarget], [workspace, workspaceTarget]]) {
      const result = run('pwd', anchor!);
      assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), target);
    }
    // Same find expression as the resolver, with only its container anchor rebased.
    const discovery = run(`find '${agent}/skills' -type f -name SKILL.md -print`, workspace);
    assert.equal(discovery.status, 0, discovery.stderr);
    assert.equal(discovery.stdout.trim(), join(agent, 'skills', 'hello', 'SKILL.md'));
    const escape = run('pwd', join(workspace, 'escape'));
    assert.notEqual(escape.status, 0); assert.match(escape.stderr, /outside permitted mount/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('internal inspection output budget is bounded and leaves default shell output at 1 MiB', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'acs-vision-'));
  try {
    const runner = ACS_COMMAND_RUNNER.replace("roots=[os.path.realpath('/workspace'),os.path.realpath('/agent')]", `roots=${JSON.stringify([root])}`);
    const maxOutputBytes = Math.ceil(5 * 1024 * 1024 / 3) * 4 + 1024;
    const result = spawnSync('python3', ['-I', '-c', runner, JSON.stringify({ cwd: root, command: 'python3 -c "print(\'x\'*6990508,end=\'\')"', timeoutMs: 5000, maxOutputBytes })],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.length, 6990508);
    assert.throws(() => nativeAcsCommand('true', { maxOutputBytes: Math.ceil(20 * 1024 * 1024 / 3) * 4 + 1025 }), /output limit/);
    const raw: Sandbox = { sandboxId: 'test', commands: { async run(command) {
      assert.ok(command.includes('maxOutputBytes')); return { stdout: 'x'.repeat(2 * 1024 * 1024), stderr: '', exitCode: 0 };
    } } };
    assert.equal((await runNativeAcsCommand(raw, 'internal', { maxOutputBytes })).stdout.length, 2 * 1024 * 1024);
    await assert.rejects(runNativeAcsCommand(raw, 'internal', { maxOutputBytes: 64 }), /Output exceeds 64 bytes/);
    const overflow = spawnSync('python3', ['-I', '-c', runner, JSON.stringify({ cwd: root, command: 'printf abc', timeoutMs: 5000, maxOutputBytes: 2 })], { encoding: 'utf8' });
    assert.equal(overflow.status, 125); assert.match(overflow.stderr, /Output exceeds 2 bytes/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
