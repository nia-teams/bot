# Contributing to @nia-teams/bot

Use Node.js 20.18.1+ within 20.x, or 22+. Python 3 is needed for command-only runner tests. Namespace tests skip when bubblewrap cannot run.

```sh
npm ci
npm run build
npm run typecheck
npm test
npx tsx examples/quickstart-webhook.ts
npm pack --dry-run
```

- `src/ingress.ts` and `src/http-server.ts` own normalized ingress and authorization boundaries. Endpoints own platform verification and external delivery.
- `src/providers/` owns workspace lifecycle and command execution. Keep command-only sandboxes working without direct host mounts. `local-fs` is trusted direct execution.
- `src/tools/` owns workspace and endpoint contracts. Preserve path and size checks, group binding, and safe attachment download defaults. Test demos with a scripted client.
- Keep [READMEs in English](./README.md) and [Chinese](./README_CN.md), the [English](./docs/SPECIFICATION.md) and [Chinese](./docs/SPECIFICATION_CN.md) specifications, and the [package skill](./skills/bot/SKILL.md) synchronized when behavior, defaults, or public signatures change.
- Keep README Quick Start snippets and runnable examples ([`examples/quickstart-webhook.ts`](./examples/quickstart-webhook.ts) and [`examples/custom-adapter.ts`](./examples/custom-adapter.ts)) type-checked. Regenerate [API.md](./API.md) with `npm run build && node scripts/list-exports.mjs` after export changes. The documentation tests verify snippets, relative links, and the declaration inventory.
