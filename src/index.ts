import { getGroup, groupWorkspaceKey } from './groups.js';
import type { EndpointRegistry } from './adapters/registry.js';
import { MongoClient } from 'mongodb';
import { Redis } from 'ioredis';
import { createAgentHost, createMemoryDocStore, createMemoryPubSub, type DocStore, type PubSub, type AgentHostConfig } from '@nia-teams/agent-core/host';
import { createMongoDocStore } from '@nia-teams/agent-core/docstore-mongo';
import { createRedisPubSub } from '@nia-teams/agent-core/pubsub-redis';
import type { Config } from './config.js';
import { decodeSessionId } from './identity.js';
import { isLocalProvider, requireAliyunWorkspaceConfig, requiresMongo } from './config.js';
import type { WorkspaceProvider } from './providers/types.js';
import { createAliyunAgenticFsProviderFromInfra } from './providers/aliyun-agenticfs.js';
import { createOpenVikingDocStore, createOpenVikingWorkspaceProvider } from './providers/openviking.js';
import { createLocalFsProvider } from './providers/local-fs.js';
import { createLocalBwrapProvider } from './providers/local-bwrap.js';
import { createResolveAgentConfig, type FrameworkExtensions } from './resolve-agent-config.js';
import { createIngress, handleIngressEvent, handleControlEvent, bindSessionGateHost, validateSessionGateContract, type IngressEvent, type ControlEvent } from './ingress.js';
/** Composition only. Protocol listeners provide verified identities; no custom host or business adapter. */
export async function startFramework(config: Config, adapters: {
  authenticate: (event: IngressEvent, proof: unknown) => Promise<void>;
  endpoints?: EndpointRegistry;
  docStore?: DocStore;
  pubSub?: PubSub;
  /** Observability only; never forwards assistant text to external channels. */
  onEvent?: AgentHostConfig['onEvent'];
  logger?: AgentHostConfig['logger'];
  onTurnReleased?: AgentHostConfig['onTurnReleased'];
} & FrameworkExtensions, extensions: FrameworkExtensions = {}, workspaceProvider?: WorkspaceProvider) {
  adapters = { ...adapters, ...extensions };
  if (typeof adapters.hooks !== 'function') validateSessionGateContract(adapters.hooks, adapters.formatMessagesForLLM);
  const effectiveProviderName = workspaceProvider?.name ?? config.workspaceProvider ?? 'local-fs';
  if (!workspaceProvider && effectiveProviderName !== 'aliyun-agenticfs' && !isLocalProvider(effectiveProviderName) && effectiveProviderName !== 'openviking') throw new Error('Invalid WORKSPACE_PROVIDER');
  const aliyunConfig = !workspaceProvider && effectiveProviderName === 'aliyun-agenticfs' ? requireAliyunWorkspaceConfig(config) : undefined;
  let mongo: MongoClient | undefined, redis: Redis | undefined;
  let host: ReturnType<typeof createAgentHost> | undefined;
  try {
    const needsMongo = requiresMongo(effectiveProviderName, !workspaceProvider, Boolean(adapters.docStore), config.mongoUri, config.mongoDatabase);
    if (!workspaceProvider && isLocalProvider(effectiveProviderName)) {
      if (!config.localWorkspace) throw new Error('Missing local workspace configuration');
      workspaceProvider = effectiveProviderName === 'local-fs' ? createLocalFsProvider(config.localWorkspace) : createLocalBwrapProvider(config.localWorkspace);
    }
    if (!workspaceProvider && effectiveProviderName === 'openviking') {
      if (!config.openViking) throw new Error('Missing OpenViking configuration');
      workspaceProvider = createOpenVikingWorkspaceProvider(config.openViking);
    }
    let docStore = adapters.docStore;
    if (!docStore && !needsMongo && effectiveProviderName === 'openviking') {
      if (!config.openViking) throw new Error('Missing OpenViking configuration');
      docStore = createOpenVikingDocStore(config.openViking);
    }
    if (needsMongo) {
      if (!config.mongoUri?.trim() || !config.mongoDatabase?.trim()) throw new Error('Missing MongoDB configuration');
      mongo = new MongoClient(config.mongoUri, { writeConcern: { w: 'majority' }, readConcern: { level: 'majority' } });
      await mongo.connect();
      const db = mongo.db(config.mongoDatabase);
      docStore ??= createMongoDocStore({ db, toObjectId: hex => hex });
      workspaceProvider ??= createAliyunAgenticFsProviderFromInfra(aliyunConfig!, db);
    }
    docStore ??= createMemoryDocStore();
    let pubSub = adapters.pubSub;
    if (!pubSub && !config.redisUrl?.trim()) pubSub = createMemoryPubSub();
    if (!pubSub) {
      redis = new Redis(config.redisUrl!.trim(), { lazyConnect: true });
      await redis.connect();
      pubSub = createRedisPubSub({ redis });
    }
    if (!workspaceProvider) throw new Error('Missing workspace provider');
    const activeWorkspaces = new Map<string, Set<string>>();
    const resolveAgentConfig = createResolveAgentConfig({ config, workspaceProvider, docStore: docStore!, endpoints: adapters.endpoints,
      hooks: adapters.hooks, tools: adapters.tools, mcpMeta: adapters.mcpMeta, formatMessagesForLLM: adapters.formatMessagesForLLM,
      client: adapters.client, uploadMedia: adapters.uploadMedia, transcribeAudio: adapters.transcribeAudio });
    host = bindSessionGateHost(createAgentHost({
      docStore: docStore!,
      pubSub,
      async resolveAgentConfig(sessionId) {
        const { workspaceKey } = decodeSessionId(sessionId);
        const active = activeWorkspaces.get(workspaceKey) ?? new Set<string>();
        active.add(sessionId);
        activeWorkspaces.set(workspaceKey, active);
        return resolveAgentConfig(sessionId);
      },
      // AgentHost otherwise defaults to a no-op logger, hiding turn failures.
      logger: adapters.logger ?? console,
      onEvent: adapters.onEvent,
      onTurnReleased: async event => {
        // Host has released the settled/draining turn lock. ACS queues release
        // synchronously per user, so a subsequent ensure follows this release.
        try {
          const { workspaceKey } = decodeSessionId(event.sessionId);
          const active = activeWorkspaces.get(workspaceKey);
          if (active?.delete(event.sessionId) && !active.size) {
            activeWorkspaces.delete(workspaceKey);
            await workspaceProvider?.release?.(workspaceKey);
          }
        } finally {
          // Preserve caller observability even if workspace cleanup fails;
          // let Host's error boundary report either failure via logger.warn.
          await adapters.onTurnReleased?.(event);
        }
      },
    }), resolveAgentConfig);
    await host.start();
    const ingressDeps = { botId: config.botId, host, docStore: docStore!, endpoints: adapters.endpoints,
      contextWindow: config.llm.contextWindow, groupPolicy: config.groupPolicy };
    const ingress = createIngress({ ...ingressDeps, authenticate: adapters.authenticate });
    let stopping: Promise<void> | undefined;
    return {
      host, ingress, workspaceProvider,
      async ingressInternal(event: ControlEvent) { return handleControlEvent(event, ingressDeps); },
      async ingressVerified(event: IngressEvent) {
        if (event.channel === undefined || !adapters.endpoints?.get(event.channel)) throw new Error('Unregistered endpoint channel');
        return handleIngressEvent(event, ingressDeps);
      },
      async validateSession(sessionId: string) {
        const identity = decodeSessionId(sessionId);
        const group = await getGroup(docStore!, identity.botId, identity.groupId);
        if (identity.botId !== config.botId || !group || groupWorkspaceKey(group) !== identity.workspaceKey || identity.seq > group.activeSessionSeq) throw new Error('Unknown session');
      },
      stop() {
        return stopping ??= (async () => {
          try { await host!.stop(); } finally {
            try { await workspaceProvider?.close?.(); } finally { redis?.disconnect(); await mongo?.close(); }
          }
        })();
      },
    };
  } catch (error) {
    try { await host?.stop(); } finally {
      try { await workspaceProvider?.close?.(); } finally { redis?.disconnect(); await mongo?.close(); }
    }
    throw error;
  }
}
export { loadConfig } from './config.js';
export { createIngress, handleIngressEvent } from './ingress.js';
export type { IngressAttachment, IngressEvent, IngressDeps, IngressResult, ControlEvent } from './ingress.js';
export { createFrameworkServer, listen } from './http-server.js';
export { encodeSessionId, decodeSessionId, derivePvName, deriveSpacePath, validateGroupId, deriveWorkspaceKey } from './identity.js';

