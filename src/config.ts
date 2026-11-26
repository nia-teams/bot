import type { WebhookAdapterOptions } from './adapters/webhook.js';
import { parseOutboundTypes } from './tools/endpoint-tools.js';
import { validateHttpServerUrl, validateServiceUrl } from './http-url.js';
import { validateUserId } from './identity.js';
import type { DocStore, PubSub } from '@nia-teams/agent-core/host';
import { parseMcpServers, type McpServerConfig } from './mcp.js';
import type { CreateClientOptions } from '@nia-teams/ai';
export interface Config extends Partial<AliyunWorkspaceConfig> {
  mcpServers?: McpServerConfig[];
  botId: string;
  mongoUri?: string;
  mongoDatabase?: string;
  redisUrl?: string;
  workspaceProvider?: 'aliyun-agenticfs' | 'local-bwrap' | 'local-fs' | 'openviking';
  openViking?: { rootDir: string; accountId?: string; serverUrl?: string; apiKey?: string };
  localWorkspace?: { agentDir: string; workspacesRootDir: string };
  webhook?: WebhookAdapterOptions;
  llm: CreateClientOptions & { contextWindow?: number };
  groupPolicy?: 'mention-silent' | 'mention-only' | 'always';
}
export interface AliyunWorkspaceConfig {
  agentSharedPvName: string;
  fileSystemId: string;
  regionId: string;
  azone: string;
  vpcId: string;
  vswitchId: string;
  quotaBytes: number;
  quotaFiles: number;
  k8sApiUrl: string;
  k8sClientCertFile?: string;
  k8sClientKeyFile?: string;
  k8sCaFile?: string;
  k8sServiceToken?: string;
  workloadTokenFile: string;
  oidcProviderArn: string;
  ramRoleArn: string;
  acsApiUrl: string;
  acsSandboxUrl: string;
  acsApiKey: string;
  sandboxTemplate: string;
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env, options: { workspaceProvider?: import('./providers/types.js').WorkspaceProvider; docStore?: DocStore; pubSub?: PubSub } = {}): Config {
  const required = (key: string): string => {
    const value = env[key];
    if (!value?.trim()) throw new Error(`Missing ${key}`);
    return value;
  };
  const https = (key: string): string => {
    const value = required(key);
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`${key} requires HTTPS`);
    return value;
  };
  const service = (key: string): string => {
    const value = required(key);
    validateServiceUrl(value, key);
    return value;
  };
  // The deployed E2B gateway exposes plain HTTP on private VPC IPs only.
  // Keep public services, LLM credentials and Kubernetes control-plane on HTTPS.
  const acsUrl = (key: string): string => {
    const value = required(key), url = new URL(value);
    const octets = url.hostname.split('.').map(Number);
    const privateIp = octets.length === 4 && octets.every(n => Number.isInteger(n) && n >= 0 && n <= 255) &&
      (octets[0] === 10 || (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) ||
       (octets[0] === 192 && octets[1] === 168));
    if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && privateIp))) {
      throw new Error(`${key} requires HTTPS or a private VPC IPv4 HTTP endpoint`);
    }
    return value;
  };
  const number = (key: string, fallback: number): number => {
    const n = env[key] === undefined ? fallback : Number(env[key]);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Invalid ${key}`);
    return n;
  };
  const selected = env.WORKSPACE_PROVIDER ?? 'local-fs';
  const known = ['aliyun-agenticfs', 'local-bwrap', 'local-fs', 'openviking'].includes(selected);
  if (!options.workspaceProvider && !known) throw new Error('Invalid WORKSPACE_PROVIDER');
  const effectiveProviderName = options.workspaceProvider?.name ?? selected;
  const needsMongo = requiresMongo(effectiveProviderName, !options.workspaceProvider, Boolean(options.docStore), env.MONGO_URI, env.MONGO_DATABASE);
  const openViking = () => {
    const rootDir = required('OPENVIKING_ROOT_DIR');
    const accountId = validateUserId(env.OPENVIKING_ACCOUNT_ID ?? 'default');
    const serverUrl = env.OPENVIKING_SERVER_URL;
    if (serverUrl !== undefined) validateHttpServerUrl(serverUrl);
    return { rootDir, accountId, serverUrl, apiKey: env.OPENVIKING_API_KEY };
  };
  const cloud = (): AliyunWorkspaceConfig => {
    const pv = required('AGENT_SHARED_PV_NAME');
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(pv) || pv.length > 253) throw new Error('Invalid shared PV');
    validateK8sTls({ k8sClientCertFile: env.SANDBOX_K8S_CLIENT_CERT_FILE, k8sClientKeyFile: env.SANDBOX_K8S_CLIENT_KEY_FILE });
    return { agentSharedPvName: pv,
      k8sClientCertFile: env.SANDBOX_K8S_CLIENT_CERT_FILE, k8sClientKeyFile: env.SANDBOX_K8S_CLIENT_KEY_FILE,
      k8sCaFile: env.SANDBOX_K8S_CA_FILE, k8sServiceToken: env.SANDBOX_K8S_SERVICE_TOKEN,
      fileSystemId: required('AFS_FILE_SYSTEM_ID'), regionId: required('AFS_REGION_ID'),
      azone: required('AFS_AZONE'), vpcId: required('AFS_VPC_ID'), vswitchId: required('AFS_VSWITCH_ID'),
      quotaBytes: number('AFS_QUOTA_BYTES', 50 * 1024 ** 3), quotaFiles: number('AFS_QUOTA_FILES', 5_000_000),
      k8sApiUrl: https('K8S_API_URL'), workloadTokenFile: required('WORKLOAD_TOKEN_FILE'),
      oidcProviderArn: required('OIDC_PROVIDER_ARN'), ramRoleArn: required('RAM_ROLE_ARN'),
      acsApiUrl: acsUrl('ACS_API_URL'), acsSandboxUrl: acsUrl('ACS_SANDBOX_URL'),
      acsApiKey: required('ACS_API_KEY'), sandboxTemplate: required('ACS_SANDBOX_TEMPLATE') };
  };
  const groupPolicy = env.GROUP_POLICY ?? 'mention-silent';
  if (!['mention-silent', 'mention-only', 'always'].includes(groupPolicy)) throw new Error('Invalid GROUP_POLICY');
  const hasWebhook = ['WEBHOOK_OUTBOUND_URL', 'WEBHOOK_HISTORY_URL', 'WEBHOOK_BEARER_TOKEN', 'WEBHOOK_OUTBOUND_TYPES_JSON'].some(key => env[key] !== undefined);
  const webhook = hasWebhook ? { outboundUrl: service('WEBHOOK_OUTBOUND_URL'),
    historyUrl: env.WEBHOOK_HISTORY_URL === undefined ? undefined : service('WEBHOOK_HISTORY_URL'),
    bearerToken: env.WEBHOOK_BEARER_TOKEN,
    outboundTypes: env.WEBHOOK_OUTBOUND_TYPES_JSON === undefined ? undefined : parseOutboundTypes(JSON.parse(env.WEBHOOK_OUTBOUND_TYPES_JSON)),
  } : undefined;
  const protocol = env.LLM_PROTOCOL ?? 'openai-completions';
  if (!['openai-completions', 'openai-responses', 'anthropic', 'gemini'].includes(protocol)) throw new Error('Invalid LLM_PROTOCOL');
  const contextWindow = env.LLM_CONTEXT_WINDOW === undefined ? undefined : Number(env.LLM_CONTEXT_WINDOW);
  if (contextWindow !== undefined && (!Number.isSafeInteger(contextWindow) || contextWindow < 1)) throw new Error('Invalid LLM_CONTEXT_WINDOW');
  return {
    webhook, groupPolicy: groupPolicy as Config['groupPolicy'],
    mcpServers: parseMcpServers(JSON.parse(env.MCP_SERVERS_JSON ?? '[]')),
    botId: required('BOT_ID'), mongoUri: needsMongo ? required('MONGO_URI') : env.MONGO_URI, mongoDatabase: needsMongo ? required('MONGO_DATABASE') : env.MONGO_DATABASE,
    redisUrl: env.REDIS_URL?.trim() || undefined,
    ...(!options.workspaceProvider && selected === 'aliyun-agenticfs' ? cloud() : {}),
    ...(known ? { workspaceProvider: selected as Config['workspaceProvider'] } : {}),
    ...(!options.workspaceProvider && isLocalProvider(selected) ? { localWorkspace: {
      agentDir: required('LOCAL_AGENT_DIR'), workspacesRootDir: required('LOCAL_WORKSPACES_ROOT_DIR'),
    } } : {}),
    ...(!options.workspaceProvider && selected === 'openviking' ? { openViking: openViking() } : {}),
    llm: { protocol: protocol as CreateClientOptions['protocol'], apiKey: required('LLM_API_KEY'), model: required('LLM_MODEL'), contextWindow,
      ...(env.LLM_BASE_URL ? { baseURL: service('LLM_BASE_URL') } : {}) },
  };
}

export function isLocalProvider(name: string): boolean {
  return name === 'local-fs' || name === 'local-bwrap';
}

/** Both environment and programmatic composition use the same storage selection. */
export function requiresMongo(name: string, builtIn: boolean, customDocStore: boolean, uri?: string, database?: string): boolean {
  if (name === 'aliyun-agenticfs' && builtIn) return true;
  if (customDocStore) return false;
  if (isLocalProvider(name) || name === 'openviking') return Boolean(uri?.trim() || database?.trim());
  return true;
}

/** Validate programmatic configuration before connecting any infrastructure. */
export function requireAliyunWorkspaceConfig(config: Partial<AliyunWorkspaceConfig>): AliyunWorkspaceConfig {
  validateK8sTls(config);
  const strings = ['agentSharedPvName', 'fileSystemId', 'regionId', 'azone', 'vpcId', 'vswitchId',
    'k8sApiUrl', 'workloadTokenFile', 'oidcProviderArn', 'ramRoleArn', 'acsApiUrl', 'acsSandboxUrl',
    'acsApiKey', 'sandboxTemplate'] as const;
  for (const key of strings) if (!config[key]?.trim()) throw new Error(`Missing Aliyun workspace config: ${key}`);
  for (const key of ['quotaBytes', 'quotaFiles'] as const) if (!Number.isSafeInteger(config[key]) || config[key]! <= 0) throw new Error(`Invalid ${key}`);
  return config as AliyunWorkspaceConfig;
}

function validateK8sTls(config: Partial<AliyunWorkspaceConfig>): void {
  if (Boolean(config.k8sClientCertFile?.trim()) !== Boolean(config.k8sClientKeyFile?.trim())) {
    throw new Error("Kubernetes client certificate and key must be configured together");
  }
}
