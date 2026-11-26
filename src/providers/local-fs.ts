import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { validateUserId } from '../identity.js';
import { runLocalCommand } from './local-command.js';
import { localDirectory, validateWorkspacePath } from './workspace-path.js';
import type { CommandResult, WorkspaceMounts, WorkspaceProvider } from './types.js';

export interface LocalFsOptions { agentDir: string; workspacesRootDir: string }
export interface LocalFsWorkspaceProvider extends WorkspaceProvider { readonly name: 'local-fs' }

const contains = (parent: string, child: string) => {
  // Default macOS volumes can be case-insensitive and normalize Unicode names.
  const comparable = (p: string) => process.platform === 'darwin' ? p.normalize('NFD').toLowerCase() : p;
  const rel = path.relative(comparable(parent), comparable(child));
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};
const assertDisjoint = (agent: string, root: string) => {
  if (contains(agent, root) || contains(root, agent)) throw new Error('Agent and workspace roots must be disjoint');
};
/** Configuration may be under a host alias such as macOS /var. Only trusted
 * ancestors are resolved; the configured directory itself must not be a link. */
async function canonicalCandidate(dir: string, allowMissing = false, configuredLeaf = true): Promise<string> {
  const entry = await lstat(dir).catch(error => {
    if (allowMissing && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!entry) {
    const parent = await canonicalCandidate(path.dirname(dir), true, false);
    return path.join(parent, path.basename(dir));
  }
  if (!entry.isDirectory() && (configuredLeaf || !entry.isSymbolicLink())) throw new Error('Expected a real directory, not a symlink');
  const canonical = await realpath(dir);
  if (entry.isSymbolicLink()) await localDirectory(canonical);
  return canonical;
}
async function privateDirectory(dir: string, createRoot = false): Promise<void> {
  await mkdir(dir, { mode: 0o700, recursive: createRoot }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await localDirectory(dir);
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = await handle.stat();
    if (st.uid !== process.geteuid?.()) throw new Error('Workspace directory must be service-owned');
    await handle.chmod(0o700);
  } finally { await handle.close(); }
}

/** Development only: shell is trusted host code, not a tenant isolation boundary. */
export function createLocalFsProvider(options: LocalFsOptions): LocalFsWorkspaceProvider {
  const agent = path.resolve(options.agentDir), root = path.resolve(options.workspacesRootDir);
  assertDisjoint(agent, root);
  let closed = false;
  const active = new Map<string, Set<{ abort: AbortController; done: Promise<CommandResult> }>>();
  async function release(userId: string) {
    validateUserId(userId);
    const entries = [...(active.get(userId) ?? [])];
    for (const entry of entries) entry.abort.abort();
    await Promise.allSettled(entries.map(entry => entry.done));
  }
  return {
    name: 'local-fs',
    async ensure(userId) {
      validateUserId(userId);
      if (closed) throw new Error('Workspace provider closed');
      const agentDir = await canonicalCandidate(agent), rootDir = await canonicalCandidate(root, true);
      await localDirectory(agentDir);
      assertDisjoint(agentDir, rootDir);
      await privateDirectory(rootDir, true);
      // Preserve readable simple IDs without allowing case aliases on default APFS.
      const leaf = userId === userId.toLowerCase() ? userId : `~${Buffer.from(userId).toString('hex')}`;
      const workspaceDir = path.join(rootDir, leaf);
      await privateDirectory(workspaceDir);
      if (closed) throw new Error('Workspace provider closed');
      const mounts: WorkspaceMounts = { agentDir, workspaceDir };
      return { userId, metadata: { ...mounts }, sandbox: {
        sandboxId: `local-fs:${userId}`, mounts,
        commands: { run(command, opts = {}) {
          const abort = new AbortController();
          const signal = opts.signal ? AbortSignal.any([abort.signal, opts.signal]) : abort.signal;
          const done = (async () => {
            if (closed) throw new Error('Workspace provider closed');
            signal.throwIfAborted();
            const [, mount, ...parts] = validateWorkspacePath(opts.cwd ?? '/workspace').split('/');
            const cwd = await localDirectory(path.join(mount === 'agent' ? agentDir : workspaceDir, ...parts));
            return runLocalCommand(command, cwd, { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
              HOME: workspaceDir, WORKSPACE_DIR: workspaceDir, AGENT_DIR: agentDir }, { ...opts, signal });
          })();
          const entries = active.get(userId) ?? new Set(); const entry = { abort, done };
          entries.add(entry); active.set(userId, entries);
          return done.finally(() => { entries.delete(entry); if (!entries.size) active.delete(userId); });
        } },
      } };
    },
    release,
    async close() { closed = true; await Promise.all([...active.keys()].map(release)); },
  };
}
