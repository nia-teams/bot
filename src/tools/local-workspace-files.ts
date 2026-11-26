import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { localDirectory } from '../providers/workspace-path.js';
import type { WorkspaceMounts } from '../providers/types.js';

const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** The tool boundary validates virtual paths before translation. */
async function localFile(mounts: WorkspaceMounts, virtualPath: string): Promise<string> {
  const [, mount, ...parts] = virtualPath.split('/');
  const target = path.join(mount === 'agent' ? mounts.agentDir : mounts.workspaceDir, ...parts);
  await localDirectory(path.dirname(target));
  return target;
}
async function regular<T>(file: string, flags: number, work: (handle: FileHandle, size: number) => Promise<T>): Promise<T> {
  const handle = await open(file, flags | noFollow, 0o600);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a regular file with exactly one link');
    return await work(handle, stat.size);
  } finally { await handle.close(); }
}
async function readBounded(handle: FileHandle, limit: number, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  do {
    signal?.throwIfAborted();
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - size));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, size);
    if (bytesRead === 0) break;
    size += bytesRead;
    if (size > limit) throw new Error(`File exceeds ${limit} bytes`);
    chunks.push(chunk.subarray(0, bytesRead));
  } while (size <= limit);
  return Buffer.concat(chunks, size);
}
export async function withLocalRead<T>(mounts: WorkspaceMounts, virtualPath: string,
  read: (bounded: (limit: number) => Promise<Buffer>, handle: FileHandle, size: number) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const file = await localFile(mounts, virtualPath);
  return regular(file, constants.O_RDONLY, (handle, size) => read(limit => readBounded(handle, limit, signal), handle, size));
}

async function withTemporaryFile(target: string, data: Uint8Array, publish: (tmp: string) => Promise<void>, signal?: AbortSignal) {
  const tmp = path.join(path.dirname(target), `.stage-${randomBytes(24).toString('hex')}`);
  const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
  try {
    try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
    signal?.throwIfAborted();
    await publish(tmp);
  } finally { await unlink(tmp).catch(() => {}); }
}
const textLimit = 1024 * 1024;
export function decodeWorkspaceText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}
export async function localWorkspaceText(mounts: WorkspaceMounts, input: {
  op: 'read' | 'write' | 'edit' | 'init'; path: string; content?: string; old?: string;
}, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const file = await localFile(mounts, input.path);
  if (input.op === 'init') {
    await withTemporaryFile(file, Buffer.from(input.content ?? ''), async tmp => {
      try { await link(tmp, file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }, signal);
  }
  const readText = async (handle: FileHandle) => decodeWorkspaceText(await readBounded(handle, textLimit, signal)).replace(/\r\n?/g, '\n');
  if (input.op === 'read') return regular(file, constants.O_RDONLY, readText);
  if (input.op === 'init') {
    // A concurrent publish may briefly keep the initialization temp file linked.
    // Verify the actual opened file rather than requiring nlink === 1 for this read.
    const handle = await open(file, constants.O_RDONLY | noFollow);
    try {
      if (!(await handle.stat()).isFile()) throw new Error('Expected a regular file');
      return await readText(handle);
    } finally { await handle.close(); }
  }
  return regular(file, constants.O_RDWR | (input.op === 'write' ? constants.O_CREAT : 0), async handle => {
    let text = input.content ?? '';
    if (input.op === 'edit') {
      const old = input.old ?? '';
      const previous = await readText(handle);
      const start = previous.indexOf(old);
      if (!old || start === -1 || previous.indexOf(old, start + old.length) !== -1) throw new Error('edit requires exactly one match');
      text = previous.slice(0, start) + text + previous.slice(start + old.length);
    }
    const bytes = Buffer.from(text);
    if (bytes.length > textLimit) throw new Error('Text exceeds 1 MiB');
    signal?.throwIfAborted();
    await handle.writeFile(bytes);
    await handle.truncate(bytes.length);
    return 'ok';
  });
}

export async function publishLocalInboxFile(mounts: WorkspaceMounts, name: string, data: Uint8Array, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const inbox = path.join(await localDirectory(mounts.workspaceDir), 'inbox');
  await mkdir(inbox, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const target = await localFile(mounts, `/workspace/inbox/${name}`);
  await withTemporaryFile(target, data, tmp => rename(tmp, target), signal);
}
export async function localInboxEntry(mounts: WorkspaceMounts, name: string, limit?: number, signal?: AbortSignal): Promise<true | Buffer | undefined> {
  try {
    return await withLocalRead(mounts, `/workspace/inbox/${name}`, async (read, _handle, size) => {
      if (limit === undefined) return true;
      if (size > limit) throw new Error(`File exceeds ${limit} bytes`);
      return read(limit);
    }, signal);
  } catch (error) { if (!missing(error)) throw error; }
}
