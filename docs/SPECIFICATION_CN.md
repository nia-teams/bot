# `@nia-teams/bot` 协议规范

[English](./SPECIFICATION.md) | 简体中文

外部网关负责原平台验签与事件归一化；`@nia-teams/bot` 负责群组绑定、工作目录挂载、模型轮次与工具调度；适配器负责出站投递与历史查询。快速开始见 [README](../README_CN.md)，公开导出见 [API.md](../API.md)。

## 1. 群组绑定与会话生命周期

- **标识符校验**：入站通过 `validateGroupId` 校验 `botId`、`groupId`、`eventId`、发送者 `userId` 及可选 `eventType`——非空、UTF-8 可无损往返、首尾无空白、≤256 个 Unicode 码点、不含 ASCII 控制符或 DEL，区分大小写。可选 `channel` 须已在 `EndpointRegistry` 注册，≤256 个 UTF-16 码元且首尾无空白。`channelChatType` 取值为 `"private"` 或 `"group"`。
- **群组绑定与共享工作目录**：每个 `(botId, groupId)` 首次创建时固定 `channel`、`channelChatType` 与初始 `metadata`，后续事件不会覆盖。论坛话题可在首次入站时传入 `metadata.parentGroupId`，使同一父群下的多个话题共享 `/workspace`，同时保持独立的会话与去重窗口。后续请求若携带 `metadata.parentGroupId` 须与首次一致，且 `authenticate` 须校验该话题有权共享父群目录。
- **工作目录分配（`workspaceKey`）**：`WorkspaceProvider.ensure(workspaceKey)` 接收由 `parentGroupId`（无父群则取 `groupId`）派生的确定性标识，不按发送者 `userId` 分配。
- **会话 ID（`sessionId`）**：服务端签发的不透明字符串；请求 `GET /sessions/:id/events` 时做 URL 编码即可。

### 1.1 会话自动切分

仅普通入站消息触发切分检查。静默消息、暂停/恢复控制事件与 `assistant` 注入事件不触发切分；运行中或输入队列非空的会话不切分；已归档或出错的空闲会话在收到下一条消息时直接切分。

满足以下任一条件时，当前会话归档并开启新会话，`/workspace` 文件保留：
1. **跨日切分**：上一条普通 `assistant` / `tool` 消息早于当日 **04:00 `Asia/Shanghai`**（入站时按需判断，无后台定时器）。
2. **上下文阈值**：预估输入用量（历史输入 token + 新消息与附件文本）达到 `contextWindow`（默认 `200000`）的 **约 60%**。

### 1.2 入站去重

同一群组的会话分配串行执行。每个群组跨会话保留近期已接收的 `eventId`；重复推送同一 `eventId` 直接返回 `202`（含当前 `sessionId`、`deduplicated: true`、`rolledOver: false`），不重复入库或重放投递。跨重启持久性取决于所配 `DocStore`，不替代下游回调侧的幂等处理。

## 2. HTTP 路由与人工接管

| 路由 | 鉴权与响应 |
| --- | --- |
| `GET /healthz`、`HEAD /healthz` | 免鉴权返回 `200`；GET 返回 `{"ok":true}`，HEAD 无响应体。 |
| `POST /events` | 校验标准字段后调用 `authenticate(event, proof)`（`proof` 为原始 `Authorization` 头）。成功返回 `202` `{ sessionId, eventId, timestamp, rolledOver, deduplicated? }`（`mention-only` 忽略时返回 `{ ignored: true }`）；参数错误或鉴权失败返回 `400`。 |
| `POST /control/events` | 调用 `authenticateControl(proof)`（未配置或未启用 `ingressInternal` 返回 `401`）。仅作用于已有群组，不修改渠道或元数据。成功返回 `202`，非法请求返回 `400`。 |
| `POST <webhookRoute.path>` | 进程内适配器路由：将原始请求头与请求体交给 `webhookRoute.handle` 验签并转为入站事件，原样返回适配器状态码与响应体。验签或格式错误返回 `400`，入队失败返回 `503`。 |
| `GET /sessions/:id/events` | 按 `(workspaceKey, Authorization)` 鉴权并校验会话归属后，通过 SSE 推送会话快照与实时事件（失败返回 `401`）。 |

所有 POST 路由请求体上限 `1 MiB`，请求超时 30 秒，请求头超时 15 秒。`listen` 默认绑定 `0.0.0.0:3000`；仅本机访问时传入 `127.0.0.1`。

### 2.1 `POST /events` 字段与群聊策略

