import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ILLMClient, LLMChatResponse } from '@nia-teams/ai';
import { startLocalWebChat } from '../examples/local-web-chat/server.js';
import type { StandardHistoryItem, StandardHistoryResponse } from '../src/adapters/types.js';

type TimelineItem = StandardHistoryItem & { media?: { url: string; name: string; size: number };
  card?: { title: string; body: string; fields: { label: string; value: string }[]; linkUrl: string; linkLabel: string } };

async function stream(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  let buffered = '';
  return {
    async next() {
      while (!buffered.includes('\n\n')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false, 'Unexpected end of event stream');
        buffered += decoder.decode(chunk.value, { stream: true });
      }
      const end = buffered.indexOf('\n\n');
      const [name, data] = buffered.slice(0, end).split('\n');
      buffered = buffered.slice(end + 2);
      return { event: name!.slice(7), data: JSON.parse(data!.slice(6)) as TimelineItem | TimelineItem[] };
    },
    close: () => reader.cancel(),
  };
}

const tool = (id: string, name: string, args: object): LLMChatResponse => ({ content: null, stopReason: 'tool_use',
  toolCalls: [{ id, name, arguments: JSON.stringify(args) }] });

test('local web chat validates LLM_PROTOCOL when constructing its own client', async () => {
  await assert.rejects(startLocalWebChat({ env: { LLM_PROTOCOL: 'invalid', LLM_API_KEY: 'test', LLM_MODEL: 'test' } }),
    { message: 'Invalid LLM_PROTOCOL' });
});

