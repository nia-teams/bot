import type { AgentMessage } from '@nia-teams/agent-core';
import type { DocStore } from '@nia-teams/agent-core/host';
import type { ChannelChatType } from './adapters/types.js';
import { deriveWorkspaceKey, encodeGroupKey, encodeSessionId, validateGroupId } from './identity.js';

export interface GroupDoc {
  _id: string; botId: string; groupId: string; channel?: string; channelChatType: ChannelChatType;
  metadata?: Record<string, unknown>; activeSessionSeq: number; ingressEventIds: string[]; createdAt: Date; updatedAt: Date;
}
export type StoredMessage = AgentMessage & { meta?: Record<string, unknown> };
export interface SessionDoc {
  _id: string; messages?: StoredMessage[]; pendingInputs?: Array<{ metadata?: Record<string, unknown>; timestamp?: number }>; activeRun?: { holder?: string; expiresAt: Date };
  status?: string; lastInputTokens?: number; lastError?: unknown;
}
export function getGroup(store: DocStore, botId: string, groupId: string) {
  return store.findOne<GroupDoc>('groups', { _id: encodeGroupKey(botId, groupId) });
}
export function groupWorkspaceKey(group: Pick<GroupDoc, 'groupId' | 'metadata'>): string {
  return deriveWorkspaceKey(group.metadata?.parentGroupId === undefined ? group.groupId : validateGroupId(group.metadata.parentGroupId));
}
export function groupSessionId(group: GroupDoc): string {
  return encodeSessionId(group.botId, group.groupId, groupWorkspaceKey(group), group.activeSessionSeq);
}
export function shanghaiBoundary(now: Date): Date {
  // Shanghai civil time is UTC+08:00. Local 04:00 is UTC 20:00 on the preceding date.
  const day = 86_400_000, offset = 4 * 3_600_000;
  return new Date(Math.floor((now.getTime() + offset) / day) * day - offset);
}
export function actionable(meta: Record<string, unknown> | undefined): boolean {
  const control = meta?.framework as { silent?: boolean; paused?: boolean; role?: string } | undefined;
  return typeof meta?.eventId === 'string' && control?.silent !== true && control?.paused === undefined && control?.role !== 'assistant';
}
const estimate = (text: string) => {
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) ?? [];
  return Math.ceil((text.length - cjk.join('').length) / 4 + cjk.length * 1.5) + 8;
};
function shouldRoll(session: SessionDoc, now: Date, incomingText: string, contextWindow: number): boolean {
  if (session.pendingInputs?.length || (session.activeRun?.expiresAt && new Date(session.activeRun.expiresAt) > now)) return false;
  if (session.status === 'archived') return true;
  if (session.lastError) return true;
  const messages = session.messages ?? [];
  const tail = messages.at(-1);
  if (tail?.type !== 'assistant' || tail.toolCalls?.length) return false;
  let assistantIndex = messages.length - 1;
  for (; assistantIndex >= 0; assistantIndex--) {
    const m = messages[assistantIndex]!;
    if (m.type === 'assistant' && !m.toolCalls?.length && !m.meta?.isControlCheckpoint && !m.meta?.isPrefetch) break;
  }
  if (assistantIndex < 0) return false;
  const last = [...messages].reverse().find(m => (m.type === 'assistant' || m.type === 'tool') && !m.meta?.isControlCheckpoint);
  if (last && new Date(last.timestamp) < shanghaiBoundary(now)) return true;
  // The last measured prompt does not include the assistant reply it generated.
  const previous = session.lastInputTokens;
  const projected = (previous ?? 0) + (previous === undefined ? messages : messages.slice(assistantIndex))
    .reduce((total, message) => total + estimate(JSON.stringify(message)), 0) + estimate(incomingText);
  return projected >= Math.round(contextWindow * 0.6);
}
export async function rollGroupSession(store: DocStore, group: GroupDoc, now: Date, incomingText: string, contextWindow: number): Promise<GroupDoc> {
  const session = await store.findOne<SessionDoc>('sessions', { _id: groupSessionId(group) });
  if (!session || !shouldRoll(session, now, incomingText, contextWindow)) return group;
  if (session.status !== 'archived') {
    const archived = await store.updateOne('sessions', { _id: session._id, 'pendingInputs.0': { $exists: false },
      $or: [{ activeRun: null }, { 'activeRun.expiresAt': { $lte: now } }] }, { $set: { status: 'archived', updatedAt: now }, $unset: { activeRun: '' } });
    if (!archived.matchedCount) return group;
  }
  const updated = await store.findOneAndUpdate<GroupDoc>('groups', { _id: group._id, activeSessionSeq: group.activeSessionSeq },
    { $inc: { activeSessionSeq: 1 }, $set: { updatedAt: now } }, { returnDocument: 'after' });
  return updated ?? (await getGroup(store, group.botId, group.groupId))!;
}