- **必填字段**：`eventId`、`botId`、`groupId`、`channelChatType`（`"private" | "group"`）、`userId`、`userName`（非空白，≤256 UTF-8 字节）、`content`（允许空串，≤1 MiB）。
- **可选字段**：`channel`、`addressed`（布尔值）、`contentType`（`text | image | file | audio | video`）、`mediaUrl`（≤4096 字符）、`fileName`（≤256 字符）、`attachments`、`metadata`（普通 JSON 对象，序列化后 ≤64 KiB，禁用保留字段名）、`timestamp`（Unix 毫秒整数，默认当前时间）、`eventType`（默认 `"message"`）。拒绝未声明字段。
- **群聊唤醒策略（`GROUP_POLICY`）**：仅对 `channelChatType: "group"` 且 `addressed: false` 的消息生效（私聊或未传 `addressed` 均触发回复）：
  - `mention-silent`（默认）：追加消息文本为上下文，不触发模型推理，不下载附件。
  - `mention-only`：直接丢弃，返回 `{ ignored: true }` 且不记回执。
  - `always`：忽略 `addressed: false`，每条群消息均触发回复。

### 2.2 `POST /control/events` 人工接管

支持字段：`eventId`、`botId`、`groupId`（必填），以及可选的 `userId`（默认 `"system"`）、`userName`（默认 `"System"`）、`content`、`timestamp`、`eventType`、`role`（`"user" | "assistant" | "system"`，默认 `"system"`）、`silent`、`paused`、`accountId`、`traceId`。需在 `startFramework` 中成对配置 `hooks: createSessionGateHooks()` 与 `formatMessagesForLLM: projectIngressMessage`。

- **暂停自动回复**：`paused: true` 停止触发后续模型轮次（已在执行中的外部工具调用不回滚）。
- **恢复自动回复**：`paused: false` 解除暂停；若同时满足 `silent !== true` 且 `role !== "assistant"`，立即触发一轮回复。
- **记录人工回复**：传 `role: "assistant"`、`silent: true` 将客服回复写入会话历史；`system` 事件仅作会话记录，不作为系统提示词。

## 3. 附件、视觉输入与语音转写

单条事件最多携带 16 个 `attachments`，每项必填 `kind`（`image | file | audio | media`）与 `key`，可选 `name`、`mimeType`、`eventId`、`mediaUrl`、`hasTranscript`（未传 `attachments` 但传了顶层 `mediaUrl` 时，自动转为单元素附件）。

- **按需落盘**：执行模型轮次前，下载本轮待处理非静默消息的附件至 `/workspace/inbox/`（单文件 ≤20 MiB，同名复用）。`mention-silent` 静默消息只保留文本，不下载附件。
- **视觉输入**：按文件头识别 PNG、JPEG、GIF87a/GIF89a、WebP（忽略扩展名与 `mimeType`），按时间顺序取最近最多 **4 张图片（单张 ≤5 MiB，总计 ≤10 MiB）** 送入模型；其余文件保留在 `/workspace/inbox/`。`read` 工具读取工作区图片适用同一限制。
- **语音转写**：对无转写文本的 `audio` 附件，配置 `transcribeAudio`（超时 60 秒）后将转写结果缓存在 `/workspace/inbox/` 并拼入模型输入；转写失败保留原音频文件。

## 4. 适配器与回调协议

自定义适配器实现 `EndpointAdapter`（必填 `channel` 与 `sendMessage(ctx, messages)`；可选 `outboundTypes`、`mcpServers`、`webhookRoute`、`downloadAttachment`、`getChatHistory`、`createExtensionTools`）。`ctx` 由服务端按会话绑定填充，模型无法修改目标 `groupId`。

### 4.1 出站投递（`send_message` → `POST outboundUrl`）

`send_message({ messages })` 单次发送 1–4 条消息，内置 5 种类型：

| `contentType` | 字段要求 |
| --- | --- |
| `text` | 非空 `content`；可选非空字符串数组 `mentions` 与 `replyToEventId`。 |
| `image` | `mediaUrl` 或 `/workspace/` 下的 `filePath`。 |
| `file` | 非空 `fileName`，以及 `mediaUrl` 或 `/workspace/` 下的 `filePath`；可选非负 `fileSize`。 |
| `audio`、`video` | `mediaUrl` 或 `/workspace/` 下的 `filePath`；可选非负 `duration`。 |

可通过 `defineOutboundType({ contentType, description?, properties, required? })` 注册自定义消息结构（如 `card`，Ajv 严格模式校验，拒绝未声明字段）。传入本地 `filePath` 且配置了 `uploadMedia(sandbox, filePath, isImage, signal)` 时，服务端先上传文件并填入 `mediaUrl`。

`createWebhookAdapter` 向 `outboundUrl` 发送 POST（默认超时 15 秒，禁止重定向），请求体含 `taskId`（每次调用生成 UUID）、`traceId`、`botId`、`sessionId`、`groupId`、`channelChatType`、`metadata`、`messages`、`timestamp`。

