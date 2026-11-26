import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentHooks, AgentMessage } from '@nia-teams/agent-core';
import type { AgentConfig, ResolveAgentConfig } from '@nia-teams/agent-core/host';
import type { AgentHost } from '@nia-teams/agent-core/host';
import { encodeGroupKey, validateGroupId } from './identity.js';
import type { DocStore } from '@nia-teams/agent-core/host';
import { validateChannel, type EndpointRegistry } from './adapters/registry.js';
import { CORE_OUTBOUND_TYPES, type CoreOutboundTypeName, type ChannelChatType } from './adapters/types.js';
import { actionable, getGroup, groupSessionId, rollGroupSession, type GroupDoc, type SessionDoc, type StoredMessage } from './groups.js';
const SESSION_GATE = Symbol('session gate paired contract');
const HOST_SESSION_GATE = Symbol('host session gate capability');
const RESOLVER_SESSION_GATE = Symbol('resolver session gate capability');
type GateResolver = ResolveAgentConfig & { readonly [RESOLVER_SESSION_GATE]?: boolean };
type GateHooks = AgentHooks & { [SESSION_GATE]?: true };
type Formatter = NonNullable<AgentConfig['formatMessagesForLLM']>;
type GateFormatter = Formatter & { [SESSION_GATE]?: true };

/** Exact exported projection or the resolver's validated composition; arbitrary wrappers are not trusted. */
export function isSessionGateMessageProjector(format: AgentConfig['formatMessagesForLLM']): boolean {
  return (Array.isArray(format) ? format : format ? [format] : [])
    .some(fn => fn === projectIngressMessage || (fn as GateFormatter)[SESSION_GATE]);
}

export function validateSessionGateContract(hooks: AgentConfig['hooks'], format: AgentConfig['formatMessagesForLLM']): boolean {
  const gated = (Array.isArray(hooks) ? hooks : hooks ? [hooks] : []).some(hook => (hook as GateHooks)[SESSION_GATE]);
  const projected = isSessionGateMessageProjector(format);
  if (gated !== projected) throw new Error('createSessionGateHooks() and projectIngressMessage must be configured together as a paired contract');
  return gated;
}
/** Preserve the contract on the resolver's metadata-enriching projection. */
export function composeSessionGateProjection<T extends Formatter>(format: T, enabled: boolean): T {
  if (enabled) Object.defineProperty(format, SESSION_GATE, { value: true });
  return format;
}
/** Deployment-derived metadata only: dynamic hooks are validated when a turn resolves. */
export function withSessionGateCapability(resolve: ResolveAgentConfig, hooks: AgentConfig['hooks'] | ((...args: never[]) => unknown),
  format: AgentConfig['formatMessagesForLLM']): ResolveAgentConfig {
  const enabled = typeof hooks === 'function' ? isSessionGateMessageProjector(format) : validateSessionGateContract(hooks, format);
  Object.defineProperty(resolve, RESOLVER_SESSION_GATE, { value: enabled });
  return resolve;
}
/** Bind framework resolver metadata, or an explicit capability asserted by trusted custom composition. */
export function bindSessionGateHost<T extends Pick<AgentHost, 'injectMessage'>>(host: T, resolve: ResolveAgentConfig | boolean): T {
  const capability = typeof resolve === 'boolean' ? resolve : (resolve as GateResolver)[RESOLVER_SESSION_GATE];
  if (typeof capability !== 'boolean') {
    throw new Error('bindSessionGateHost requires createResolveAgentConfig capability metadata or an explicit boolean');
  }
  Object.defineProperty(host, HOST_SESSION_GATE, { value: capability });
  return host;
}
export interface IngressAttachment {
  kind: 'image' | 'file' | 'audio' | 'media';
  key: string;
  name?: string;
  mimeType?: string;
  eventId?: string;
  mediaUrl?: string;
  hasTranscript?: boolean;
}
export function validateAttachments(value: unknown): asserts value is IngressAttachment[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 16) throw new Error('Invalid attachments (maximum 16)');
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        !['image', 'file', 'audio', 'media'].includes(item.kind)) throw new Error('Invalid attachment kind');
    if (item.hasTranscript !== undefined && typeof item.hasTranscript !== 'boolean') throw new Error('Invalid attachment transcript flag');
    for (const key of ['key', 'name', 'mimeType', 'eventId', 'mediaUrl']) {
      const field = item[key];
      if (field === undefined && key !== 'key') continue;
      if (typeof field !== 'string' || !field.trim() || field.length > (key === 'mediaUrl' ? 4096 : 256) || /[\x00-\x1f\x7f]/.test(field)) throw new Error('Invalid attachment descriptor');
    }
    if (Object.keys(item).some(key => !['kind', 'key', 'name', 'mimeType', 'eventId', 'mediaUrl', 'hasTranscript'].includes(key))) throw new Error('Unknown attachment field');
  }
}
export interface IngressEvent {
  botId: string; groupId: string; channel?: string; channelChatType: ChannelChatType;
  userId: string; userName: string; eventId: string; content: string;
  contentType?: CoreOutboundTypeName; mediaUrl?: string; fileName?: string; attachments?: IngressAttachment[];
  addressed?: boolean; timestamp?: number; metadata?: Record<string, unknown>;
  eventType?: string; role?: 'user' | 'assistant' | 'system'; silent?: boolean; paused?: boolean;
  accountId?: string; traceId?: string;
}
export type ControlEvent = Omit<IngressEvent, 'channel' | 'channelChatType' | 'metadata'>;
export const RESERVED_METADATA_KEYS = ['userId', 'userName', 'eventSource', 'eventType', 'avatarUrl', 'bio', 'context',
  'framework', 'channel', 'channelChatType', 'groupId', 'eventId', 'botId', 'attachments', 'workspaceAttachments', 'accountId', 'traceId', 'role', 'silent', 'paused', 'timestamp', 'isPrefetch', 'isControlCheckpoint'] as const;
