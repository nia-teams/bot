import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { constants } from 'node:fs';
import { lstat, mkdir, readdir, open, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { DocStore } from '@nia-teams/agent-core/host';
import { validateHttpServerUrl } from '../http-url.js';
import { decodeSessionId, validateUserId } from '../identity.js';
import { createLocalBwrapProvider, type LocalBwrapOptions } from './local-bwrap.js';
import type { WorkspaceProvider, WorkspaceSession } from './types.js';

export interface OpenVikingDocStoreOptions {
  rootDir: string;
  accountId?: string;
  serverUrl?: string;
  apiKey?: string;
  fetch?: typeof fetch;
  commitSession?: (info: { accountId: string; userId: string; sessionId: string }) => Promise<void>;
}
export interface OpenVikingDocStore extends DocStore { commitSession(sessionId: string): Promise<void> }
export interface OpenVikingWorkspaceOptions extends OpenVikingDocStoreOptions {
  localExecRootDir?: string;
  innerProvider?: WorkspaceProvider;
  sandboxFactory?: (options: LocalBwrapOptions) => WorkspaceProvider;
  onCommit?: (info: { accountId: string; userId: string }) => Promise<void>;
}
export interface OpenVikingWorkspaceProvider extends WorkspaceProvider {
  readonly name: 'openviking';
  release(userId: string): Promise<void>;
  close(): Promise<void>;
}
type Doc = Record<string, unknown>;
const object = (value: unknown): Doc => value as Doc;
const clone = <T>(value: T): T => structuredClone(value);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const duplicate = () => Object.assign(new Error('Duplicate _id'), { code: 11000 });
const safeName = (value: unknown, label = 'document identifier') => {
  const raw = String(value);
  if (!raw || raw === '.' || raw === '..') throw new Error(`Invalid ${label}`);
  const encoded = encodeURIComponent(raw);
  // 255-byte filename limit also applies to base64url expansion of valid UTF-8 group IDs.
  return encoded.length <= 240 ? encoded : `@sha256-${createHash('sha256').update(raw).digest('hex')}`;
};
function accountRoot(options: OpenVikingDocStoreOptions): string {
  if (options.serverUrl !== undefined) validateHttpServerUrl(options.serverUrl);
  if (!options.rootDir?.trim()) throw new Error('Missing OpenViking rootDir');
  return path.resolve(options.rootDir, 'viking', validateUserId(options.accountId ?? 'default'));
}
// Shared process-local queues: account storage and each execution-root lifecycle.
const queues = new Map<string, Promise<unknown>>();
function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
  const result = (queues.get(key) ?? Promise.resolve()).then(work);
  const tail = result.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return result;
}
async function directory(dir: string, create = true): Promise<void> {
  const parent = path.dirname(dir);
  if (parent !== dir) await directory(parent, create);
  if (create) {
    try { await mkdir(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Symlink or non-directory rejected');
  if (stat.uid !== process.geteuid!() && stat.uid !== 0) throw new Error('Untrusted directory ownership');
  if ((stat.mode & 0o022) !== 0) throw new Error('Unsafe directory permissions');
}
async function privateDirectory(dir: string): Promise<void> {
  await directory(dir);
  const handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (stat.uid !== process.geteuid!()) throw new Error('Directory must be service-owned');
    if ((stat.mode & 0o022) !== 0) throw new Error('Unsafe directory permissions');
    await handle.chmod(0o700);
  } finally { await handle.close(); }
}
async function atomic(file: string, contents: string | Uint8Array): Promise<void> {
  await directory(path.dirname(file));
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' }); await rename(temporary, file); }
  finally { await rm(temporary, { force: true }); }
}
async function read(file: string): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Only regular files are supported');
    return await handle.readFile();
  } finally { await handle.close(); }
}
function parse(text: string): Doc {
  return JSON.parse(text, (key, value: unknown) => {
    if (typeof value === 'string' && (key.endsWith('At') || key === 'timestamp') && /^\d{4}-\d\d-\d\dT/.test(value)) {
      const date = new Date(value);
      if (!Number.isNaN(date.getTime())) return date;
    }
    return value;
  }) as Doc;
}
function get(doc: unknown, key: string): unknown {
  return key.split('.').reduce<unknown>((value, part) => value == null ? undefined : object(value)[part], doc);
}
function set(doc: Doc, key: string, value: unknown, unset = false): void {
  const parts = key.split('.');
  if (parts.some(part => ['__proto__', 'prototype', 'constructor'].includes(part))) throw new Error('Unsafe document path');
  let target = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (target[part] == null) target[part] = /^\d+$/.test(parts[i + 1]!) ? [] : {};
    target = object(target[part]);
  }
  const leaf = parts.at(-1)!;
  if (unset) { if (Array.isArray(target)) target[Number(leaf)] = null; else delete target[leaf]; }
  else target[leaf] = clone(value);
}
const equal = (value: unknown, expected: unknown): boolean =>
  isDeepStrictEqual(value, expected) || (expected === null && value === undefined) ||
  (Array.isArray(value) && !Array.isArray(expected) && value.some(item => isDeepStrictEqual(item, expected)));
