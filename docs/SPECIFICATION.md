# `@nia-teams/bot` Protocol Specification

English | [简体中文](./SPECIFICATION_CN.md)

External gateways verify native platform signatures and normalize events; `@nia-teams/bot` owns room binding, workspace mounting, model turns, and tool dispatch; adapters handle outbound delivery and chat history. See the [README](../README.md) for quick start and [API.md](../API.md) for public exports.

## 1. Room Binding & Session Lifecycle

- **Identifier validation**: Ingress validates `botId`, `groupId`, `eventId`, sender `userId`, and optional `eventType` via `validateGroupId` — nonempty, lossless UTF-8 round trip, trimmed, ≤256 Unicode code points, no ASCII control characters or DEL, case-sensitive. Optional `channel` must be registered in `EndpointRegistry`, trimmed, and ≤256 UTF-16 code units. `channelChatType` is `"private"` or `"group"`.
- **Room pinning & shared workspaces**: Each `(botId, groupId)` pins `channel`, `channelChatType`, and initial `metadata` on first creation; later events never overwrite them. Forum topics can pass `metadata.parentGroupId` on first creation to share `/workspace` under one parent group while keeping sessions and deduplication windows separate. Later events carrying `metadata.parentGroupId` must match, and `authenticate` must verify parent-workspace access.
- **Workspace allocation (`workspaceKey`)**: `WorkspaceProvider.ensure(workspaceKey)` receives a deterministic key derived from `parentGroupId` (or `groupId` when absent), never from sender `userId`.
- **Session ID (`sessionId`)**: Opaque server-issued string; URL-encode when calling `GET /sessions/:id/events`.

### 1.1 Automatic Session Rollover

Only ordinary actionable ingress events check rollover. Silent messages, pause/resume control events, and `assistant` injections do not roll sessions; active runs or non-empty queues prevent rollover; archived or errored idle sessions roll immediately on the next actionable message.

When either condition holds, the current session is archived and a new session opens while `/workspace` files remain intact:
1. **Daily boundary**: Previous ordinary `assistant` / `tool` message is before **04:00 `Asia/Shanghai`** of the current day (checked on demand at ingress, no background timer).
2. **Context threshold**: Projected prompt usage (prior input tokens + new message and attachment text) reaches **~60%** of `contextWindow` (default `200000`).

### 1.2 Ingress Deduplication

Session assignment per room is serialized. Each room retains recent `eventId`s across rollovers; duplicate `eventId` retries immediately return `202` with the current `sessionId`, `deduplicated: true`, and `rolledOver: false` without duplicating messages or replaying delivery. Restart durability depends on `DocStore` and does not replace downstream callback idempotency.

## 2. HTTP Routes & Human Takeover

| Route | Auth & Response |
| --- | --- |
| `GET /healthz`, `HEAD /healthz` | Unauthenticated `200`; GET returns `{"ok":true}`, HEAD returns no body. |
| `POST /events` | Validates standard fields, then calls `authenticate(event, proof)` (`proof` is the raw `Authorization` header). Returns `202` `{ sessionId, eventId, timestamp, rolledOver, deduplicated? }` (or `{ ignored: true }` under `mention-only`); invalid payloads or auth failures return `400`. |
| `POST /control/events` | Calls `authenticateControl(proof)` (returns `401` if unconfigured or `ingressInternal` is disabled). Acts only on existing rooms without modifying channel or metadata. Returns `202`, or `400` on invalid requests. |
| `POST <webhookRoute.path>` | In-process adapter route: passes raw headers and body to `webhookRoute.handle` for verification and normalization, returning the adapter's status and body verbatim (`400` on invalid input, `503` on enqueue failure). |
| `GET /sessions/:id/events` | Authorizes `(workspaceKey, Authorization)` and session binding before streaming snapshots and live events over SSE (`401` on failure). |

All POST routes enforce a `1 MiB` body limit, 30s request timeout, and 15s header timeout. `listen` binds `0.0.0.0:3000` by default; pass `127.0.0.1` for loopback-only access.

### 2.1 `POST /events` Fields & Group Mention Policy