export { createEndpointRegistry } from './adapters/registry.js';
export type { EndpointRegistry } from './adapters/registry.js';
export type { EndpointAdapter, EndpointContext, EndpointWebhookRequest, EndpointWebhookResult, MediaUploader } from './adapters/types.js';

export { createResolveAgentConfig } from './resolve-agent-config.js';
export type { FrameworkExtensions, SessionHookContext, ResolveConfigDeps, Promisable } from './resolve-agent-config.js';
export { createSessionGateHooks, projectIngressMessage, bindSessionGateHost } from './ingress.js';
export { createMcpTools, buildTrustedMcpMeta } from './mcp.js';
export type { McpCallContext, McpMetaBuilder, McpServerConfig, McpToolsOptions } from './mcp.js';

export type { Config, AliyunWorkspaceConfig } from './config.js';
export type { WorkspaceProvider, WorkspaceSession, WorkspaceMounts, Sandbox, CommandOptions, CommandResult } from './providers/types.js';
export { createAliyunAgenticFsProvider, createAliyunAgenticFsProviderFromInfra } from './providers/aliyun-agenticfs.js';
export type { AliyunAgenticFsWorkspaceProvider } from './providers/aliyun-agenticfs.js';
export { createLocalBwrapProvider } from './providers/local-bwrap.js';
export type { LocalBwrapOptions, LocalBwrapWorkspaceProvider } from './providers/local-bwrap.js';

export { createOpenVikingDocStore, createOpenVikingWorkspaceProvider } from './providers/openviking.js';
export type { OpenVikingDocStoreOptions, OpenVikingDocStore, OpenVikingWorkspaceOptions, OpenVikingWorkspaceProvider } from './providers/openviking.js';


export type { GroupDoc } from './groups.js';
export type { ChannelChatType, CoreOutboundMessage, CoreOutboundTypeName, OutboundMessage, OutboundTypeDefinition, OutboundSendResult, StandardHistoryItem, StandardHistoryResponse, HistoryParams } from './adapters/types.js';
export { rasterImageMime, readWorkspaceBinary } from './tools/workspace-tools.js';
export { CORE_OUTBOUND_TYPES, defineOutboundType, createSendMessageTool, createChatHistoryTool } from './tools/endpoint-tools.js';
export { createWebhookAdapter } from './adapters/webhook.js';
export type { WebhookAdapterOptions } from './adapters/webhook.js';

export { createLocalFsProvider } from './providers/local-fs.js';
export type { LocalFsOptions, LocalFsWorkspaceProvider } from './providers/local-fs.js';