function condition(value: unknown, expected: unknown): boolean {
  if (!expected || typeof expected !== 'object' || expected instanceof Date || Array.isArray(expected)) return equal(value, expected);
  const entries = Object.entries(expected);
  if (!entries.some(([key]) => key.startsWith('$'))) return equal(value, expected);
  return entries.every(([op, operand]) => {
    switch (op) {
      case '$eq': return equal(value, operand);
      case '$ne': return !equal(value, operand);
      case '$exists': return (value !== undefined) === Boolean(operand);
      case '$lt': return value != null && (value as number) < (operand as number);
      case '$gt': return value != null && (value as number) > (operand as number);
      case '$lte': return value != null && (value as number) <= (operand as number);
      case '$gte': return value != null && (value as number) >= (operand as number);
      case '$size': return Array.isArray(value) && value.length === operand;
      case '$in': return (operand as unknown[]).some(item => equal(value, item));
      default: throw new Error(`Unsupported filter operator ${op}`);
    }
  });
}
function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return (value as Doc[]).some(item => matches(doc, item));
    if (key === '$and') return (value as Doc[]).every(item => matches(doc, item));
    if (key.startsWith('$')) throw new Error(`Unsupported filter operator ${key}`);
    return condition(get(doc, key), value);
  });
}
function apply(doc: Doc, update: Doc, inserted: boolean): Doc {
  const result = clone(doc);
  for (const [op, fields] of Object.entries(update)) for (const [key, value] of Object.entries(object(fields))) {
    const old = get(result, key);
    if (['$push', '$addToSet', '$pull'].includes(op) && old !== undefined && !Array.isArray(old)) throw new Error(`${op} requires an array field`);
    switch (op) {
      case '$set': set(result, key, value); break;
      case '$setOnInsert': if (inserted) set(result, key, value); break;
      case '$unset': set(result, key, undefined, true); break;
      case '$inc': {
        if (typeof value !== 'number' || !Number.isFinite(value) ||
            (old !== undefined && (typeof old !== 'number' || !Number.isFinite(old)))) throw new Error('$inc requires finite numbers');
        const sum = (old as number | undefined ?? 0) + value;
        if (!Number.isFinite(sum)) throw new Error('$inc result must be finite');
        set(result, key, sum); break;
      }
      case '$push': {
        let array = [...(old as unknown[] ?? [])];
        const spec = value && typeof value === 'object' ? object(value) : {};
        if ('$each' in spec && !Array.isArray(spec.$each)) throw new Error('$push $each requires an array');
        if ('$slice' in spec && (typeof spec.$slice !== 'number' || !Number.isInteger(spec.$slice))) throw new Error('$push $slice requires an integer');
        array.push(...('$each' in spec ? spec.$each as unknown[] : [value]));
        if (typeof spec.$slice === 'number') array = spec.$slice < 0 ? array.slice(spec.$slice) : array.slice(0, spec.$slice);
        set(result, key, array); break;
      }
      case '$addToSet': {
        const array = [...(old as unknown[] ?? [])];
        const items = value && typeof value === 'object' && Array.isArray(object(value).$each) ? object(value).$each as unknown[] : [value];
        for (const item of items) if (!array.some(existing => isDeepStrictEqual(existing, item))) array.push(item);
        set(result, key, array); break;
      }
      case '$pull': set(result, key, (old as unknown[] ?? []).filter(item => {
        const nested = value && typeof value === 'object' && Object.keys(value).some(k => !k.startsWith('$'));
        return !(nested ? matches(object(item), object(value)) : condition(item, value));
      })); break;
      default: throw new Error(`Unsupported update operator ${op}`);
    }
  }
  if (!isDeepStrictEqual(result._id, doc._id)) throw new Error('_id is immutable');
  return result;
}
function project(doc: Doc, projection?: Record<string, 0 | 1>): Doc {
  if (!projection) return clone(doc);
  if (Object.values(projection).some(value => value === 1)) {
    const result: Doc = projection._id === 0 ? {} : { _id: clone(doc._id) };
    for (const [key, value] of Object.entries(projection)) if (value && get(doc, key) !== undefined) set(result, key, get(doc, key));
    return result;
  }
  const result = clone(doc);
  for (const [key, value] of Object.entries(projection)) if (!value) set(result, key, undefined, true);
  return result;
}
async function post(options: OpenVikingDocStoreOptions, route: string): Promise<void> {
  if (!options.serverUrl) return;
  validateHttpServerUrl(options.serverUrl);
  const response = await (options.fetch ?? fetch)(`${options.serverUrl.replace(/\/$/, '')}${route}`, {
    method: 'POST', redirect: 'error', headers: options.apiKey ? { 'X-API-Key': options.apiKey } : {},
  });
  if (!response.ok) throw new Error(`OpenViking commit failed: ${response.status}`);
}

