import { timingSafeEqual } from 'node:crypto';
import {
  createEndpointRegistry, createFrameworkServer, createSessionGateHooks,
  listen, loadConfig, projectIngressMessage, startFramework,
} from '@nia-teams/bot';
import { createWebhookAdapter } from '@nia-teams/bot/adapters/webhook';

// Run with --serve to start the loopback server. Provide trusted gateway settings via env.
async function main() {
  const env = process.env;
  function required(key: string): string {
    const value = env[key];
    if (!value?.trim()) throw new Error(`Set ${key}`);
    return value;
  }
  const config = loadConfig(env);
  const groupId = required('GATEWAY_GROUP_ID');
  const expected = Buffer.from(`Bearer ${required('GATEWAY_INGRESS_TOKEN')}`);
  const endpoints = createEndpointRegistry([createWebhookAdapter({
    channel: 'webhook',
    outboundUrl: required('GATEWAY_OUTBOUND_URL'),
    historyUrl: env.GATEWAY_HISTORY_URL,
    bearerToken: required('GATEWAY_CALLBACK_TOKEN'),
  })]);

  const framework = await startFramework(config, {
    async authenticate(event, proof) {
      const received = Buffer.from(typeof proof === 'string' ? proof : '');
      if (received.length !== expected.length || !timingSafeEqual(received, expected) ||
          event.botId !== config.botId || event.channel !== 'webhook' || event.groupId !== groupId ||
          event.channelChatType !== 'group' || event.metadata?.parentGroupId !== undefined) throw new Error('Unauthorized gateway event');
    },
    endpoints,
    hooks: createSessionGateHooks(),
    formatMessagesForLLM: projectIngressMessage,
  });
  const server = createFrameworkServer(config.botId, framework, async () => {
    throw new Error('Session streaming is disabled in this example');
  }, endpoints);
  try { await listen(server, 3000, '127.0.0.1'); }
  catch (error) { await framework.stop(); throw error; }
  console.log('@nia-teams/bot ingress: http://127.0.0.1:3000/events');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
    server.close();
    void framework.stop().catch(() => { process.exitCode = 1; });
  });
}

if (process.argv.includes('--serve')) void main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Could not start the server');
  process.exitCode = 1;
});