test('local web chat uses real ingress, both history paths, workspace tools and webhook/SSE delivery', { timeout: 25_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-web-'));
  const calls = new Map<string, number>();
  const silent = 'silent context before mention (@bot_helper)';
  const mention = '@bot帮我写个文件';
  const client: ILLMClient = { getModelName: () => 'scripted', getProviderName: () => 'test', async chat(request) {
    const { messages, systemPrompt, tools } = request;
    assert.match(systemPrompt ?? '', /\$WORKSPACE_DIR/);
    const group = systemPrompt!.includes('Current group: group-demo.');
    const type = group ? 'group' : 'private';
    const step = (calls.get(type) ?? 0) + 1; calls.set(type, step);
    assert.ok(tools?.some(item => item.name === 'send_message'));
    assert.ok(tools?.some(item => item.name === 'chat_history'));
    const history = JSON.stringify(messages);
    if (step === 1) {
      const prefetched = messages.find(entry => entry.type === 'tool' && entry.toolCallId?.startsWith('prefetch_'));
      assert.ok(prefetched && typeof prefetched.content === 'string');
      assert.equal(JSON.parse(prefetched.content).chatType, type);
      assert.match(history, group ? /silent context before mention/ : /private question/);
      assert.doesNotMatch(history, group ? /private question/ : /silent context before mention/);
      return tool(`${type}-history`, 'chat_history', { limit: 5 });
    }
    if (step === 2) {
      const response = messages.find(entry => entry.type === 'tool' && entry.toolCallId === `${type}-history`);
      assert.ok(response && typeof response.content === 'string');
      const queried = JSON.parse(response.content) as { chatType: string; items: StandardHistoryItem[] };
      assert.equal(queried.chatType, type);
      assert.deepEqual(queried.items.map(item => item.content), group ? [silent, mention] : ['private question']);
      return tool(`${type}-file`, 'write', { path: '/workspace/note.txt', content: type });
    }
    if (step === 3) {
      assert.ok(messages.some(entry => entry.type === 'tool' && entry.toolCallId === `${type}-file` && entry.content === 'ok'));
      return tool(`${type}-send`, 'send_message', { messages: [{ contentType: 'text', content: `${type} reply` }] });
    }
    assert.equal(step, 4);
    assert.match(history, /\\"status\\":\\"sent\\"/);
    return { content: 'Not forwarded to the browser.', stopReason: 'end_turn' };
  } };
  try {
    const app = await startLocalWebChat({ client, env: { WEB_PORT: '0', AGENT_PORT: '0', LLM_PROTOCOL: 'ignored-with-injected-client' }, workspacesRootDir: root });
    try {
      const index = await fetch(app.webUrl);
      assert.match(await index.text(), /Web Chat/);
      assert.equal((await fetch(`${app.webUrl}/api/bot/chat-history`)).status, 401);
      assert.equal((await fetch(`${app.webUrl}/api/bot/send-message`, { method: 'POST' })).status, 401);
      assert.equal((await fetch(app.webUrl, { headers: { Origin: 'https://other.example' } })).status, 403);
      const post = async (room: string, content: string) => {
        const response = await fetch(`${app.webUrl}/api/rooms/${room}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sender: 'Alice', content }) });
        const body = await response.json();
        assert.equal(response.status, 202, JSON.stringify(body));
        assert.ok(body.sessionId);
      };
      const dm = await stream(`${app.webUrl}/api/rooms/dm-default/stream`);
      const group = await stream(`${app.webUrl}/api/rooms/group-demo/stream`);
      try {
        assert.deepEqual(await dm.next(), { event: 'timeline', data: [] });
        assert.deepEqual(await group.next(), { event: 'timeline', data: [] });
        await post('group-demo', silent);
        assert.equal((await group.next()).event, 'message');
        assert.equal(calls.has('group'), false);
        await post('dm-default', 'private question');
        assert.equal(((await dm.next()).data as StandardHistoryItem).content, 'private question');
        assert.deepEqual(Object.assign({}, (await dm.next()).data, { eventId: null, sendTime: null }),
          { origin: 'assistant', contentType: 'text', userId: 'local-demo', userName: 'Bot', content: 'private reply', eventId: null, sendTime: null });
        assert.equal(calls.has('group'), false);
        await post('group-demo', mention);
        assert.equal(((await group.next()).data as StandardHistoryItem).content, mention);
        assert.equal(((await group.next()).data as StandardHistoryItem).content, 'group reply');
        assert.equal(await readFile(join(root, 'dm-default', 'note.txt'), 'utf8'), 'private');
        assert.equal(await readFile(join(root, 'group-demo', 'note.txt'), 'utf8'), 'group');
        const reconnected = await stream(`${app.webUrl}/api/rooms/group-demo/stream`);
        try { assert.deepEqual(((await reconnected.next()).data as StandardHistoryItem[]).map(item => item.content),
          [silent, mention, 'group reply']); }
        finally { await reconnected.close(); }
        assert.ok((calls.get('private') ?? 0) >= 3 && (calls.get('group') ?? 0) >= 3);
      } finally { await Promise.all([dm.close(), group.close()]); }
    } finally { await app.stop(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('local web chat stages browser images and delivers workspace media and safe cards over SSE', { timeout: 25_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-web-media-'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
  const csv = 'name,value\nexample,1\n';
  const html = '<script>throw new Error("not executable")</script>';
  const card = { title: '<Results>', body: 'Output files\nare ready.', fields: [{ label: 'Rows', value: '1' }],
    linkUrl: 'https://example.com/report', linkLabel: 'Learn more' };
  let step = 0, resolveHistory!: (value: StandardHistoryResponse) => void;
  const history = new Promise<StandardHistoryResponse>(resolve => { resolveHistory = resolve; });
  const client: ILLMClient = { getModelName: () => 'scripted-vision', getProviderName: () => 'test', async chat({ messages }) {
    const image = messages.flatMap(message => message.type === 'event' ? message.attachments ?? [] : []).find(item => item.type === 'image');
    assert.deepEqual(image, { type: 'image', mediaType: 'image/png', data: png.toString('base64') });
    const projected = JSON.stringify(messages);
    assert.match(projected, /@bot \[Attached pixel\.png\]/);
    const staged = projected.match(/\/workspace\/inbox\/[a-zA-Z0-9_.-]+pixel\.png/)?.[0];
    assert.ok(staged, 'The model receives the staged path as well as the image');
    switch (++step) {
      case 1:
        assert.deepEqual(await readFile(join(root, 'group-demo', staged.slice('/workspace/'.length))), png);
        return tool('create-png', 'shell', { command: `cp "${staged.replace('/workspace', '$WORKSPACE_DIR')}" "$WORKSPACE_DIR/pixel-copy.png"` });
      case 2: return tool('create-csv', 'write', { path: '/workspace/report.csv', content: csv });
      case 3: return tool('reject-link', 'send_message', { messages: [{ contentType: 'card', ...card, linkUrl: 'javascript:alert(1)' }] });
      case 4: return tool('reject-data', 'send_message', { messages: [{ contentType: 'image', mediaUrl: 'data:image/svg+xml,<svg/>' }] });
      case 5: return tool('deliver', 'send_message', { messages: [
        { contentType: 'image', filePath: '/workspace/pixel-copy.png' },
        { contentType: 'file', fileName: 'report.csv', filePath: '/workspace/report.csv' },
        { contentType: 'card', ...card },
      ] });
      case 6: return tool('query-history', 'chat_history', { limit: 10 });
      default: {
        assert.equal(step, 7);
        const result = (id: string) => messages.find(entry => entry.type === 'tool' && entry.toolCallId === id)?.content;
        assert.match(String(result('reject-link')), /"status":"failed"/);
        assert.match(String(result('reject-data')), /"status":"failed"/);
        assert.equal(JSON.parse(String(result('deliver'))).status, 'sent');
        resolveHistory(JSON.parse(String(result('query-history'))));
        return { content: 'Done.', stopReason: 'end_turn' };
      }
    }
  } };
  try {
    const app = await startLocalWebChat({ client, webPort: 0, frameworkPort: 0, workspacesRootDir: root });
    try {
      const index = await fetch(app.webUrl);
      assert.match(index.headers.get('content-security-policy') ?? '', /img-src 'self'; media-src 'self'/);
      assert.match(await index.text(), /type="file" name="attachment"/);
      const post = (input: object) => fetch(`${app.webUrl}/api/rooms/group-demo/messages`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: app.webUrl }, body: JSON.stringify({ sender: 'Alice', ...input }) });
      const group = await stream(`${app.webUrl}/api/rooms/group-demo/stream`);
      try {
        assert.deepEqual(await group.next(), { event: 'timeline', data: [] });
        assert.equal((await post({})).status, 400);
        assert.equal((await post({ attachment: { name: 'invalid.bin', data: '--' } })).status, 400);
        // A file-only, unaddressed group message stays silent and unsafe content is download-only.
        assert.equal((await post({ attachment: { name: 'unsafe.html', mime: 'text/html', data: Buffer.from(html).toString('base64') } })).status, 202);
        const unsafe = (await group.next()).data as TimelineItem;
        assert.equal(unsafe.contentType, 'file');
        assert.equal(step, 0);
        const download = await fetch(unsafe.media!.url);
        assert.equal(download.headers.get('content-type'), 'application/octet-stream');
        assert.match(download.headers.get('content-disposition') ?? '', /^attachment/);
        assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(await download.text(), html);

        // The mention button inserts only @bot when the caption is otherwise empty.
        assert.equal((await post({ content: '@bot ', attachment: { name: 'pixel.png', mime: 'image/png', data: png.toString('base64') } })).status, 202);
        const input = (await group.next()).data as TimelineItem;
        assert.equal(input.content, '@bot [Attached pixel.png]');
        assert.equal(input.contentType, 'image');
        const inputMedia = await fetch(input.media!.url, { headers: { Range: 'bytes=0-1' } });
        assert.equal(inputMedia.status, 206);
        assert.equal(inputMedia.headers.get('content-range'), `bytes 0-1/${png.length}`);
        assert.deepEqual(Buffer.from(await inputMedia.arrayBuffer()), png.subarray(0, 2));
        assert.equal((await fetch(input.media!.url, { headers: { Range: 'bytes=99999-' } })).status, 416);
        for (const [type, name, mime, bytes] of [['image', 'pixel-copy.png', 'image/png', png],
          ['file', 'report.csv', 'application/octet-stream', Buffer.from(csv)]] as const) {
          const reply = await group.next();
          assert.equal(reply.event, 'message');
          const item = reply.data as TimelineItem;
          assert.equal(item.origin, 'assistant'); assert.equal(item.contentType, type);
          assert.equal(item.media?.name, name); assert.equal(item.media?.size, bytes.length);
          const media = await fetch(item.media!.url);
          assert.equal(media.status, 200); assert.equal(media.headers.get('content-type'), mime);
          assert.match(media.headers.get('content-disposition') ?? '', type === 'image' ? /^inline/ : /^attachment/);
          assert.deepEqual(Buffer.from(await media.arrayBuffer()), bytes);
        }
        const rich = (await group.next()).data as TimelineItem;
        assert.equal(rich.contentType, 'card'); assert.deepEqual(rich.card, card);
        const result = await Promise.race([history, new Promise<never>((_, reject) =>
          AbortSignal.timeout(5000).addEventListener('abort', () => reject(new Error('No history result'))))]);
        assert.equal(result.chatType, 'group');
        assert.deepEqual(result.items.map(item => item.contentType), ['file', 'image', 'image', 'file', 'card']);
        for (const item of result.items) assert.deepEqual(Object.keys(item).sort(),
          ['content', 'contentType', 'eventId', 'origin', 'sendTime', 'userId', 'userName']);
      } finally { await group.close(); }
    } finally { await app.stop(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('local web chat rejects invalid uploads without evicting cached media', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agentic-web-cache-'));
  const client: ILLMClient = { getModelName: () => 'scripted', getProviderName: () => 'test',
    async chat() { assert.fail('Unaddressed attachments should not wake the agent'); } };
  try {
    const app = await startLocalWebChat({ client, webPort: 0, frameworkPort: 0, workspacesRootDir: root });
    try {
      const attachment = { name: 'note.txt', mime: 'text/plain', data: Buffer.from('hello').toString('base64') };
      const post = (input: object) => fetch(`${app.webUrl}/api/rooms/group-demo/messages`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sender: 'Alice', attachment, ...input }) });
      assert.equal((await post({})).status, 202);
      const group = await stream(`${app.webUrl}/api/rooms/group-demo/stream`);
      let firstUrl: string;
      try {
        const snapshot = (await group.next()).data as TimelineItem[];
        firstUrl = snapshot[0]!.media!.url;
      } finally { await group.close(); }
      for (let i = 1; i < 64; i++) assert.equal((await post({})).status, 202);
      for (const invalid of [{ sender: ' ' }, { content: null }, { attachment: undefined },
        { attachment: { ...attachment, mime: 123 } }, { attachment: { ...attachment, mime: 'bad mime' } },
        { attachment: { ...attachment, data: '--' } }]) {
        const response = await post(invalid);
        assert.equal(response.status, 400, JSON.stringify(invalid));
      }
      const retained = await fetch(firstUrl);
      assert.equal(retained.status, 200);
      assert.equal(await retained.text(), 'hello');
      assert.equal((await post({})).status, 202);
      assert.equal((await fetch(firstUrl)).status, 404, 'A valid upload still triggers FIFO eviction');
    } finally { await app.stop(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('local demo rejects invalid port environment values before listening', async () => {
  await assert.rejects(startLocalWebChat({ env: { WEB_PORT: '42.5' } }), /WEB_PORT/);
  await assert.rejects(startLocalWebChat({ env: { AGENT_PORT: '65536' } }), /AGENT_PORT/);
});