export function validateControlFields(event: { role?: unknown; silent?: unknown; paused?: unknown; accountId?: unknown; traceId?: unknown }) {
  if (event.role !== undefined && (typeof event.role !== 'string' || !['user', 'assistant', 'system'].includes(event.role))) throw new Error('Invalid role');
  for (const flag of [event.silent, event.paused]) if (flag !== undefined && typeof flag !== 'boolean') throw new Error('Invalid flag');
  for (const id of [event.accountId, event.traceId]) if (id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 512)) throw new Error('Invalid context');
}
export function validateIngressEvent(event: IngressEvent): void {
  for (const value of [event.botId, event.userId, event.eventId]) validateGroupId(value);
  validateGroupId(event.groupId);
  if (event.channel !== undefined) validateChannel(event.channel);
  if (event.channelChatType !== 'private' && event.channelChatType !== 'group') throw new Error('Invalid channelChatType');
  if (typeof event.userName !== 'string' || !event.userName.trim() || Buffer.byteLength(event.userName) > 256 ||
      typeof event.content !== 'string' || Buffer.byteLength(event.content) > 1024 * 1024) throw new Error('Invalid event');
  if (event.eventType !== undefined) validateGroupId(event.eventType);
  if (event.addressed !== undefined && typeof event.addressed !== 'boolean') throw new Error('Invalid addressed');
  if (event.timestamp !== undefined && (!Number.isSafeInteger(event.timestamp) || event.timestamp < 0 || event.timestamp > 8.64e15)) throw new Error('Invalid timestamp');
  if (event.contentType !== undefined && !CORE_OUTBOUND_TYPES.includes(event.contentType)) throw new Error('Invalid contentType');
  for (const [value, max] of [[event.mediaUrl, 4096], [event.fileName, 256]] as const) if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value))) throw new Error('Invalid media descriptor');
  validateControlFields(event);
  validateAttachments(event.attachments);
  if (event.metadata !== undefined) {
    if (!event.metadata || ![Object.prototype, null].includes(Object.getPrototypeOf(event.metadata)) || Buffer.byteLength(JSON.stringify(event.metadata)) > 64 * 1024) throw new Error('Invalid metadata');
    if (RESERVED_METADATA_KEYS.some(key => Object.hasOwn(event.metadata!, key))) throw new Error('Reserved metadata identity field');
    if (Object.hasOwn(event.metadata, 'parentGroupId')) validateGroupId(event.metadata.parentGroupId);
  }
}
export interface IngressDeps {
  botId: string; host: Pick<AgentHost, 'injectMessage'>; docStore: DocStore; endpoints?: EndpointRegistry;
  contextWindow?: number; now?: () => Date; groupPolicy?: 'mention-silent' | 'mention-only' | 'always';
}
export interface IngressResult { sessionId: string; eventId: string; timestamp: number; rolledOver: boolean; deduplicated?: true }
export async function handleIngressEvent(event: IngressEvent, deps: IngressDeps): Promise<IngressResult | { ignored: true }> {
  validateIngressEvent(event);
  return acceptEvent(event, deps, false);
}
export async function handleControlEvent(event: ControlEvent, deps: IngressDeps) {
  const group = await getGroup(deps.docStore, event.botId, event.groupId);
  if (!group) throw new Error('Unknown control group');
  return acceptEvent({ ...event, channel: group.channel, channelChatType: group.channelChatType, metadata: group.metadata }, deps, true);
}
// Without a multi-collection transaction, serialize group assignment through the
// session write. The bounded lease lets a replica recover after a stopped worker.
type AssignedGroup = GroupDoc & { ingressAssignment?: { token: string; expiresAt: Date; eventId?: string; seq?: number } };
async function acquireAssignment(store: DocStore, groupKey: string, token: string): Promise<AssignedGroup> {
  const deadline = Date.now() + 15_000;
  do {
    const now = new Date();
    const group = await store.findOneAndUpdate<AssignedGroup>('groups', { _id: groupKey,
      $or: [{ ingressAssignment: { $exists: false } }, { 'ingressAssignment.expiresAt': { $lte: now } }] },
    { $set: { 'ingressAssignment.token': token, 'ingressAssignment.expiresAt': new Date(now.getTime() + 60_000) } }, { returnDocument: 'after' });
    if (group) return group;
    await delay(10);
  } while (Date.now() < deadline);
  throw new Error('Group ingress is busy');
}
async function acceptEvent(event: IngressEvent, deps: IngressDeps, control: boolean): Promise<IngressResult | { ignored: true }> {
  validateIngressEvent(event);
  if (event.botId !== deps.botId) throw new Error('Wrong bot identity');
  if (event.channel !== undefined && !deps.endpoints?.get(event.channel)) throw new Error('Endpoint not registered');
  const { docStore } = deps;
  const now = deps.now?.() ?? new Date();
  const groupPolicy = deps.groupPolicy ?? 'mention-silent';
  const unaddressed = event.channelChatType === 'group' && event.addressed === false && event.silent !== true;
  const effectiveSilent = unaddressed && groupPolicy === 'mention-silent' ? true : event.silent;
  let group = await getGroup(docStore, event.botId, event.groupId);
  const checkBinding = (group: GroupDoc) => {
    if (group.channel !== event.channel || group.channelChatType !== event.channelChatType ||
        (event.metadata?.parentGroupId !== undefined && event.metadata.parentGroupId !== group.metadata?.parentGroupId)) throw new Error('Group routing is immutable');
  };
  if (group) checkBinding(group);
  if (!['mention-only', 'mention-silent', 'always'].includes(groupPolicy)) throw new Error('Invalid group policy');
  if (unaddressed && groupPolicy === 'mention-only') return { ignored: true };
  if (event.paused !== undefined || effectiveSilent === true || event.role === 'assistant') {
    if ((deps.host as typeof deps.host & { [HOST_SESSION_GATE]?: boolean })[HOST_SESSION_GATE] !== true) {
      throw new Error('Session gate control event (paused/silent/assistant) requires both createSessionGateHooks() and projectIngressMessage to be configured');
    }
  }
  if (!group) {
    group = { _id: encodeGroupKey(event.botId, event.groupId), botId: event.botId, groupId: event.groupId,
      ...(event.channel === undefined ? {} : { channel: event.channel }), channelChatType: event.channelChatType,
      ...(event.metadata ? { metadata: event.metadata } : {}), activeSessionSeq: 0, ingressEventIds: [], createdAt: now, updatedAt: now };
    try { await docStore.insertOne('groups', { ...group }); }
    catch (err) {
      // Verify the winning insert, including stores without numeric error codes.
      group = await getGroup(docStore, event.botId, event.groupId);
      if (!group) throw err;
    }
  }
  const timestamp = event.timestamp ?? now.getTime();
  const framework = { role: event.role ?? 'user', silent: effectiveSilent ?? (event.role === 'assistant'),
    ...(event.paused === undefined ? {} : { paused: event.paused }) };
  const assignment = randomUUID();
  const assignmentFilter = { _id: group._id, 'ingressAssignment.token': assignment };
  const assigned = await acquireAssignment(docStore, group._id, assignment);
  group = assigned;
  const stranded = assigned.ingressAssignment;
  let releaseAssignment = stranded?.eventId === undefined;
  try {
    checkBinding(group);
    if (stranded?.eventId !== undefined && stranded.seq !== undefined) {
      // Reconcile the old journal before assigning another event to this lease.
      const priorId = groupSessionId({ ...group, activeSessionSeq: stranded.seq });
      const receipt = await sessionHasEvent(docStore, priorId, stranded.eventId) && !group.ingressEventIds.includes(stranded.eventId)
        ? [...group.ingressEventIds, stranded.eventId].slice(-1024) : undefined;
      const { matchedCount } = await docStore.updateOne('groups', assignmentFilter, {
        ...(receipt ? { $set: { ingressEventIds: receipt } } : {}),
        $unset: { 'ingressAssignment.eventId': '', 'ingressAssignment.seq': '' },
      });
      if (!matchedCount) throw new Error('Group assignment lease lost');
      if (receipt) group.ingressEventIds = receipt;
    }
    releaseAssignment = true;
    const duplicate = (): IngressResult => ({ sessionId: groupSessionId(group!), eventId: event.eventId, timestamp, rolledOver: false, deduplicated: true });
    if (group.ingressEventIds.includes(event.eventId)) return duplicate();
    const initialSeq = group.activeSessionSeq;
    const attachments = event.attachments ?? (event.mediaUrl ? [{ kind: event.contentType === 'image' || event.contentType === 'audio' ? event.contentType : event.contentType === 'video' ? 'media' : 'file',
      key: event.eventId, mediaUrl: event.mediaUrl, name: event.fileName } satisfies IngressAttachment] : undefined);
    if (!control && actionable({ eventId: event.eventId, framework })) {
      const descriptors = event.metadata !== undefined || attachments?.length
        ? JSON.stringify({ metadata: event.metadata, attachments }) : '';
      group = await rollGroupSession(docStore, group, now, event.content + descriptors, deps.contextWindow ?? 200_000);
    }
    if (group.ingressEventIds.includes(event.eventId)) return duplicate();
    const sessionId = groupSessionId(group);
    const { matchedCount } = await docStore.updateOne('groups', { ...assignmentFilter, activeSessionSeq: group.activeSessionSeq }, {
      $set: { 'ingressAssignment.eventId': event.eventId, 'ingressAssignment.seq': group.activeSessionSeq },
    });
    if (!matchedCount) throw new Error('Group assignment lease lost');
    const meta = { ...event.metadata, eventId: event.eventId, botId: event.botId, groupId: event.groupId, channel: event.channel,
      channelChatType: event.channelChatType, timestamp, framework, userId: event.userId, userName: event.userName,
      ...(event.contentType ? { contentType: event.contentType } : {}), ...(attachments?.length ? { attachments } : {}),
      ...(event.accountId ? { accountId: event.accountId } : {}), ...(event.traceId ? { traceId: event.traceId } : {}) };
    const eventType = event.eventType ?? 'message';
    const rolledOver = initialSeq !== group.activeSessionSeq;
    const receipts = group.ingressEventIds;
    const finishAssignment = (persisted: boolean) => docStore.updateOne('groups', assignmentFilter, {
      ...(persisted ? { $set: { updatedAt: now, ingressEventIds: [...receipts, event.eventId].slice(-1024) } } : {}),
      $unset: { ingressAssignment: '' },
    });
    // Keep the journal if either the outcome check or receipt commit throws.
    releaseAssignment = false;
    let resultTimestamp = timestamp;
    try {
      if (!(framework.silent && event.paused === undefined && await appendQuietEvent(docStore, sessionId, {
        type: 'event', eventType, content: event.content, timestamp: new Date(timestamp), meta,
      }, now))) {
        const result = await deps.host.injectMessage({ sessionId, ...hostEventIdentity(event.eventId), userId: event.userId, userName: event.userName,
          content: event.content, eventType, metadata: meta });
        resultTimestamp = event.timestamp ?? result.timestamp;
      }
    } catch (err) {
      // A write may have succeeded before throwing. Only the lease holder can
      // commit its receipt, and a confirmed miss must leave other receipts alone.
      await finishAssignment(await sessionHasEvent(docStore, sessionId, event.eventId));
      throw err;
    }
    await finishAssignment(true);
    return { sessionId, eventId: event.eventId, timestamp: resultTimestamp, rolledOver };
  } finally {
    if (releaseAssignment) await docStore.updateOne('groups', assignmentFilter, { $unset: { ingressAssignment: '' } });
  }
}
async function sessionHasEvent(store: DocStore, sessionId: string, eventId: string): Promise<boolean> {
  const session = await store.findOne<SessionDoc>('sessions', { _id: sessionId });
  return !!(session?.messages?.some(message => message.type === 'event' && message.meta?.eventId === eventId) ||
    session?.pendingInputs?.some(input => input.metadata?.eventId === eventId));
}
// An idle silent event is context, not a turn. Atomically append a settled tail
// without waking Host. If Host owns the session, its ordered input queue wins.
async function appendQuietEvent(store: DocStore, sessionId: string, event: StoredMessage, now: Date): Promise<boolean> {
  const doc = await store.findOne<SessionDoc>('sessions', { _id: sessionId });
  const checkpoint: StoredMessage = { type: 'assistant', content: null, timestamp: now, meta: { isControlCheckpoint: true } };
  if (!doc) {
    try { await store.insertOne('sessions', { _id: sessionId, messages: [event, checkpoint], createdAt: now, updatedAt: now }); return true; }
    catch (error) {
      const winner = await store.findOne<SessionDoc>('sessions', { _id: sessionId });
      if (!winner) throw error;
      return winner.messages?.some(m => m.type === 'event' && m.meta?.eventId === event.meta?.eventId) ?? false;
    }
  }
  const tail = doc.messages?.at(-1);
  if (doc.status === 'archived' || doc.pendingInputs?.length || doc.activeRun || (tail && (tail.type !== 'assistant' || tail.toolCalls?.length))) return false;
  const filter = { _id: sessionId, status: doc.status ?? { $exists: false }, activeRun: null, 'pendingInputs.0': { $exists: false },
    messages: doc.messages ?? { $exists: false } };
  // Drop the previous silent checkpoint; only one is needed to settle the tail.
  const prior = tail?.meta?.isControlCheckpoint ? doc.messages!.slice(0, -1) : doc.messages ?? [];
  return (await store.updateOne('sessions', filter, { $set: { messages: [...prior, event, checkpoint], updatedAt: now } })).matchedCount === 1;
}
// The host package exposes its queue ID under its own wire name.
const hostEventIdentity = (eventId: string) => ({ messageId: eventId });
export function createIngress(deps: IngressDeps & { authenticate: (event: IngressEvent, proof: unknown) => Promise<void> }) {
  return async (event: IngressEvent, proof?: unknown) => {
    validateIngressEvent(event);
    await deps.authenticate(event, proof);
    return handleIngressEvent(event, deps);
  };
}