- **Required fields**: `eventId`, `botId`, `groupId`, `channelChatType` (`"private" | "group"`), `userId`, `userName` (nonblank, ≤256 UTF-8 bytes), `content` (empty string allowed, ≤1 MiB).
- **Optional fields**: `channel`, `addressed` (boolean), `contentType` (`text | image | file | audio | video`), `mediaUrl` (≤4096 chars), `fileName` (≤256 chars), `attachments`, `metadata` (plain JSON object, ≤64 KiB serialized, reserved keys rejected), `timestamp` (Unix ms integer, defaults to now), `eventType` (defaults to `"message"`). Undeclared fields are rejected.
- **Group mention policy (`GROUP_POLICY`)**: Applies only when `channelChatType: "group"` and `addressed: false` (private chats and omitted `addressed` trigger a turn):
  - `mention-silent` (default): Appends message text as context without waking the model or downloading attachments.
  - `mention-only`: Drops the event, returning `{ ignored: true }` without recording a receipt.
  - `always`: Ignores `addressed: false` and triggers a turn on every group message.

### 2.2 `POST /control/events` Human Takeover

Supported fields: `eventId`, `botId`, `groupId` (required), plus optional `userId` (default `"system"`), `userName` (default `"System"`), `content`, `timestamp`, `eventType`, `role` (`"user" | "assistant" | "system"`, default `"system"`), `silent`, `paused`, `accountId`, `traceId`. Requires pairing `hooks: createSessionGateHooks()` and `formatMessagesForLLM: projectIngressMessage` in `startFramework`.

- **Pause auto-replies**: `paused: true` suppresses subsequent model turns (in-flight external tool calls are not rolled back).
- **Resume auto-replies**: `paused: false` clears the pause; if `silent !== true` and `role !== "assistant"`, a turn starts immediately.
- **Record operator replies**: Pass `role: "assistant"`, `silent: true` to append operator replies to history; `system` events stay in conversation history and never escalate to the system prompt.

## 3. Attachments, Vision & Audio Transcription

Each event accepts up to 16 `attachments`, each requiring `kind` (`image | file | audio | media`) and `key`, with optional `name`, `mimeType`, `eventId`, `mediaUrl`, and `hasTranscript` (omitting `attachments` while setting top-level `mediaUrl` normalizes to a single attachment).

- **On-demand staging**: Before a model turn, pending non-silent attachments are downloaded to `/workspace/inbox/` (≤20 MiB per file; existing files reused). `mention-silent` messages keep text only and skip downloads.
- **Vision input**: Verified by magic bytes (PNG, JPEG, GIF87a/GIF89a, WebP — ignoring extensions and `mimeType`), passing up to the **4 most recent images (≤5 MiB each, ≤10 MiB total)** in chronological order; other files remain in `/workspace/inbox/`. `read` on workspace images uses the same budget.
- **Audio transcription**: For `audio` attachments without a transcript, optional `transcribeAudio` (60s timeout) caches transcripts in `/workspace/inbox/` and appends them to model input; failures keep the audio file intact.

## 4. Adapters & Callback Protocol

Custom adapters implement `EndpointAdapter` (required `channel` and `sendMessage(ctx, messages)`; optional `outboundTypes`, `mcpServers`, `webhookRoute`, `downloadAttachment`, `getChatHistory`, `createExtensionTools`). `ctx` is populated from the bound session so the model cannot override `groupId`.

### 4.1 Outbound Delivery (`send_message` → `POST outboundUrl`)

`send_message({ messages })` sends 1–4 messages per call across 5 built-in types:

| `contentType` | Field Requirements |
| --- | --- |
| `text` | Nonempty `content`; optional nonempty string array `mentions` and `replyToEventId`. |
| `image` | `mediaUrl` or `/workspace/` `filePath`. |
| `file` | Nonempty `fileName`, plus `mediaUrl` or `/workspace/` `filePath`; optional nonnegative `fileSize`. |
| `audio`, `video` | `mediaUrl` or `/workspace/` `filePath`; optional nonnegative `duration`. |

Register custom schemas (e.g. `card`) via `defineOutboundType({ contentType, description?, properties, required? })` (Ajv strict mode, undeclared properties rejected). When `filePath` is given without `mediaUrl` and `uploadMedia(sandbox, filePath, isImage, signal)` is configured, the file is uploaded first to populate `mediaUrl`.