网关返回 JSON（≤64 KiB）`{ success, status, taskId, results? }`：
- `sent`：全部投递成功。
- `queued` / `partial` / `timeout`：已入队、部分成功或结果未知（HTTP 408 / 5xx / 网络超时归入 `timeout`）。这三类状态不作为工具错误返回，避免模型重试导致重复发消息。
- `failed`：尚未发出任何消息（其他 4xx 或非法 JSON 归入此类），作为工具错误返回模型。

### 4.2 历史查询（`chat_history` → `GET historyUrl`）

`GET historyUrl` 携带查询参数 `botId`、`groupId` 及可选 `limit`（1–200，默认 50）、`since`、`until`（Unix 毫秒时间戳）。网关返回 `{ status: "success", chatType, groupName?, items, hasMore }`（≤4 MiB），每项含 `eventId`、`sendTime`、`origin`、`contentType`、`userId`、`userName`、`content`。

新会话首轮推理前自动拉取触发前的最近 50 条记录（按 `eventId` 去重，失败不阻断回复）。未配置 `historyUrl` 时，首轮预取与 `chat_history` 工具一并关闭。

### 4.3 接入方式

- **外部 HTTP 网关**：见 [`examples/quickstart-webhook.ts`](../examples/quickstart-webhook.ts)，网关完成原平台验签后调用 `POST /events`，并处理 `outboundUrl` / `historyUrl` 回调。
- **进程内适配器**：见 [`examples/custom-adapter.ts`](../examples/custom-adapter.ts)，通过 `webhookRoute` 挂载验签路由，按需实现 `downloadAttachment` 下载私有媒体（路由路径须唯一且避开内置路由）。

## 5. MCP、工作目录隔离与 URL 校验

### 5.1 MCP 服务

`McpServerConfig`（唯一 `name`、`url` 与可选静态 `headers`）使用 Streamable HTTP JSON-RPC 2.0（起始版本 `2025-03-26`，支持 JSON 与 SSE，发现超时 30 秒、调用超时 60 秒，响应上限 8 MiB，禁止重定向）。

模型传入的 `_meta` 会被剥离并替换为 `buildTrustedMcpMeta`（含绑定的会话、群组、触发事件及幂等键 `sessionId` / `turnId` / `toolCallId` / `eventId`），静态请求头凭证不暴露给模型。

### 5.2 `WorkspaceProvider` 隔离边界

文件工具暴露虚拟路径 `/workspace`（读写）与 `/agent`（只读），拦截空字节、反斜杠、`..` 穿越与不安全软硬链接：

- **`local-fs`**：直接读写宿主机目录并以当前进程用户执行命令，**无多租户隔离**，仅限本地开发或受控输入。
- **`local-bwrap`**：Linux `bubblewrap` 命名空间隔离，清空环境变量并剥离 capabilities，只读挂载 `/agent`、独立读写挂载 `/workspace`（权限 `0700`）并提供临时 `/tmp`。`bubblewrap` 不可用时直接报错，不降级到宿主机执行。
- **`openviking`**：通过 OpenViking 管理文件状态，命令执行由内部 Provider（默认 `local-bwrap`）负责。
- **`aliyun-agenticfs`**：CSI 挂载阿里云 AgenticFS，在独立 ACS 容器沙箱中执行命令（超时上限 60 秒，输出上限 1 MiB，结束后清理进程组）。

### 5.3 出站 URL 校验

| 校验函数 / 场景 | 允许范围 |
| --- | --- |
| `validateServiceUrl`（LLM 与网关回调） | HTTPS，或显式本机回环 HTTP（`127.0.0.1`、`localhost`、`[::1]`）；禁止用户名密码与 `#fragment`。 |
| `validateHttpServerUrl`（OpenViking 服务） | HTTPS，或内网 HTTP（回环地址、RFC 1918 私网 IPv4、单标签服务名、`.svc` / `.svc.cluster.local`）。 |
| `parseMcpServers`（MCP 服务） | 公网要求 HTTPS；内网 HTTP 同上，但回环地址仅允许 `127.0.0.1`。 |
| `validatePublicDownloadUrl`（默认附件下载） | **仅公网 HTTPS**（禁止 IPv6 字面量、内网后缀、私网/保留 IPv4 与重定向；建连时逐条校验 DNS 解析出的 IPv4，超时 60 秒，上限 20 MiB）。 |

外部附件严禁复用内部服务 URL 规则；需鉴权的平台私有媒体通过 `EndpointAdapter.downloadAttachment` 实现。详见 [SECURITY.md](../SECURITY.md)。