/** Filesystem-backed Host storage. Single-process serialization, not a distributed lock. */
export function createOpenVikingDocStore(options: OpenVikingDocStoreOptions): OpenVikingDocStore {
  const root = accountRoot(options);
  function sessionDir(id: unknown): string {
    if (typeof id !== 'string') throw new Error('Invalid sessionId');
    if (id.startsWith('s2:')) return path.join(root, 'user', decodeSessionId(id).userId, 'sessions', safeName(id));
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid standalone session identifier');
    return path.join(root, 'sessions', id);
  }
  function validateCollection(collection: string): void {
    if (!/^[A-Za-z0-9_-]+$/.test(collection)) throw new Error('Invalid collection name');
  }
  function location(collection: string, doc: Doc): string {
    validateCollection(collection);
    if (collection === 'sessions') return path.join(sessionDir(doc._id), '.meta.json');
    if (collection === 'subagent_runs') return path.join(sessionDir(doc.sessionId), 'subagents', `${safeName(doc._id)}.json`);
    return path.join(root, 'collections', safeName(collection), `${safeName(doc._id)}.json`);
  }
  function validateFilter(collection: string, filter: Doc): void {
    validateCollection(collection);
    if (collection !== 'sessions') return;
    if (typeof filter._id === 'string') sessionDir(filter._id);
    for (const key of ['$and', '$or']) if (Array.isArray(filter[key])) {
      for (const child of filter[key] as Doc[]) validateFilter(collection, child);
    }
  }
  async function load(collection: string): Promise<Doc[]> {
    validateCollection(collection);
    const docs: Doc[] = [];
    async function entries(dir: string) {
      try { await directory(dir, false); }
      catch (error) { if (missing(error)) return []; throw error; }
      const result = await readdir(dir, { withFileTypes: true });
      if (result.some(entry => entry.isSymbolicLink())) throw new Error('Symlink rejected in document tree');
      return result;
    }
    async function document(file: string): Promise<void> {
      let doc: Doc;
      try { doc = parse((await read(file)).toString()); }
      catch (error) { if (missing(error)) return; throw error; }
      if (doc._id === undefined || location(collection, doc) !== file) throw new Error('Document identity does not match canonical storage path');
      if (collection === 'sessions') {
        let lines = '';
        try { lines = (await read(path.join(path.dirname(file), 'messages.jsonl'))).toString(); }
        catch (error) { if (!missing(error)) throw error; }
        doc.messages = lines.split('\n').filter(Boolean).map(parse);
      }
      docs.push(doc);
    }
    async function sessions(dir: string): Promise<void> {
      for (const entry of await entries(dir)) {
        if (!entry.isDirectory()) continue;
        const session = path.join(dir, entry.name);
        if (collection === 'sessions') await document(path.join(session, '.meta.json'));
        else for (const run of await entries(path.join(session, 'subagents'))) {
          if (run.isFile() && run.name.endsWith('.json')) await document(path.join(session, 'subagents', run.name));
        }
      }
    }
    if (collection === 'sessions' || collection === 'subagent_runs') {
      await sessions(path.join(root, 'sessions'));
      const users = path.join(root, 'user');
      for (const user of await entries(users)) {
        if (!user.isDirectory()) throw new Error('Invalid user directory');
        validateUserId(user.name);
        await sessions(path.join(users, user.name, 'sessions'));
      }
    } else {
      const dir = path.join(root, 'collections', safeName(collection));
      for (const entry of await entries(dir)) {
        if (entry.isFile() && entry.name.endsWith('.json')) await document(path.join(dir, entry.name));
      }
    }
    return docs;
  }
  async function save(collection: string, doc: Doc): Promise<void> {
    const file = location(collection, doc);
    if (collection === 'sessions') {
      const { messages, ...meta } = doc;
      // The queue protects readers across both atomic file replacements.
      if (messages !== undefined && !Array.isArray(messages)) throw new Error('Session messages must be an array');
      const lines = (messages as unknown[] ?? []).map(message => JSON.stringify(message));
      await atomic(path.join(path.dirname(file), 'messages.jsonl'), lines.length ? lines.join('\n') + '\n' : '');
      await atomic(file, JSON.stringify(meta));
    } else await atomic(file, JSON.stringify(doc));
  }
  async function mutate(collection: string, filter: Doc, update: Doc, upsert = false) {
    validateFilter(collection, filter);
    const docs = await load(collection), before = docs.find(doc => matches(doc, filter));
    if (!before && !upsert) return { before: null, after: null };
    if (!before && docs.some(doc => isDeepStrictEqual(doc._id, filter._id))) throw duplicate();
    const seed: Doc = {};
    for (const [key, value] of Object.entries(filter)) if (!key.startsWith('$') && !(value && typeof value === 'object' && Object.keys(value).some(k => k.startsWith('$')))) set(seed, key, value);
    seed._id ??= randomUUID();
    const after = apply(before ?? seed, update, !before);
    await save(collection, after);
    return { before: before ?? null, after };
  }
  return {
    insertOne: (collection, doc) => serial(root, async () => {
      const inserted: Doc = { ...clone(doc), _id: doc._id ?? randomUUID() };
      if ((await load(collection)).some(existing => isDeepStrictEqual(existing._id, inserted._id))) throw duplicate();
      await save(collection, inserted);
    }),
    updateOne: (collection, filter, update, opts) => serial(root, async () => {
      const { before, after } = await mutate(collection, filter, update, opts?.upsert);
      return { matchedCount: before ? 1 : 0, modifiedCount: before && !isDeepStrictEqual(before, after) ? 1 : 0, upserted: !before && !!after };
    }),
    findOne: <T>(collection: string, filter: Doc, opts?: { projection?: Record<string, 0 | 1> }) => serial(root, async () => {
      validateFilter(collection, filter);
      const doc = (await load(collection)).find(doc => matches(doc, filter));
      return doc ? project(doc, opts?.projection) as T : null;
    }),
    find: <T>(collection: string, filter: Doc, opts?: { projection?: Record<string, 0 | 1>; sort?: Record<string, 1 | -1>; limit?: number }) => serial(root, async () => {
      validateFilter(collection, filter);
      let docs = (await load(collection)).filter(doc => matches(doc, filter));
      if (opts?.sort) docs.sort((a, b) => {
        for (const [key, order] of Object.entries(opts.sort!)) {
          const x = get(a, key) as number, y = get(b, key) as number;
          if (x < y) return -order; if (x > y) return order;
        }
        return 0;
      });
      if (opts?.limit) docs = docs.slice(0, opts.limit);
      return docs.map(doc => project(doc, opts?.projection) as T);
    }),
    findOneAndUpdate: <T>(collection: string, filter: Doc, update: Doc, opts?: { upsert?: boolean; returnDocument?: 'before' | 'after'; projection?: Record<string, 0 | 1> }) => serial(root, async () => {
      const result = await mutate(collection, filter, update, opts?.upsert);
      const doc = opts?.returnDocument === 'after' ? result.after : result.before;
      return doc ? project(doc, opts?.projection) as T : null;
    }),
    deleteMany: (collection, filter) => serial(root, async () => {
      validateFilter(collection, filter);
      const docs = (await load(collection)).filter(doc => matches(doc, filter));
      for (const doc of docs) {
        const file = location(collection, doc);
        await rm(file);
        if (collection === 'sessions') await rm(path.join(path.dirname(file), 'messages.jsonl'), { force: true });
      }
      return { deletedCount: docs.length };
    }),
    async commitSession(sessionId) {
      const info = { accountId: options.accountId ?? 'default', userId: decodeSessionId(sessionId).userId, sessionId };
      if (options.commitSession) await options.commitSession(info);
      else await post(options, `/api/v1/sessions/${encodeURIComponent(sessionId)}/commit`);
    },
  };
}