`createWebhookAdapter` POSTs to `outboundUrl` (15s default timeout, redirects disabled) with `taskId` (UUID per call), `traceId`, `botId`, `sessionId`, `groupId`, `channelChatType`, `metadata`, `messages`, and `timestamp`.

Gateway JSON response (≤64 KiB) `{ success, status, taskId, results? }`:
- `sent`: All messages delivered.
- `queued` / `partial` / `timeout`: Queued, partially delivered, or unknown (HTTP 408 / 5xx / network timeouts map to `timeout`). Not returned as tool errors, preventing duplicate sends from automatic model retries.
- `failed`: Nothing sent (other 4xx or invalid JSON map here); returned to the model as a tool error.

### 4.2 Chat History (`chat_history` → `GET historyUrl`)

`GET historyUrl` passes `botId`, `groupId`, and optional `limit` (1–200, default 50), `since`, `until` (Unix ms). Gateway returns `{ status: "success", chatType, groupName?, items, hasMore }` (≤4 MiB) with `eventId`, `sendTime`, `origin`, `contentType`, `userId`, `userName`, `content`.

New sessions prefetch up to 50 prior messages before the first model turn (deduplicating `eventId`, non-blocking on failure). Omitting `historyUrl` disables both prefetch and `chat_history`.

### 4.3 Integration Patterns

- **External HTTP gateway**: See [`examples/quickstart-webhook.ts`](../examples/quickstart-webhook.ts); gateway verifies native webhooks, calls `POST /events`, and serves `outboundUrl` / `historyUrl`.
- **In-process adapter**: See [`examples/custom-adapter.ts`](../examples/custom-adapter.ts); mount `webhookRoute` for native verification and `downloadAttachment` for private media (paths must be unique and avoid built-in routes).

## 5. MCP, Workspace Isolation & URL Policies

### 5.1 MCP Servers

`McpServerConfig` (unique `name`, `url`, optional static `headers`) uses Streamable HTTP JSON-RPC 2.0 (starting version `2025-03-26`, JSON or SSE, 30s discovery timeout, 60s call timeout, 8 MiB response cap, redirects disabled).

Model-supplied `_meta` is stripped and replaced with `buildTrustedMcpMeta` (bound session, group, trigger event, and idempotency keys `sessionId` / `turnId` / `toolCallId` / `eventId`); static headers stay hidden from the model.

### 5.2 `WorkspaceProvider` Isolation Boundaries

File tools expose virtual POSIX paths `/workspace` (read-write) and `/agent` (read-only), blocking NUL bytes, backslashes, `..` traversal, and unsafe symlinks/hardlinks:

- **`local-fs`**: Direct host directory access and OS-user execution; **no multi-tenant isolation**, local development or trusted inputs only.
- **`local-bwrap`**: Linux `bubblewrap` namespaces with cleared env, dropped capabilities, read-only `/agent`, isolated writable `/workspace` (`0700`), and ephemeral `/tmp`. Fails closed if `bubblewrap` is unavailable.
- **`openviking`**: Manages file state via OpenViking while delegating command execution to its inner provider (`local-bwrap` by default).
- **`aliyun-agenticfs`**: CSI-mounted Alibaba Cloud AgenticFS with isolated ACS container command sandboxes (60s max timeout, 1 MiB output cap, process-group cleanup).

### 5.3 Outbound URL Policies

| Policy Function / Scope | Permitted Destinations |
| --- | --- |
| `validateServiceUrl` (LLM & webhook callbacks) | HTTPS, or explicit loopback HTTP (`127.0.0.1`, `localhost`, `[::1]`); no credentials or `#fragment`. |
| `validateHttpServerUrl` (OpenViking server) | HTTPS, or internal HTTP (loopback, RFC 1918 IPv4, single-label service names, `.svc` / `.svc.cluster.local`). |
| `parseMcpServers` (MCP servers) | Public hosts require HTTPS; internal HTTP matches above except loopback allows only `127.0.0.1`. |
| `validatePublicDownloadUrl` (default attachment downloads) | **Public HTTPS only** (rejects IPv6 literals, internal suffixes, private/reserved IPv4, and redirects; checks all resolved IPv4 records at connect time, 60s timeout, 20 MiB cap). |

Never reuse internal service URL rules for untrusted attachment URLs; implement authenticated private media downloads via `EndpointAdapter.downloadAttachment`. See [SECURITY.md](../SECURITY.md).
