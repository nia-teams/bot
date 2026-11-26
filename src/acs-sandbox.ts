import { E2B } from 'e2b';
import type { AliyunWorkspaceConfig as Config } from './config.js';
import { derivePvName, validateUserId } from './identity.js';
import type { UserWorkspaceDoc } from './user-workspace-store.js';
import type { Sandbox } from './providers/types.js';
import { acsCommandOptions, runNativeAcsCommand } from './providers/acs-command.js';
export type { Sandbox } from './providers/types.js';
export interface SandboxLifecycle {
  list(metadata: Record<string, string>): Promise<Array<{ sandboxId: string; metadata?: Record<string, string>; state?: string }>>;
  create(metadata: Record<string, string>): Promise<Sandbox>;
  connect(sandboxId: string): Promise<Sandbox>;
  kill?(sandboxId: string): Promise<void>;
}
export function buildUserSandboxCreateMetadata(config: Pick<Config, 'agentSharedPvName'>, userId: string, workspace: UserWorkspaceDoc) {
  validateUserId(userId);
  if (workspace._id !== userId) throw new Error('Workspace ownership mismatch');
  const mounts = [
    { pvName: config.agentSharedPvName, mountPath: '/agent', readOnly: true,
      attributes: { credentialProviderName: 'agenticfs-read-only' } },
    { pvName: derivePvName(userId), mountPath: '/workspace', readOnly: false,
      attributes: { credentialProviderName: 'agenticfs-read-write' } },
  ];
  return {
    userId, sandboxKey: `nia-bot-user-${userId}`,
    mountContract: `afs-v1:agent=${config.agentSharedPvName}:ap=${workspace.accessPointId}`,
    'security.agents.kruise.io/agent-name': 'agenticfs-storage-agent',
    'e2b.agents.kruise.io/csi-volume-config': JSON.stringify(mounts),
  };
}
/** Rebuildable Kubernetes objects, never durable storage allocation. */
export interface PersistentVolumeProjection {
  ensureK8sPersistentVolume(userId: string, domain: string, quotaBytes: number): Promise<void>;
  /** With no domain, verify managed-by/user/CSI ownership and delete with a UID precondition. */
  deleteK8sPersistentVolume(userId: string, domain?: string): Promise<void>;
}
export function createAcsSandbox(config: Pick<Config, 'agentSharedPvName'>, client: SandboxLifecycle, volumes: PersistentVolumeProjection) {
  const users = new Map<string, { tail: Promise<unknown>; inFlight?: { key: string; promise: Promise<unknown> } }>();
  // Local acquisitions supplement ACS list visibility (which may lag creation), not storage facts.
  // Keep them until kill succeeds, including IDs absent from list after external termination.
  const active = new Map<string, Set<string>>();
  // Process-local serialization only. Deployments must route a user's lifecycle to one coordinator.
  function serializeUser<T>(userId: string, operation: () => Promise<T>, ensureKey?: string): Promise<T> {
    const user = users.get(userId) ?? { tail: Promise.resolve() };
    // A queued release ends the current coalescing segment synchronously, before it executes.
    if (ensureKey === undefined) user.inFlight = undefined;
    else if (user.inFlight?.key === ensureKey) return user.inFlight.promise as Promise<T>;
    const pending = user.tail.catch(() => {}).then(operation);
    user.tail = pending;
    if (ensureKey !== undefined) user.inFlight = { key: ensureKey, promise: pending };
    users.set(userId, user);
    void pending.finally(() => {
      // A pre-release ensure must never evict a newer segment's pending ensure.
      if (user.inFlight?.promise === pending) user.inFlight = undefined;
      if (user.tail === pending) users.delete(userId);
    }).catch(() => {});
    return pending;
  }
  async function listOwned(userId: string) {
    const sandboxKey = `nia-bot-user-${userId}`;
    const candidates = await client.list({ userId, sandboxKey });
    // Paused/unknown states are references too; only explicit terminal states are ignored.
    return candidates.filter(c => c.metadata?.userId === userId && c.metadata?.sandboxKey === sandboxKey &&
      c.state !== 'terminated' && c.state !== 'killed');
  }
  return {
    release(userId: string): Promise<void> {
      validateUserId(userId);
      return serializeUser(userId, async () => {
        const remote = await listOwned(userId);
        const ids = new Set([...(active.get(userId) ?? []), ...remote.map(c => c.sandboxId)]);
        if (ids.size && !client.kill) throw new Error('Sandbox lifecycle does not support release');
        const failures: unknown[] = [];
        for (const id of ids) {
          try { await client.kill!(id); active.get(userId)?.delete(id); }
          catch (error) { failures.push(error); }
        }
        if (!active.get(userId)?.size) active.delete(userId);
        if (failures.length) throw new AggregateError(failures, `Failed to release ${failures.length} sandbox(s) for ${userId}`);
        if ((await listOwned(userId)).length) throw new Error(`Active sandboxes remain for ${userId}; PV retained`);
        await volumes.deleteK8sPersistentVolume(userId);
      });
    },
    ensure(userId: string, workspace: UserWorkspaceDoc): Promise<Sandbox> {
      const metadata = buildUserSandboxCreateMetadata(config, userId, workspace);
      const key = JSON.stringify(metadata);
      return serializeUser(userId, async () => {
        try {
          // Even Mongo hits and reconnects must re-project the PV before touching the sandbox.
          await volumes.ensureK8sPersistentVolume(userId, workspace.accessPointDomain, workspace.quotaBytes);
          const candidates = await listOwned(userId);
          const candidate = candidates.find(c => (c.state === undefined || c.state === 'running') &&
            Object.entries(metadata).every(([k, v]) => c.metadata?.[k] === v));
          const raw = await (candidate ? client.connect(candidate.sandboxId) : client.create(metadata));
          const ids = active.get(userId) ?? new Set<string>();
          ids.add(raw.sandboxId); active.set(userId, ids);
          return { sandboxId: raw.sandboxId, commands: {
            run: (command, options) => runNativeAcsCommand(raw, command, options),
          } } satisfies Sandbox;
        } catch (error) {
          try {
            // An ambiguous create may have succeeded remotely. Lookup failure must retain the PV.
            if (!active.get(userId)?.size && !(await listOwned(userId)).length) {
              await volumes.deleteK8sPersistentVolume(userId, workspace.accessPointDomain);
            }
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Sandbox ensure failed; PV cleanup requires reconciliation');
          }
          throw error;
        }
      }, key);
    },
  };
}
export type AcsSandbox = ReturnType<typeof createAcsSandbox>;
/** Official E2B SDK lifecycle adapter; single execution path. */
export function createE2bLifecycle(config: Pick<Config, 'acsApiUrl' | 'acsSandboxUrl' | 'acsApiKey' | 'sandboxTemplate'>): SandboxLifecycle {
  const options = { apiUrl: config.acsApiUrl, sandboxUrl: config.acsSandboxUrl, apiKey: config.acsApiKey };
  const client = new E2B(options);
  const adapt = (raw: Awaited<ReturnType<typeof client.Sandbox.connect>>): Sandbox => ({
    sandboxId: raw.sandboxId,
    commands: { run: (command, opts) => {
      const { cwd, timeoutMs } = acsCommandOptions(opts);
      return raw.commands.run(command, {
        cwd, timeoutMs: timeoutMs + 5_000,
        requestTimeoutMs: timeoutMs + 10_000, background: false, signal: opts?.signal,
      });
    } },
  });
  return {
    async kill(sandboxId) { await client.Sandbox.kill(sandboxId); },
    async list(metadata) {
      const paginator = client.Sandbox.list({ query: { metadata }, limit: 100 });
      const results = [];
      while (paginator.hasNext) results.push(...await paginator.nextItems());
      return results;
    },
    async create(metadata) {
      return adapt(await client.Sandbox.create(config.sandboxTemplate, { ...options, metadata, requestTimeoutMs: 60_000 }));
    },
    async connect(sandboxId) { return adapt(await client.Sandbox.connect(sandboxId, options)); },
  };
}
