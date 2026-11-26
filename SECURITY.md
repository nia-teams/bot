# Security Policy

Report suspected vulnerabilities privately through [GitHub Security Advisories](https://github.com/nia-teams/bot/security/advisories/new). Include the affected version, impact, and reproduction steps; redact credentials and private data. Coordinate disclosure with the maintainers rather than posting a public issue.

- **Execution isolation:** `local-fs` runs shell commands with the service user's OS permissions; use it only on trusted hosts with trusted inputs. `local-bwrap` relies on working Linux bubblewrap namespaces. `aliyun-agenticfs` relies on ACS isolation and correctly configured CSI mounts. OpenViking inherits its inner provider's execution boundary.
- **Authorization:** The embedder owns `authenticate`, `authenticateControl`, and session stream authorization. Verify platform events, authorize room and parent-workspace bindings, and route delivery by the bound group. A custom `webhookRoute` must verify the platform request before emitting events.
- **Downloads:** The default `validatePublicDownloadUrl` policy requires public HTTPS, rejects redirects, and rejects nonpublic IPv4 answers at socket lookup. For private media, implement `downloadAttachment` with room/event authorization and an explicit destination policy. Never use trusted service URL rules for untrusted attachment URLs.

See the [protocol specification](./docs/SPECIFICATION.md) for exact boundaries.
