import { createHash } from 'node:crypto';
/** Safe, case-sensitive external IDs. No lossy sanitize. */
export function validateUserId(userId: string): string {
  if (typeof userId !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?$/.test(userId)) {
    throw new Error('userId must be 1–63 safe ASCII identifier characters, with alphanumeric ends');
  }
  return userId;
}
export const derivePvName = (userId: string): string => {
  validateUserId(userId);
  // Use short DNS-safe IDs directly; disjoint prefixes separate them from hashed IDs.
  return /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/.test(userId)
    ? `afs-user-${userId}`
    : `afs-id-${createHash('sha256').update(userId).digest('hex').slice(0, 48)}`;
};
export const deriveSpacePath = (userId: string): string => `/agentic-user-${validateUserId(userId)}/`;
function encode(value: string): string {
  if (!value || Buffer.from(value).toString('utf8') !== value) throw new Error('Invalid identity');
  return Buffer.from(value).toString('base64url');
}
export function validateGroupId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.trim() !== value || [...value].length > 256 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid groupId');
  encode(value);
  return value;
}
export function deriveWorkspaceKey(rootGroupId: string): string {
  validateGroupId(rootGroupId);
  try { return validateUserId(rootGroupId); }
  catch { return `g-${createHash('sha256').update(rootGroupId).digest('hex').slice(0, 48)}`; }
}
export function encodeGroupKey(botId: string, groupId: string): string {
  return `g1:${encode(botId)}:${encode(validateGroupId(groupId))}`;
}
export function encodeSessionId(botId: string, groupId: string, workspaceKey = deriveWorkspaceKey(groupId), seq = 0): string {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Invalid session sequence');
  return `s2:${encode(botId)}:${encode(validateGroupId(groupId))}:${encode(validateUserId(workspaceKey))}:${seq}`;
}
export function decodeSessionId(sessionId: string): { botId: string; groupId: string; workspaceKey: string; userId: string; seq: number } {
  const parts = /^s2:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+):([A-Za-z0-9_-]+):(0|[1-9][0-9]*)$/.exec(sessionId);
  if (!parts) throw new Error('Invalid sessionId');
  const decode = (i: number) => Buffer.from(parts[i]!, 'base64url').toString('utf8');
  const [botId, groupId, workspaceKey, seq] = [decode(1), decode(2), decode(3), Number(parts[4])] as const;
  if (encodeSessionId(botId, groupId, workspaceKey, seq) !== sessionId) throw new Error('Noncanonical sessionId');
  return { botId, groupId, workspaceKey, userId: workspaceKey, seq };
}