/** Control state is an ordered fact in Host-owned history, not a second session store.
 * fetchNew already persists inputs under the Host lease before afterFetch runs.
 */
function replayIngress(messages: readonly AgentMessage[]) {
  let paused = false;
  let activeTrigger: Record<string, unknown> | undefined;
  for (const message of messages) {
    if (message.type === 'assistant') {
      // Tool-call snapshots are not completed replies: the next iteration must
      // still synthesize a response after tool results, including on recovery.
      if (!message.toolCalls?.length) activeTrigger = undefined;
      continue;
    }
    // Internal tool.result events have no ingress metadata and are not user triggers.
    if (message.type !== 'event' || (message.eventType === 'tool.result' && !message.meta?.framework)) continue;
    const meta = message.meta ?? {};
    const control = meta.framework as { paused?: boolean; silent?: boolean; role?: string } | undefined;
    if (control?.paused === true) { paused = true; activeTrigger = undefined; }
    else if (control?.paused === false) paused = false;
    if (!paused && (actionable(meta) || (!control && !message.meta) || (control?.paused === false && !control.silent && control.role !== 'assistant'))) activeTrigger = meta;
  }
  return { paused, activeTrigger };
}
/** Stateless ordered paused/silent policy. Must be paired with projectIngressMessage. */
export function createSessionGateHooks(onTrigger: (meta: Record<string, unknown>) => void = () => {}): AgentHooks {
  return { [SESSION_GATE]: true, beforeTurn(state) {
    // Do not exit here: queued resume events must first pass through fetchNew.
    const replay = replayIngress(state.messages);
    onTrigger(replay.paused ? {} : replay.activeTrigger ?? {});
  }, afterFetch(state) {
    // agent-core 0.1.0 appends fetchNew() to messages before this hook,
    // including on recovery when newMessages is empty. History is authoritative.
    const replay = replayIngress(state.messages);
    onTrigger(replay.paused ? {} : replay.activeTrigger ?? {});
    if (replay.paused || !replay.activeTrigger) {
      // Host considers only a terminal assistant tail settled. A no-content
      // completion checkpoint prevents recovery scans from generating replies.
      const tail = state.messages.at(-1);
      if (tail?.type !== 'assistant' || tail.toolCalls?.length) {
        state.pending.push({ type: 'assistant', content: null, timestamp: new Date(), turnId: state.turnId, meta: { isControlCheckpoint: true } } satisfies StoredMessage as StoredMessage);
      }
      state.exit = { kind: 'skip' };
    }
  }, afterLLM(state) {
    // agent-core skips persistPending() for an otherwise empty terminal LLM
    // response when it is the only pending message. Replace that transient
    // assistant with a settled checkpoint so the runtime takes its normal
    // persist-and-fetch path and session recovery sees a terminal tail.
    if (state.pending.length !== 1) return;
    const last = state.pending[0];
    if (last?.type === 'assistant' && !last.content && !last.reasoning && !last.toolCalls?.length) {
      state.pending[0] = {
        type: 'assistant', content: null, timestamp: last.timestamp, turnId: state.turnId,
        meta: { ...(last as StoredMessage).meta, isControlCheckpoint: true },
      } satisfies StoredMessage as StoredMessage;
    }
  }, afterPersist(state) {
    // agent-core 0.1.0 checks exit immediately after interleavePersist and
    // after this hook, before the next LLM iteration. Reassert takeover from
    // the same persisted history; never override an abort/error exit.
    if (replayIngress(state.messages).paused) {
      onTrigger({});
      state.exit ??= { kind: 'done' };
    }
  } } as GateHooks;
}
export function projectIngressMessage(messages: AgentMessage[]): Promise<AgentMessage[]>;
export function projectIngressMessage(message: AgentMessage): AgentMessage;
export function projectIngressMessage(message: AgentMessage | AgentMessage[]): AgentMessage | Promise<AgentMessage[]> {
  if (Array.isArray(message)) return Promise.resolve(message
    .filter(entry => !(entry.type === 'assistant' && (entry as StoredMessage).meta?.isControlCheckpoint))
    .map(entry => projectIngressMessage(entry)));
  if (message.type !== 'event') return message;
  const control = message.meta?.framework as { role?: string; paused?: boolean; silent?: boolean } | undefined;
  if (control?.role === 'assistant') return { type: 'assistant', content: message.content, timestamp: message.timestamp };
  if (control?.silent && message.attachments) {
    const { attachments: _attachments, ...textMessage } = message;
    return textMessage;
  }
  // System wakeups remain structured events: not elevated to the deployment's system prompt.
  return message;
}

/** Trusted identity context and fail-closed guard; application policy remains opt-in. */
export function createTriggerContextHooks(onTrigger: (meta: Record<string, unknown>) => void, sessionGate = false): AgentHooks {
  const update = (messages: readonly AgentMessage[]) => {
    if (!sessionGate && messages.some(message => {
      if (message.type !== 'event') return false;
      const control = message.meta?.framework as { paused?: boolean; silent?: boolean; role?: string } | undefined;
      return control && (control.paused !== undefined || control.silent === true || control.role === 'assistant');
    })) throw new Error('Persisted session gate control event requires both createSessionGateHooks() and projectIngressMessage to be configured');
    const { paused, activeTrigger } = replayIngress(messages);
    onTrigger(!paused && activeTrigger ? { ...activeTrigger } : {});
  };
  return { beforeTurn(state) { update(state.messages); }, afterFetch(state) { update(state.messages); } };
}
