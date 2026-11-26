# @nia-teams/bot

[English](./README.md) | 简体中文

`@nia-teams/bot` 是基于 [`@nia-teams/agent-core` 与 `@nia-teams/ai`](https://github.com/nia-teams/cloud-agent) 的服务端框架，支持将 Agent 接入微信、企业微信、飞书、钉钉、Slack 等平台或自有应用。每个单聊或群聊拥有独立的 `/workspace` 工作目录，Agent 可在其中读写文件、执行命令；所有会话共享只读的 `/agent` 目录。

```sh
npm install @nia-teams/bot
npx skills add nia-teams/bot --skill bot -y
```

---

## 系统架构

![@nia-teams/bot 架构](./docs/assets/architecture-cn.png)

| 渠道类型 | 支持平台 |
| --- | --- |
| 自有客户端 | Web、iOS / Android、桌面端、小程序 |
| IM 与办公协同 | 微信、企业微信、飞书、钉钉、Slack、Discord、Telegram、WhatsApp、Microsoft Teams、Lark、LINE |
| 客服与工单 | 在线客服、工单系统、运营后台 |

---

## 快速开始

### 1. 本地 Web 示例

启动后访问 `http://127.0.0.1:4100`（[源码](./examples/local-web-chat/server.ts)）：

```sh
git clone https://github.com/nia-teams/bot.git && cd bot
npm ci
LLM_API_KEY=sk-... LLM_BASE_URL=https://api.deepseek.com/v1 LLM_MODEL=deepseek-chat npm run demo
```

### 2. 接入消息网关

创建 `./agent/SOUL.md` 与 `./agent/AGENTS.md`，将下方代码存为 `server.mjs` 并运行（完整示例见 [`examples/quickstart-webhook.ts`](./examples/quickstart-webhook.ts)，自定义适配器见 [`examples/custom-adapter.ts`](./examples/custom-adapter.ts)）：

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
    // 按群或按租户签发凭证时，在此校验允许访问的 event.groupId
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

## 接口协议

支持 **Web/App 直连** 与 **消息网关接入**，完整字段与状态码见[协议规范](./docs/SPECIFICATION_CN.md)。

| 接口 | 方向 | 说明 |
| --- | --- | --- |
| `POST /events` | 调用方 → 服务端 | 经 `authenticate` 鉴权后接收消息与附件，按 `eventId` 去重并返回 `202`。 |
| `GET /sessions/:id/events` | 服务端 → Web/App | 直连时（`POST /events` 不传 `channel`）通过 SSE 推送会话快照与实时事件。 |
| `POST outboundUrl` | 服务端 → 消息网关 | 模型调用 `send_message` 时触发，向当前 `groupId` 发送文本、媒体、文件或卡片。 |
| `GET historyUrl`（可选） | 服务端 → 消息网关 | 新会话首轮预取近期消息，并启用 `chat_history` 工具。 |
| `POST /control/events`（可选） | 客服后台 → 服务端 | 暂停或恢复自动回复，记录人工客服消息。 |

---

## 工作空间与文档

| `WORKSPACE_PROVIDER` | 说明 |
| --- | --- |
| `local-fs`（默认） | 直接读写宿主机目录并以当前进程权限执行命令，仅限本地开发或受控输入。 |
| `local-bwrap` | Linux `bubblewrap` 命名空间隔离（`/agent` 只读，`/workspace` 独立可写）。 |
| `openviking` | OpenViking 管理工作区文件，命令执行默认使用 `local-bwrap`。 |
| `aliyun-agenticfs` | 阿里云 AgenticFS 挂载 + ACS 容器沙箱（多副本部署需配 MongoDB）。 |

- 公开导出：[API.md](./API.md)
- AI 编程助手指引：[`skills/bot/SKILL.md`](./skills/bot/SKILL.md)
- 安全边界：[SECURITY.md](./SECURITY.md)

## 本地开发

Node.js `^20.18.1` 或 `>=22`：

```sh
npm ci
npm run build
npm run typecheck
npm test
npm pack --dry-run
```

## 开源协议

[MIT](./LICENSE)
