import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  createEndpointRegistry, createFrameworkServer, createSessionGateHooks,
  defineOutboundType, listen, loadConfig, projectIngressMessage, startFramework,
  type EndpointAdapter,
} from '@nia-teams/bot';

const cardType = defineOutboundType({
  contentType: 'card',
  description: 'Platform status card',
  properties: { title: { type: 'string' }, summary: { type: 'string' } },
  required: ['title', 'summary'],
});

function createChatAdapter(secret: string): EndpointAdapter {
  return {
    channel: 'custom-im',
    outboundTypes: ['text', 'image', 'file', cardType],
    webhookRoute: {
      path: '/webhooks/custom-im',
      async handle(req) {
        const expected = createHmac('sha256', secret).update(req.rawBody).digest('hex');
        const received = String(req.headers['x-signature'] ?? '');
        if (received.length !== expected.length || !timingSafeEqual(Buffer.from(received), Buffer.from(expected))) {
          throw new Error('Invalid platform signature');
        }
        const payload = JSON.parse(req.rawBody.toString('utf8')) as {
          botId: string; roomId: string; messageId: string; senderId: string; senderName: string; text: string;
        };
        return {
          status: 200,
          body: { ok: true },
          ingressEvents: [{
            eventId: payload.messageId,
            botId: payload.botId,
            groupId: payload.roomId,
            channel: 'custom-im',
            channelChatType: 'group',
            userId: payload.senderId,
            userName: payload.senderName,
            content: payload.text,
          }],
        };
      },
    },
    async sendMessage(ctx, messages) {
      // Deliver messages to ctx.groupId using your chat platform SDK.
      console.log('deliver', ctx.groupId, messages);
      return { success: true, status: 'sent', taskId: randomUUID() };
    },
    async getChatHistory() {
      return { status: 'success', chatType: 'group', items: [], hasMore: false };
    },
  };
}

async function main() {
  const config = loadConfig(process.env);
  const endpoints = createEndpointRegistry([createChatAdapter(process.env.IM_WEBHOOK_SECRET!)]);
  const framework = await startFramework(config, {
    async authenticate() { throw new Error('Direct /events ingress is disabled'); },
    endpoints,
    hooks: createSessionGateHooks(),
    formatMessagesForLLM: projectIngressMessage,
  });
  const server = createFrameworkServer(config.botId, framework, async () => {
    throw new Error('SSE streaming is disabled');
  }, endpoints);
  try { await listen(server, 3000, '127.0.0.1'); }
  catch (error) { await framework.stop(); throw error; }
}

if (process.argv.includes('--serve')) void main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Could not start server');
  process.exitCode = 1;
});
