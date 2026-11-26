import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const source = (path: string) => readFile(new URL(path, root), 'utf8');

test('README TypeScript snippets and runnable examples typecheck cleanly', { timeout: 30_000 }, async () => {
  const cwd = fileURLToPath(root);
  const temp = join(cwd, '.tmp-doc-typecheck');
  await rm(temp, { recursive: true, force: true });
  try {
    await execFileSync(process.execPath, ['-e', `
      import { mkdirSync } from 'node:fs';
      mkdirSync(${JSON.stringify(temp)}, { recursive: true });
    `], { cwd });
    const files: string[] = ['examples/quickstart-webhook.ts', 'examples/custom-adapter.ts'];
    for (const [docIndex, path] of ['README.md', 'README_CN.md'].entries()) {
      const blocks = [...(await source(path)).matchAll(/^```ts\n([\s\S]*?)^```$/gm)];
      assert.ok(blocks.length >= 1, `${path}: expected at least one TypeScript snippet`);
      for (const [blockIndex, [, code]] of blocks.entries()) {
        const file = join(temp, `readme-${docIndex}-${blockIndex}.ts`);
        await writeFile(file, code!);
        files.push(file);
      }
    }
    const tsconfig = join(temp, 'tsconfig.json');
    await writeFile(tsconfig, JSON.stringify({
      extends: '../tsconfig.json',
      compilerOptions: {
        noEmit: true,
        paths: {
          '@nia-teams/bot': ['../src/index.ts'],
          '@nia-teams/bot/adapters/webhook': ['../src/adapters/webhook.ts'],
        },
      },
      include: files.map(f => f.startsWith(temp) ? f.slice(temp.length + 1) : `../${f}`),
    }));
    execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', tsconfig], { cwd, timeout: 25_000 });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('relative Markdown links point to repository files and SKILL.md stays self-contained', async () => {
  const skillRoot = new URL('skills/bot/', root);
  for (const path of ['README.md', 'README_CN.md', 'docs/SPECIFICATION.md', 'docs/SPECIFICATION_CN.md',
    'API.md', 'AGENTS.md', 'SECURITY.md', 'skills/bot/SKILL.md']) {
    const base = new URL(path, root);
    const markdown = (await source(path)).replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*$/gm, '');
    const destinations = [
      ...markdown.matchAll(/\]\(\s*(?:<([^>]+)>|([^\s)]+))/g),
      ...markdown.matchAll(/^\s*\[[^\]\n]+\]:\s*(?:<([^>]+)>|([^\s]+))/gm),
    ];
    for (const [, angle, bare] of destinations) {
      const target = (angle ?? bare)!;
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(target)) continue;
      const file = new URL(target, base);
      assert.ok(file.href.startsWith(root.href), `${path}: link escapes repository: ${target}`);
      if (path === 'skills/bot/SKILL.md') {
        assert.ok(file.href.startsWith(skillRoot.href), `SKILL.md link escapes installed skill tree: ${target}`);
      }
      await assert.doesNotReject(access(file), `${path}: missing ${target}`);
    }
  }
});

test('SKILL.md uses standard name/description frontmatter without extra keys', async () => {
  const raw = await source('skills/bot/SKILL.md');
  assert.ok(raw.startsWith('---\n'), 'SKILL.md must begin with YAML frontmatter');
  const [, frontmatter = ''] = raw.split('---\n', 3);
  const keys = [...frontmatter.matchAll(/^([A-Za-z0-9_-]+):\s*(.+)$/gm)];
  assert.deepEqual(keys.map(([, key]) => key), ['name', 'description']);
  for (const [, key, value] of keys) {
    const trimmed = value!.trim();
    if (!trimmed.startsWith('"') && !trimmed.startsWith("'")) {
      assert.ok(!/:\s/.test(trimmed), `SKILL.md unquoted YAML scalar '${key}' must not contain ': '`);
      assert.ok(!/^[!%&*?@`|>{[\]-]/.test(trimmed), `SKILL.md unquoted YAML scalar '${key}' starts with YAML indicator`);
    }
  }
  const name = keys[0]?.[2]?.trim();
  const description = keys[1]?.[2]?.trim() ?? '';
  assert.equal(name, 'bot');
  assert.ok(description.length >= 101, 'SKILL.md description should be descriptive (>= 101 chars)');
  assert.ok(!/[\u3400-\u9fff]/.test(description), 'SKILL.md description should be in English');
  const lines = raw.trimEnd().split('\n').length;
  assert.ok(lines >= 30 && lines <= 80, `Expected concise SKILL.md (30-80 lines), got ${lines}`);
});

test('API inventory matches fresh declarations for all exported subpaths', { timeout: 30_000 }, async () => {
  const output = await mkdtemp(join(tmpdir(), 'bot-doc-api-'));
  const cwd = fileURLToPath(root);
  try {
    // The temp tree must retain ESM declaration resolution even when dist is absent.
    await writeFile(join(output, 'package.json'), '{"type":"module"}');
    await symlink(join(cwd, 'node_modules'), join(output, 'node_modules'), 'dir');
    execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json',
      '--emitDeclarationOnly', '--skipLibCheck', '--outDir', output], { cwd, timeout: 25_000 });
    const inventory = execFileSync(process.execPath, ['scripts/list-exports.mjs', output], { cwd, encoding: 'utf8', timeout: 10_000 });
    assert.equal(inventory, await source('API.md'), 'Regenerate with npm run build && node scripts/list-exports.mjs');
  } finally { await rm(output, { recursive: true, force: true }); }
});