const transient = new Set(['node_modules', '.git', '.venv', '__pycache__', '.cache', '.tmp']);
async function copyTree(source: string, destination: string, filter = false, workspace = false): Promise<void> {
  await privateDirectory(destination);
  try { await directory(source, false); } catch (error) { if (missing(error)) return; throw error; }
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Symlinks are not allowed in OpenViking workspaces');
    if ((filter && transient.has(entry.name)) || (workspace && entry.name === 'memories')) continue;
    const from = path.join(source, entry.name), to = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyTree(from, to, filter);
    else if (entry.isFile()) {
      const stat = await lstat(from);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Only regular files are supported');
      await atomic(to, await read(from));
    }
    else throw new Error('Only regular files and directories are supported');
  }
}
// Preserve existing excluded data, never hydrating it or replacing it with execution artifacts.
async function preserveExcluded(source: string, destination: string, workspace: boolean): Promise<void> {
  try { await directory(source, false); } catch (error) { if (missing(error)) return; throw error; }
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name), to = path.join(destination, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Symlinks are not allowed in OpenViking workspaces');
    if (workspace && entry.name === 'memories') continue; // Canonical data lives in user/memories.
    if (transient.has(entry.name)) {
      if (!entry.isDirectory()) throw new Error('Excluded artifacts must be directories');
      await copyTree(from, to);
    } else if (entry.isDirectory()) {
      await preserveExcluded(from, to, false);
    }
  }
}
// A single owner may recover an interrupted directory publication. Never guess between
// multiple backups when the authoritative destination is absent.
async function recoverBackup(destination: string): Promise<void> {
  const parent = path.dirname(destination), name = path.basename(destination);
  await directory(parent);
  try { await directory(destination, false); return; }
  catch (error) { if (!missing(error)) throw error; }
  const backups = (await readdir(parent)).filter(entry => entry.startsWith(`${name}.bak-`) ||
    (entry.startsWith(`${name}.`) && /^[0-9a-f-]{36}\.old$/.test(entry.slice(name.length + 1))));
  if (backups.length > 1) throw new Error('Ambiguous OpenViking directory backups');
  if (backups.length) {
    const backup = path.join(parent, backups[0]!);
    await directory(backup, false);
    await rename(backup, destination);
  }
}
async function swapTree<T>(staged: string, destination: string, accept: () => Promise<T>): Promise<T> {
  await recoverBackup(destination);
  const backup = `${destination}.bak-${randomUUID()}`;
  let existed = false, published = false;
  try {
    try { await directory(destination, false); await rename(destination, backup); existed = true; }
    catch (error) { if (!missing(error)) throw error; }
    await rename(staged, destination);
    published = true;
    const result = await accept();
    // Publication has committed: stale-backup cleanup must not turn it into a failure.
    await rm(backup, { recursive: true, force: true }).catch(() => {});
    return result;
  } catch (error) {
    try {
      if (published) await rm(destination, { recursive: true, force: true });
      if (existed) await rename(backup, destination);
    } catch (recoveryError) { throw new AggregateError([error, recoveryError], 'OpenViking directory rollback failed'); }
    throw error;
  }
}
async function syncTree(source: string, destination: string, workspace = false, legacyExcluded?: string): Promise<void> {
  await recoverBackup(destination);
  const staged = `${destination}.${randomUUID()}.tmp`;
  try {
    await copyTree(source, staged, true, workspace);
    if (legacyExcluded) await preserveExcluded(legacyExcluded, staged, false);
    await preserveExcluded(destination, staged, workspace);
    await swapTree(staged, destination, async () => {});
  } finally { await rm(staged, { recursive: true, force: true }); }
}
/** Persistent Viking data is projected into a disposable, provider-isolated execution tree. */
export function createOpenVikingWorkspaceProvider(options: OpenVikingWorkspaceOptions): OpenVikingWorkspaceProvider {
  const root = accountRoot(options), agentDir = path.join(root, 'agent');
  const localRoot = path.resolve(options.localExecRootDir ?? path.join(options.rootDir, '.local-exec', options.accountId ?? 'default'));
  const inside = (a: string, b: string) => { const rel = path.relative(a, b); return !rel || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)); };
  if (inside(root, localRoot) || inside(localRoot, root)) throw new Error('Execution and persistent roots must be disjoint');
  const inner = options.innerProvider ?? (options.sandboxFactory ?? createLocalBwrapProvider)({ agentDir, workspacesRootDir: localRoot });
  const active = new Map<string, WorkspaceSession>();
  let closed = false, closing: Promise<void> | undefined;
  const userRoot = (id: string) => path.join(root, 'user', id);
  async function release(userId: string) {
    validateUserId(userId);
    return serial(localRoot, async () => {
      if (!active.has(userId)) return;
      await inner.release?.(userId);
      const local = path.join(localRoot, userId), persistent = userRoot(userId);
      await privateDirectory(local);
      // Publish canonical memories before removing any older workspace-local copy.
      await syncTree(path.join(local, 'memories'), path.join(persistent, 'memories'), false, path.join(persistent, 'workspace', 'memories'));
      await syncTree(local, path.join(persistent, 'workspace'), true);
      await rm(local, { recursive: true });
      active.delete(userId);
      const info = { accountId: options.accountId ?? 'default', userId };
      if (options.onCommit) await options.onCommit(info);
      else await post(options, `/api/v1/users/${encodeURIComponent(userId)}/commit`);
    });
  }
  return {
    name: 'openviking',
    ensure(userId) {
      validateUserId(userId);
      return serial(localRoot, async () => {
        if (closed) throw new Error('Workspace provider closed');
        if (active.has(userId)) return active.get(userId)!;
        await privateDirectory(localRoot); await directory(agentDir);
        const local = path.join(localRoot, userId), persistent = userRoot(userId);
        await recoverBackup(local);
        await privateDirectory(local);
        await recoverBackup(path.join(persistent, 'workspace'));
        await recoverBackup(path.join(persistent, 'memories'));
        const staged = `${local}.${randomUUID()}.tmp`;
        try {
          await copyTree(path.join(persistent, 'workspace'), staged, true, true);
          // Fold any older workspace-local memories into the canonical tree on release.
          await copyTree(path.join(persistent, 'workspace', 'memories'), path.join(staged, 'memories'), true);
          await copyTree(path.join(persistent, 'memories'), path.join(staged, 'memories'), true);
          // Keep the previous execution tree until the replacement sandbox is ready.
          const session = await swapTree(staged, local, async () => {
            try { return await inner.ensure(userId); }
            catch (error) { await inner.release?.(userId); throw error; }
          });
          active.set(userId, session);
          return session;
        } finally { await rm(staged, { recursive: true, force: true }); }
      });
    },
    release,
    close() {
      closed = true;
      return closing ??= (async () => {
        // Include any ensure already hydrating when close was requested.
        const users = await serial(localRoot, async () => [...active.keys()]);
        const results = await Promise.allSettled(users.map(release));
        try {
          const errors = results.filter(result => result.status === 'rejected').map(result => result.reason as unknown);
          if (errors.length) throw new AggregateError(errors, 'OpenViking workspace release failed');
        } finally { await inner.close?.(); }
      })();
    },
  };
}
