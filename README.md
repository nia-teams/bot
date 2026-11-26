# @nia-teams/bot

English | [简体中文](./README_CN.md)

`@nia-teams/bot` is a server framework built on [`@nia-teams/agent-core` and `@nia-teams/ai`](https://github.com/nia-teams/cloud-agent) for connecting agents to WeChat, WeCom, Feishu, DingTalk, Slack, or custom apps. Each direct chat or group chat gets its own isolated `/workspace` directory where the agent can read/write files and run commands, while all sessions share a read-only `/agent` directory.

```sh
npm install @nia-teams/bot
npx skills add nia-teams/bot --skill bot -y
```

---

## System Architecture

![@nia-teams/bot Architecture](./docs/assets/architecture.png)

| Category | Supported Platforms |
| --- | --- |
| Custom client apps | Web, iOS / Android, desktop clients, mini-programs |
| IM & collaboration | WeChat, WeCom, Feishu, DingTalk, Slack, Discord, Telegram, WhatsApp, Microsoft Teams, Lark, LINE |
| Helpdesk & ticketing | Live-chat consoles, ticketing systems, operator dashboards |

---

## Quick Start

### 1. Local Web Demo

Start the demo and open `http://127.0.0.1:4100` ([source](./examples/local-web-chat/server.ts)):

```sh
git clone https://github.com/nia-teams/bot.git && cd bot
npm ci
LLM_API_KEY=sk-... LLM_BASE_URL=https://api.deepseek.com/v1 LLM_MODEL=deepseek-chat npm run demo
```

### 2. Connect a Messaging Gateway

Create `./agent/SOUL.md` and `./agent/AGENTS.md`, then save the code below as `server.mjs` and run (see [`examples/quickstart-webhook.ts`](./examples/quickstart-webhook.ts) and [`examples/custom-adapter.ts`](./examples/custom-adapter.ts)):

```sh
LLM_API_KEY=sk-... LLM_BASE_URL=https://api.deepseek.com/v1 LLM_MODEL=deepseek-chat \
  GATEWAY_INGRESS_TOKEN=replace-me GATEWAY_OUTBOUND_URL=http://127.0.0.1:4000/send \
  node server.mjs
```

```ts
import { timingSafeEqual } from 'node:crypto';
import {
  createEndpointRegistry, createFrameworkServer, createSessionGateHooks,
  listen, loadConfig, projectIngressMessage, startFramework,
} from '@nia-teams/bot';
import { createWebhookAdapter } from '@nia-teams/bot/adapters/webhook';

const ingressToken = process.env.GATEWAY_INGRESS_TOKEN;
const outboundUrl = process.env.GATEWAY_OUTBOUND_URL;
if (!ingressToken || !outboundUrl) throw new Error('Set GATEWAY_INGRESS_TOKEN and GATEWAY_OUTBOUND_URL');
const expectedAuth = Buffer.from(`Bearer ${ingressToken}`);

const config = loadConfig({
  BOT_ID: 'my-bot',
  LOCAL_AGENT_DIR: './agent',
  LOCAL_WORKSPACES_ROOT_DIR: './workspaces',
  ...process.env,
});
const endpoints = createEndpointRegistry([
  createWebhookAdapter({ channel: 'webhook', outboundUrl }),
]);
const framework = await startFramework(config, {
  async authenticate(event, proof) {
    const received = Buffer.from(typeof proof === 'string' ? proof : '');
    if (received.length !== expectedAuth.length || !timingSafeEqual(received, expectedAuth) ||
        event.botId !== config.botId || event.channel !== 'webhook' ||
        event.metadata?.parentGroupId !== undefined) {
      throw new Error('Unauthorized');
    }
    // With per-group or per-tenant tokens, also check allowed event.groupId values here.
  },
  endpoints,
  hooks: createSessionGateHooks(),
  formatMessagesForLLM: projectIngressMessage,
});
const server = createFrameworkServer(config.botId, framework, async () => {
  throw new Error('SSE disabled');
}, endpoints);
await listen(server, 3000, '127.0.0.1');
```

---

## HTTP Protocol

Supports **direct Web/App clients** and **messaging gateways**; see the [Protocol Specification](./docs/SPECIFICATION.md) for schemas and status codes.

| Endpoint | Direction | Description |
| --- | --- | --- |
| `POST /events` | Caller → Server | Authenticates via `authenticate`, deduplicates by `eventId`, and accepts messages/attachments (`202`). |
| `GET /sessions/:id/events` | Server → Web/App | Streams session snapshots and live events over SSE when `POST /events` omits `channel`. |
| `POST outboundUrl` | Server → Gateway | Triggered on `send_message` calls to deliver text, media, files, or cards to the bound `groupId`. |
| `GET historyUrl` (optional) | Server → Gateway | Prefetches recent messages on a new session's first turn and enables `chat_history`. |
| `POST /control/events` (optional) | Helpdesk → Server | Pauses or resumes auto-replies and records operator messages. |

---

## Workspaces & Documentation

| `WORKSPACE_PROVIDER` | Description |
| --- | --- |
| `local-fs` (default) | Direct host directory access and OS-process execution; for local development or trusted inputs only. |
| `local-bwrap` | Linux `bubblewrap` namespace isolation (read-only `/agent`, isolated writable `/workspace`). |
| `openviking` | OpenViking-managed workspace files with `local-bwrap` command execution by default. |
| `aliyun-agenticfs` | Alibaba Cloud AgenticFS mounts + ACS container sandboxes (multi-replica requires MongoDB). |

- Public exports: [API.md](./API.md)
- AI coding skill: [`skills/bot/SKILL.md`](./skills/bot/SKILL.md)
- Security policy: [SECURITY.md](./SECURITY.md)

## Development

Node.js `^20.18.1` or `>=22`:

```sh
npm ci
npm run build
npm run typecheck
npm test
npm pack --dry-run
```

## License

[MIT](./LICENSE)
