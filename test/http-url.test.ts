import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePublicDownloadUrl } from '../src/http-url.js';

test('public downloads reject the entire 192.0.0.0/24 and 198.18.0.0/15 special-use ranges', () => {
  for (let last = 0; last <= 255; last++) {
    assert.throws(() => validatePublicDownloadUrl(`https://192.0.0.${last}/image`), /Invalid public download URL/);
    for (const second of [18, 19]) {
      for (const third of [0, 1, 127, 255]) assert.throws(() => validatePublicDownloadUrl(`https://198.${second}.${third}.${last}/image`), /Invalid public download URL/);
    }
  }
  for (const address of ['192.0.1.1', '198.17.255.255', '198.20.0.0', '8.8.8.8']) assert.equal(validatePublicDownloadUrl(`https://${address}/`).hostname, address);
});

import { loadConfig } from '../src/config.js';
import { createWebhookAdapter } from '../src/adapters/webhook.js';

const localEnv = { BOT_ID: 'bot', LLM_MODEL: 'demo', LLM_API_KEY: 'demo', WORKSPACE_PROVIDER: 'local-fs', LOCAL_AGENT_DIR: '/agent', LOCAL_WORKSPACES_ROOT_DIR: '/data' };
test('service configuration accepts HTTPS and explicit IPv4, IPv6 or named loopback HTTP', () => {
  for (const base of ['https://service.example', 'http://127.0.0.1:3033', 'http://localhost:3033', 'http://[::1]:3033']) {
    const url = `${base}/service`;
    const config = loadConfig({ ...localEnv, WEBHOOK_OUTBOUND_URL: url, WEBHOOK_HISTORY_URL: url, LLM_BASE_URL: url });
    assert.equal(config.webhook?.outboundUrl, url); assert.equal(config.webhook?.historyUrl, url); assert.equal(config.llm.baseURL, url);
    assert.equal(createWebhookAdapter(config.webhook!).channel, 'webhook');
  }
});

test('service configuration rejects plain remote HTTP, alternate loopback spelling, userinfo and fragments', () => {
  for (const url of ['http://example.com', 'http://192.168.1.5:81', 'http://127.0.0.2', 'http://127.1', 'http://localhost.example',
    'http://0x7f000001', 'https://user:pass@example.com', 'http://user@localhost:42', 'https://example.com/#frag', 'ftp://localhost']) {
    for (const key of ['LLM_BASE_URL', 'WEBHOOK_OUTBOUND_URL', 'WEBHOOK_HISTORY_URL']) {
      assert.throws(() => loadConfig({ ...localEnv, WEBHOOK_OUTBOUND_URL: 'https://example.com', [key]: url }), /HTTPS/);
    }
    assert.throws(() => createWebhookAdapter({ outboundUrl: url }), /HTTPS/);
    assert.throws(() => createWebhookAdapter({ outboundUrl: 'https://example.com', historyUrl: url }), /HTTPS/);
  }
});
