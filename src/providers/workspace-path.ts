import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';

export function validateWorkspacePath(value: unknown, write = false): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0') || value.includes('\\')) throw new Error('Invalid absolute path');
  if (value.split('/').some(part => part === '..')) throw new Error('Path traversal rejected');
  const normalized = path.posix.normalize(value);
  if (!(normalized === '/workspace' || normalized.startsWith('/workspace/') ||
    (!write && (normalized === '/agent' || normalized.startsWith('/agent/'))))) throw new Error('Path outside permitted mount');
  return normalized;
}

/** Reject directory paths that traverse workspace symlinks. This is
 * for trusted host execution only: Node has no portable openat, so it does not
 * provide a race-proof boundary against another process with the service UID. */
export async function localDirectory(target: string): Promise<string> {
  const st = await lstat(target);
  if (!st.isDirectory() || await realpath(target) !== target) throw new Error('Expected a real directory without symlinks');
  return target;
}
