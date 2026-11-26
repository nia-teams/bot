import { createRemoteJWKSet, jwtVerify } from 'jose';
import { loadConfig, startFramework, createSessionGateHooks, projectIngressMessage } from './index.js';
import { createFrameworkServer, listen } from './http-server.js';
import { createEndpointRegistry } from './adapters/registry.js';
import { createWebhookAdapter } from './adapters/webhook.js';
// WORKSPACE_PROVIDER selects the built-in dual-mount provider; local-fs and local-bwrap need no AFS/ACS credentials.
const config = loadConfig();
const required = (key: string) => {
  if (!process.env[key]) throw new Error(`Missing ${key}`);
  return process.env[key]!;
};
// OIDC secures normalized HTTP/SSE, not native callbacks already verified by
// their adapter. An unconfigured OIDC boundary is disabled, never anonymous.
function createAuthenticate() {
  if (!['OIDC_ISSUER', 'OIDC_AUDIENCE', 'OIDC_JWKS_URL'].some(key => process.env[key] !== undefined)) {
    return async (_proof: unknown): Promise<string> => { throw new Error('OIDC HTTP boundary disabled'); };
  }
  const issuer = required('OIDC_ISSUER'), audience = required('OIDC_AUDIENCE');
  const url = new URL(required('OIDC_JWKS_URL'));
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('JWKS requires HTTPS');
  const jwks = createRemoteJWKSet(url);
  return async (proof: unknown) => {
    if (typeof proof !== 'string' || !proof.startsWith('Bearer ')) throw new Error('Bearer token required');
    const { payload } = await jwtVerify(proof.slice(7), jwks, { issuer, audience, algorithms: ['RS256', 'ES256'] });
    if (!payload.sub) throw new Error('Signed subject required');
    return payload.sub;
  };
}
const verifySubject = createAuthenticate();
const authenticate = async (userId: string, proof: unknown) => {
  if (await verifySubject(proof) !== userId) throw new Error('Signed subject must equal canonical userId');
};
// Same issuer/audience and verifier; caller distinction is local authorization,
// not a new credential or a second authentication system. Empty means disabled.
const controlSubjects = new Set((process.env.CONTROL_SUBJECTS ?? '').split(',').map(s => s.trim()).filter(Boolean));
const authenticateControl = async (proof: unknown) => {
  if (!controlSubjects.has(await verifySubject(proof))) throw new Error('Control subject denied');
};
const eventGatewaySubjects = new Set((process.env.EVENT_GATEWAY_SUBJECTS ?? '').split(',').map(s => s.trim()).filter(Boolean));
const endpoints = createEndpointRegistry(config.webhook ? [createWebhookAdapter(config.webhook)] : []);
const framework = await startFramework(config, {
  authenticate: async (event, proof) => {
    const subject = await verifySubject(proof);
    if (eventGatewaySubjects.has(subject)) return;
    if (event.channel !== undefined || event.metadata?.parentGroupId !== undefined || event.userId !== subject || event.groupId !== subject) throw new Error('Ingress subject not authorized for this group');
  },
  endpoints, hooks: createSessionGateHooks(), formatMessagesForLLM: projectIngressMessage,
});
const server = createFrameworkServer(config.botId, framework, authenticate, endpoints, authenticateControl);
try { await listen(server); }
catch (error) { await framework.stop(); throw error; }
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
  if (stopping) return;
  stopping = true;
  // Stop accepting requests; bound idle SSE/slow request shutdown before draining Host.
  const force = setTimeout(() => server.closeAllConnections(), 15_000);
  force.unref();
  server.close(() => {
    clearTimeout(force);
    void framework.stop().catch(() => { process.exitCode = 1; });
  });
});
