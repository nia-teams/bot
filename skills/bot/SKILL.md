---
name: bot
description: Use when deploying an AI agent as a Node.js server or connecting a bot to WeChat, WeCom, Feishu, Lark, DingTalk, Slack, Discord, Telegram, WhatsApp, Microsoft Teams, LINE, live-chat helpdesks, or custom Web and mobile apps with @nia-teams/bot and isolated per-chat workspaces.
---

`@nia-teams/bot` hosts multi-user agents over `@nia-teams/agent-core` and `@nia-teams/ai`:
- **Bot** (`botId`): shared read-only `/agent` directory. `SOUL.md` and `AGENTS.md` are required (missing either fails the turn with no fallback); `/agent/skills/<name>/SKILL.md` is optional.
- **Group** (`groupId`): isolated writable `/workspace` (`USER.md`, `MEMORY.md`, `/workspace/inbox/`), pinned to `channel` on first creation (`metadata.parentGroupId` shares `/workspace` across forum topics while keeping sessions separate).
- **Session**: active conversation for `(botId, groupId)`, rolling over on day or context boundaries without rotating `/workspace`.

## Integration Modes

- **Direct Web/App (SSE)**: omit `channel` on `POST /events` and stream from `GET /sessions/:id/events`. Replies stream directly (`send_message` and `chat_history` are not mounted).
- **Messaging Gateway (`@nia-teams/bot/adapters/webhook`)**: register `createWebhookAdapter` in `createEndpointRegistry` (or set `WEBHOOK_OUTBOUND_URL` in `loadConfig`). Assistant text stays internal; user-visible replies leave only via `send_message`.
- **In-Process `EndpointAdapter`**: verify platform signatures against `req.rawBody` inside `webhookRoute.handle`, and send outbound items to `ctx.groupId` in `sendMessage`.

## Key Contracts

- **Default config**: under `WORKSPACE_PROVIDER=local-fs`, `loadConfig` requires `BOT_ID`, `LLM_API_KEY`, `LLM_MODEL`, `LOCAL_AGENT_DIR`, and `LOCAL_WORKSPACES_ROOT_DIR`.
- **Paired session gate**: configure `hooks: createSessionGateHooks()` and `formatMessagesForLLM: projectIngressMessage` together. Configuring only one throws at startup; omitting both disables group `@` gating (`mention-silent`) and rejects `silent: true` and `/control/events` human takeover events.
- **Ingress auth (`authenticate(event, proof)`)**: verify `proof` (raw `Authorization` header on `POST /events`) and authorize `event.botId`, `event.channel`, `event.groupId`, and `event.metadata?.parentGroupId`; throw to reject.
- **Outbound retries**: `send_message` always targets session-bound `ctx.groupId` (custom schemas via `defineOutboundType`). Return `status: 'failed'` only when nothing was sent; `sent`, `queued`, `partial`, and `timeout` suppress automatic model retries.
- **History & takeover**: omitting `historyUrl` / `getChatHistory` disables first-turn prefetch and `chat_history`. `POST /control/events` uses `authenticateControl` to pause (`paused: true`), resume (`paused: false`), or record operator replies (`role: 'assistant', silent: true`).
- **Attachments**: staged into `/workspace/inbox/` on actionable turns (raster images also enter vision input). Default downloads require public HTTPS; implement `downloadAttachment` for private media, `uploadMedia` for outbound `/workspace/...` files, and `transcribeAudio` for audio.
- **Reserved tool names**: MCP and extension tools cannot use built-in names (`send_message`, `chat_history`, `shell`, `read`, `write`, `edit`) or shell/file aliases (`bash`, `read_file`, `write_file`, `edit_file`), preventing external tools from shadowing confined workspace tools. Spread `buildTrustedMcpMeta(ctx)` when customizing `mcpMeta`.
- **Isolation & replicas**: `local-fs` runs commands directly as the host OS user without sandboxing (use workspace-relative paths, `"$WORKSPACE_DIR"`, or `"$AGENT_DIR"`). Use `local-bwrap`, `openviking`, or `aliyun-agenticfs` for untrusted workloads, and configure MongoDB + Redis for multi-replica deployments.

## References

- Declarations & exports: `node_modules/@nia-teams/bot/dist/**/*.d.ts`, `node_modules/@nia-teams/bot/API.md`
- Examples (`npx tsx`): `node_modules/@nia-teams/bot/examples/{quickstart-webhook.ts,custom-adapter.ts,local-web-chat/server.ts}`
- Wire protocol & limits: `node_modules/@nia-teams/bot/docs/SPECIFICATION.md`
