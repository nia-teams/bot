import { request as httpsRequest } from 'node:https';
import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AliyunWorkspaceConfig as Config } from './config.js';
import { derivePvName } from './identity.js';
import type { PersistentVolumeProjection } from './acs-sandbox.js';
import type { Provisioning } from './user-workspace-store.js';
type Credentials = { AccessKeyId: string; AccessKeySecret: string; SecurityToken: string; Expiration: string };
type Json = Record<string, unknown>;
function record(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected JSON object');
  return value as Json;
}
function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value) throw new Error(`Missing ${field}`);
  return value;
}
export function validateAccessPointDomain(domain: string): void {
  if (domain.length > 253 || domain.includes('..') ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.nas\.aliyuncs\.com$/.test(domain)) throw new Error('Invalid access point domain');
}
export function buildPersistentVolume(userId: string, domain: string, quotaBytes: number) {
  validateAccessPointDomain(domain);
  const name = derivePvName(userId);
  return {
    apiVersion: 'v1', kind: 'PersistentVolume',
    metadata: { name, labels: { 'alicloud-pvname': name, 'app.kubernetes.io/managed-by': 'nia-bot', 'nia-teams.com/user-id': userId } },
    spec: { accessModes: ['ReadWriteMany'], capacity: { storage: `${Math.max(1, Math.ceil(quotaBytes / 1024 ** 3))}Gi` }, persistentVolumeReclaimPolicy: 'Retain',
      storageClassName: 'agenticfs-static', volumeMode: 'Filesystem',
      csi: { driver: 'nasplugin.csi.alibabacloud.com', volumeHandle: name,
        volumeAttributes: { authType: 'agent-identity', mountProtocol: 'alinas', server: domain, path: '/',
          options: 'nolock,tcp,noresvport,tls,ram,vers=3' } } },
  };
}
export function createInfrastructure(config: Config, request: typeof fetch = fetch): Provisioning & PersistentVolumeProjection {
  const token = async () => (await readFile(config.workloadTokenFile, 'utf8')).trim();
  let credential: Promise<Credentials> | undefined;
  async function credentials(): Promise<Credentials> {
    if (credential) {
      const current = await credential;
      if (Date.parse(current.Expiration) > Date.now() + 300_000) return current;
    }
    credential = (async () => {
      const response = await request('https://sts.aliyuncs.com', {
        method: 'POST', signal: AbortSignal.timeout(30_000), redirect: 'error',
        body: new URLSearchParams({ Action: 'AssumeRoleWithOIDC', Version: '2015-04-01', Format: 'JSON',
          OIDCProviderArn: config.oidcProviderArn, RoleArn: config.ramRoleArn, OIDCToken: await token(),
          RoleSessionName: 'nia-bot', DurationSeconds: '3600',
          Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), SignatureNonce: randomUUID() }),
      });
      const body = record(await response.json());
      if (!response.ok || !body.Credentials) throw new Error(`STS failed: ${body.Code ?? response.status}`);
      const c = record(body.Credentials);
      const result: Credentials = { AccessKeyId: text(c.AccessKeyId, 'AccessKeyId'), AccessKeySecret: text(c.AccessKeySecret, 'AccessKeySecret'),
        SecurityToken: text(c.SecurityToken, 'SecurityToken'), Expiration: text(c.Expiration, 'Expiration') };
      if (!(Date.parse(result.Expiration) > Date.now() + 60_000)) throw new Error('Invalid STS expiration');
      return result;
    })();
    try { return await credential; } catch (error) { credential = undefined; throw error; }
  }
  const escape = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  async function rpc(action: string, input: Record<string, string | number>): Promise<Json> {
    const c = await credentials();
    const params: Record<string, string> = { Action: action, Version: '2017-06-26', Format: 'JSON',
      AccessKeyId: c.AccessKeyId, SecurityToken: c.SecurityToken, SignatureMethod: 'HMAC-SHA1', SignatureVersion: '1.0',
      SignatureNonce: randomUUID(), Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') };
    for (const [k, v] of Object.entries(input)) params[k] = String(v);
    const canonical = Object.keys(params).sort().map(k => `${escape(k)}=${escape(params[k]!)}`).join('&');
    params.Signature = createHmac('sha1', `${c.AccessKeySecret}&`).update(`POST&%2F&${escape(canonical)}`).digest('base64');
    const response = await request(`https://nas.${config.regionId}.aliyuncs.com`, {
      method: 'POST', body: new URLSearchParams(params), signal: AbortSignal.timeout(30_000), redirect: 'error',
    });
    const data = record(await response.json());
    if (!response.ok || data.Code) throw new Error(`AgenticFS ${action} failed: ${data.Code ?? response.status}`);
    return data;
  }
  async function kube(suffix: string, method: string, body?: unknown): Promise<Response> {
    const url = `${config.k8sApiUrl.replace(/\/$/, '')}/api/v1/persistentvolumes${suffix}`;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (payload !== undefined) headers['Content-Length'] = String(Buffer.byteLength(payload));
    // Explicit client certificates take precedence. Never retry auth failures with a different identity.
    if (!config.k8sClientCertFile) headers.Authorization = `Bearer ${config.k8sServiceToken ?? await token()}`;
    if (!config.k8sClientCertFile && !config.k8sCaFile) {
      return request(url, { method, headers, body: payload, signal: AbortSignal.timeout(30_000), redirect: 'error' });
    }
    const [cert, key, ca] = await Promise.all([
      config.k8sClientCertFile ? readFile(config.k8sClientCertFile) : undefined,
      config.k8sClientKeyFile ? readFile(config.k8sClientKeyFile!) : undefined,
      config.k8sCaFile ? readFile(config.k8sCaFile) : undefined,
    ]);
    // Node fetch has no standard TLS options. Use HTTPS only for this transport,
    // keeping hostname/CA validation enabled and reloading short-lived credentials per call.
    return new Promise<Response>((resolve, reject) => {
      const req = httpsRequest(url, { method, headers, cert, key, ca, signal: AbortSignal.timeout(30_000) }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.on('error', reject);
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode! })));
      });
      req.on('error', reject);
      req.end(payload);
    });
  }

  function owns(volume: Json, userId: string, domain?: string): boolean {
    const metadata = record(volume.metadata), labels = record(metadata.labels);
    const csi = record(record(volume.spec).csi), attrs = record(csi.volumeAttributes);
    return metadata.name === derivePvName(userId) && labels['nia-teams.com/user-id'] === userId &&
      labels['app.kubernetes.io/managed-by'] === 'nia-bot' && csi.driver === 'nasplugin.csi.alibabacloud.com' &&
      csi.volumeHandle === derivePvName(userId) && (domain === undefined || attrs.server === domain) && attrs.authType === 'agent-identity' &&
      attrs.mountProtocol === 'alinas' && attrs.path === '/' && attrs.options === 'nolock,tcp,noresvport,tls,ram,vers=3';
  }
  return {
    async createAgenticSpace(input) {
      const response = await rpc('CreateAgenticSpace', { FileSystemId: config.fileSystemId, FileSystemPath: input.spacePath,
        Azone: config.azone, 'Quota.SizeLimit': input.quotaBytes, 'Quota.FileCountLimit': input.quotaFiles });
      return text(response.AgenticSpaceId, 'AgenticSpaceId');
    },
    async createAccessPoint(agenticSpaceId) {
      const response = await rpc('CreateAccessPoint', { FileSystemId: config.fileSystemId, AgenticSpaceId: agenticSpaceId,
        EnabledRam: 'true', AccessGroup: 'DEFAULT_VPC_GROUP_NAME', VpcId: config.vpcId, VswId: config.vswitchId,
        AccessPointName: `afs-${randomUUID()}` });
      return text(record(response.AccessPoint).AccessPointId, 'AccessPointId');
    },
    async waitForAccessPointActive(accessPointId) {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const data = await rpc('DescribeAccessPoint', { FileSystemId: config.fileSystemId, AccessPointId: accessPointId });
        const point = data.AccessPoint ? record(data.AccessPoint) : data;
        if (point.Status === 'active') {
          const domain = text(point.DomainName, 'AccessPointDomain');
          validateAccessPointDomain(domain);
          if (!domain.startsWith(`${accessPointId}.${config.fileSystemId}-`)) throw new Error('Access point domain does not match allocation');
          return domain;
        }
        if (point.Status === 'inactive' || point.Status === 'failed') throw new Error('Access point activation failed');
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      throw new Error('Access point activation timed out');
    },
    async ensureK8sPersistentVolume(userId, domain, quotaBytes) {
      const desired = buildPersistentVolume(userId, domain, quotaBytes);
      const response = await kube('', 'POST', desired);
      if (response.status === 409) {
        const existing = await kube(`/${derivePvName(userId)}`, 'GET');
        if (existing.ok) {
          const volume = record(await existing.json());
          if (owns(volume, userId, domain) && !record(volume.metadata).deletionTimestamp) {
            if (record(record(volume.spec).capacity).storage !== desired.spec.capacity.storage) {
              throw new Error('PV allocation capacity conflict');
            }
            return;
          }
        }
        throw new Error('PV allocation ownership conflict');
      }
      if (!response.ok) throw new Error(`PV create failed: ${response.status}: ${await response.text()}`);
    },
    async deleteK8sPersistentVolume(userId, domain) {
      const suffix = `/${derivePvName(userId)}`;
      const existing = await kube(suffix, 'GET');
      if (existing.status === 404) return;
      if (!existing.ok) throw new Error(`PV cleanup lookup failed: ${existing.status}`);
      const volume = record(await existing.json());
      // Cross-replica release can verify ownership without retaining the creation UID/domain.
      if (!owns(volume, userId, domain)) return;
      const uid = text(record(volume.metadata).uid, 'PV UID');
      const result = await kube(suffix, 'DELETE', { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid } });
      if (!result.ok && result.status !== 404) throw new Error(`PV delete failed: ${result.status}`);
    },
    async deleteAccessPoint(accessPointId) { await rpc('DeleteAccessPoint', { FileSystemId: config.fileSystemId, AccessPointId: accessPointId }); },
    async deleteAgenticSpace(agenticSpaceId) { await rpc('DeleteAgenticSpace', { FileSystemId: config.fileSystemId, AgenticSpaceId: agenticSpaceId }); },
  };
}
