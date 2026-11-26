import { runLocalCommand } from './local-command.js';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { validateUserId } from '../identity.js';
import { quoteShell } from './shell-quote.js';
import type { CommandOptions, CommandResult, WorkspaceProvider } from './types.js';
export interface LocalBwrapOptions {
  agentDir: string;
  workspacesRootDir: string;
}
/** Host roots must be service-owned, not writable by sandbox users or other host principals.
 * Only one user's leaf is exposed; no host root, /etc, /proc, credentials or sibling workspaces.
 */
export interface LocalBwrapWorkspaceProvider extends WorkspaceProvider {
  readonly name: 'local-bwrap';
}
export function createLocalBwrapProvider(options: LocalBwrapOptions): LocalBwrapWorkspaceProvider {
  const agent = path.resolve(options.agentDir), root = path.resolve(options.workspacesRootDir);
  const inside = (a: string, b: string) => {
    const relative = path.relative(a, b);
    return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
  };
  if (inside(agent, root) || inside(root, agent)) throw new Error('Agent and workspace roots must be disjoint');
  let closed = false;
  const active = new Map<string, Set<{ abort: AbortController; done: Promise<CommandResult> }>>();
  type Directory = { canonical: string; dev: number; ino: number };
  type Mounts = { agent: Directory; root: Directory; workspace: Directory };
  const uid = process.geteuid!();
  // Check every component, not just the final path. In particular, shared writable
  // ancestors (including sticky /tmp) are not suitable persistent workspace roots.
  async function directory(dir: string, create = false, privateDirectory = false, expected?: Directory): Promise<Directory> {
    let current = path.parse(dir).root;
    for (const component of ['', ...dir.slice(current.length).split(path.sep).filter(Boolean)]) {
      current = path.join(current, component);
      let stat;
      try { stat = await lstat(current); }
      catch (error) {
        if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        try { await mkdir(current, { mode: 0o700 }); }
        catch (mkdirError) { if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError; }
        stat = await lstat(current);
      }
      if (!stat.isDirectory()) throw new Error('Workspace paths must be real directories, not symlinked components');
      if (stat.uid !== uid && stat.uid !== 0) throw new Error('Untrusted directory ownership');
      if ((stat.mode & 0o022) !== 0) throw new Error('Group/world-writable workspace path rejected');
    }
    // Open without following a replaced leaf; chmod the descriptor rather than a path.
    const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (stat.uid !== uid && stat.uid !== 0) throw new Error('Untrusted directory ownership');
      if (expected && (expected.canonical !== dir || expected.dev !== stat.dev || expected.ino !== stat.ino)) {
        throw new Error('Workspace directory replaced since ensure');
      }
      if (privateDirectory && stat.uid !== uid) throw new Error('Workspace directory must be service-owned');
      if ((stat.mode & 0o022) !== 0) throw new Error('Group/world-writable workspace directory rejected');
      if (privateDirectory) await handle.chmod(0o700);
      const canonical = await realpath(dir), current = await lstat(dir);
      if (canonical !== dir || !current.isDirectory() || current.dev !== stat.dev || current.ino !== stat.ino) {
        throw new Error('Workspace directory changed during verification');
      }
      return { canonical, dev: stat.dev, ino: stat.ino };
    } finally { await handle.close(); }
  }
  async function verifyMounts(userId: string, create: boolean, expected?: Mounts): Promise<Mounts> {
    const agentDir = await directory(agent, false, false, expected?.agent);
    const rootDir = await directory(root, create, false, expected?.root);
    if (inside(agentDir.canonical, rootDir.canonical) || inside(rootDir.canonical, agentDir.canonical)) throw new Error('Agent and workspace roots must be disjoint');
    // Runtime libraries are also mounted read-only: never expose sibling users through them.
    for (const runtime of ['/usr', '/bin', '/lib', '/lib64']) {
      const canonical = await realpath(runtime).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (canonical && inside(canonical, rootDir.canonical)) throw new Error('Workspace root must not be inside a runtime mount');
    }
    const mounts = {
      agent: agentDir,
      root: await directory(root, false, true, expected?.root ?? rootDir),
      workspace: await directory(path.join(root, userId), create, true, expected?.workspace),
    };
    return mounts;
  }
  function run(userId: string, expected: Mounts, command: string, opts: CommandOptions = {}): Promise<CommandResult> {
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, ...(opts.signal ? [opts.signal] : [])]);
    const done = (async () => {
      if (closed) throw new Error('Workspace provider closed');
      signal.throwIfAborted();
      const mounts = await verifyMounts(userId, false, expected);
      return runConfinedCommand(mounts.agent.canonical, mounts.workspace.canonical, command, { ...opts, signal });
    })();
    const entries = active.get(userId) ?? new Set();
    const entry = { abort, done }; entries.add(entry); active.set(userId, entries);
    return done.finally(() => { entries.delete(entry); if (!entries.size) active.delete(userId); });
  }
  function runConfinedCommand(agentDir: string, workspaceDir: string, command: string, opts: CommandOptions): Promise<CommandResult> {
    if (closed) return Promise.reject(new Error('Workspace provider closed'));
    opts.signal?.throwIfAborted();
    const confined = confinedCommand(command, opts.cwd, agentDir, workspaceDir);
    return runLocalCommand(`exec ${confined}`, '/', { PATH: '/usr/bin:/bin' }, opts);
  }
  async function release(userId: string) {
    validateUserId(userId);
    const entries = [...(active.get(userId) ?? [])];
    for (const entry of entries) entry.abort.abort();
    await Promise.allSettled(entries.map(entry => entry.done));
  }
  return {
    name: 'local-bwrap',
    async ensure(userId) {
      validateUserId(userId);
      if (closed) throw new Error('Workspace provider closed');
      const mounts = await verifyMounts(userId, true);
      const agentDir = mounts.agent.canonical, workspaceDir = mounts.workspace.canonical;
      return { userId, metadata: { agentDir, workspaceDir }, sandbox: {
        sandboxId: `local-bwrap:${userId}`,
        commands: { run: (command, opts) => run(userId, mounts, command, opts) },
      } };
    },
    release,
    async close() { closed = true; await Promise.all([...active.keys()].map(release)); },
  };
}

/** No ambient sandbox secrets or host filesystem are available in the command namespace.
 * Only this local provider requires unprivileged bubblewrap; errors never fall back to bare shell.
 */
export function confinedCommand(command: string, cwd = '/workspace', agentDir = '/agent', workspaceDir = '/workspace'): string {
  if (typeof cwd !== 'string' || !cwd.startsWith('/workspace') ||
      !(cwd === '/workspace' || cwd.startsWith('/workspace/')) ||
      cwd.includes('\0') || cwd.includes('\\') || cwd.split('/').includes('..')) throw new Error('Invalid workspace cwd');
  return [
    'bwrap --unshare-all --die-with-parent --new-session --cap-drop ALL --clearenv',
    '--ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /lib /lib --ro-bind-try /lib64 /lib64',
    `--ro-bind ${(agentDir === '/agent' ? agentDir : quoteShell(agentDir))} /agent --bind ${(workspaceDir === '/workspace' ? workspaceDir : quoteShell(workspaceDir))} /workspace --dev /dev --tmpfs /tmp`,
    '--setenv PATH /usr/bin:/bin --setenv HOME /workspace',
    `--chdir ${quoteShell(cwd)} -- /bin/sh -c ${quoteShell(command)}`,
  ].join(' ');
}
