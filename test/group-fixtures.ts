import { createMemoryDocStore, type DocStore } from '@nia-teams/agent-core/host';
import { encodeGroupKey } from '../src/identity.js';
import type { ChannelChatType } from '../src/adapters/types.js';

export async function seedGroup(store: DocStore, botId: string, groupId: string, channel?: string, metadata?: Record<string, unknown>, channelChatType: ChannelChatType = 'private') {
  const now = new Date();
  await store.insertOne('groups', { _id: encodeGroupKey(botId, groupId), botId, groupId, channel, channelChatType, metadata,
    activeSessionSeq: 0, ingressEventIds: [], createdAt: now, updatedAt: now });
}
export async function groupStore(botId: string, groups: readonly string[], channel?: string) {
  const store = createMemoryDocStore();
  for (const groupId of groups) await seedGroup(store, botId, groupId, channel);
  return store;
}
