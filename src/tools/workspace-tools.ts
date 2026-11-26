import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { IngressAttachment } from '../ingress.js';
import type { Tool, ToolContext } from '@nia-teams/agent-core';
import { decodeSessionId, validateUserId } from '../identity.js';
import type { Sandbox } from '../providers/types.js';
import { quoteShell } from '../providers/shell-quote.js';
import { validateWorkspacePath } from '../providers/workspace-path.js';
import { decodeWorkspaceText, localInboxEntry, localWorkspaceText, publishLocalInboxFile, withLocalRead } from './local-workspace-files.js';
export { quoteShell, validateWorkspacePath };
export const MAX_VISION_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_VISION_IMAGES_PER_TURN = 4;
export const MAX_VISION_TOTAL_BYTES = 10 * 1024 * 1024;
export function rasterImageMime(data: Uint8Array): string | undefined {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}
const IMAGE_READER = `def image_mime(b):
 if b.startswith(bytes([137,80,78,71,13,10,26,10])): return 'image/png'
 if b.startswith(bytes([255,216,255])): return 'image/jpeg'
 if b[:6] in (b'GIF87a',b'GIF89a'): return 'image/gif'
 if len(b)>=12 and b[:4]==b'RIFF' and b[8:12]==b'WEBP': return 'image/webp'
 return None`;
// Trust only the provider-owned /agent and /workspace mount anchors (ACS CSI uses symlinks).
// Pin the opened anchor; reject symlinks in every user-controlled inner segment, even under races.
// This runs inside the same namespace as shell, not on the service host.
export const FILE_RUNNER = `import os,sys,json,stat,secrets,base64
${IMAGE_READER}
p=json.loads(sys.argv[1]); parts=p['path'].split('/')[1:]
fd=os.open('/'+parts[0],os.O_RDONLY|os.O_DIRECTORY)
try:
 for part in parts[1:-1]:
  n=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd); os.close(fd); fd=n
 op=p['op']; name=parts[-1]
 if op=='init':
  tmp='.init-'+secrets.token_hex(16)
  t=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=fd)
  try:
   with os.fdopen(t,'w',encoding='utf8') as stream:
    stream.write(p['content']); stream.flush(); os.fsync(stream.fileno())
   try: os.link(tmp,name,src_dir_fd=fd,dst_dir_fd=fd,follow_symlinks=False)
   except FileExistsError: pass
  finally: os.unlink(tmp,dir_fd=fd)
  op='read'
 flags=os.O_NOFOLLOW|os.O_NONBLOCK|(os.O_RDONLY if op=='read' else os.O_RDWR|(os.O_CREAT if op=='write' else 0))
 f=os.open(name,flags,0o600,dir_fd=fd)
 try:
  if not stat.S_ISREG(os.fstat(f).st_mode): raise ValueError('Only regular files allowed')
  if op=='read' and p.get('binaryLimit'):
   limit=p['binaryLimit']
   st=os.fstat(f)
   if st.st_nlink!=1: raise ValueError('Binary file must have exactly one link')
   if not 1<=st.st_size<=limit: raise ValueError('Invalid binary file size')
   with os.fdopen(f,'rb',closefd=False) as binary: data=binary.read(limit+1)
   if not 1<=len(data)<=limit: raise ValueError('Invalid binary file size')
   print(base64.b64encode(data).decode(),end=''); sys.exit(0)
  if op=='read' and p.get('vision'):
   head=os.read(f,12); mime=image_mime(head); os.lseek(f,0,0)
   if mime:
    if os.fstat(f).st_size>5242880: raise ValueError('Image exceeds 5 MiB visual inspection limit')
    with os.fdopen(f,'rb',closefd=False) as binary: data=binary.read(5242881)
    if len(data)>5242880: raise ValueError('Image exceeds 5 MiB visual inspection limit')
    print(json.dumps({'mediaType':mime,'data':base64.b64encode(data).decode(),'size':len(data)}),end=''); sys.exit(0)
   if p.get('imageOnly'): print('null',end=''); sys.exit(0)
   with os.fdopen(f,'rb',closefd=False) as binary: data=binary.read(1048577)
   if len(data)>1048576: raise ValueError('Output exceeds 1 MiB')
   try: text=data.decode('utf8')
   except UnicodeDecodeError: raise ValueError('Unsupported binary file; expected UTF-8 text or raster image') from None
   print(json.dumps({'text':text}),end=''); sys.exit(0)
  with os.fdopen(f,'r' if op=='read' else 'r+',encoding='utf8',closefd=False) as stream:
   if op=='read': print(stream.read(1048577),end='')
   else:
    if op=='edit':
     old=stream.read(1048577)
     if len(old.encode('utf8'))>1048576: raise ValueError('Text exceeds 1 MiB')
     if not p['old'] or old.count(p['old'])!=1: raise ValueError('edit requires exactly one match')
     value=old.replace(p['old'],p['content'],1)
    else: value=p['content']
    if len(value.encode('utf8'))>1048576: raise ValueError('Text exceeds 1 MiB')
    stream.seek(0); stream.write(value); stream.truncate(); stream.flush(); print('ok',end='')
 finally: os.close(f)
finally: os.close(fd)`;
export async function runSandboxCommand(sandbox: Sandbox, command: string, signal?: AbortSignal, cwd = '/workspace'): Promise<string> {
  validateWorkspacePath(cwd);
  signal?.throwIfAborted();
  const result = await sandbox.commands.run(command, {
    cwd, timeoutMs: 60_000, signal,
  });
  if (result.exitCode !== 0) throw new Error(result.stderr || `Sandbox command exited ${result.exitCode}`);
  if (Buffer.byteLength(result.stdout) > 1024 * 1024) throw new Error('Output exceeds 1 MiB');
  return result.stdout;
}
export async function workspaceFileOperation(sandbox: Sandbox, input: {
  op: 'read' | 'write' | 'edit' | 'init'; path: string; content?: string; old?: string;
}, signal?: AbortSignal): Promise<string> {
  if (input.content !== undefined && Buffer.byteLength(input.content) > 1024 * 1024) throw new Error('Text exceeds 1 MiB');
  const normalized = validateWorkspacePath(input.path, input.op !== 'read');
  if (normalized === '/workspace' || normalized === '/agent') throw new Error('Expected a file path');
  if (sandbox.mounts) return localWorkspaceText(sandbox.mounts, { ...input, path: normalized }, signal);
  return runSandboxCommand(sandbox, `python3 -c ${quoteShell(FILE_RUNNER)} ${quoteShell(JSON.stringify({ ...input, path: normalized }))}`, signal);
}
export interface WorkspaceImage { mediaType: string; data: string; size: number }
export async function inspectWorkspaceFile(sandbox: Sandbox, target: string, imageOnly = false, signal?: AbortSignal): Promise<WorkspaceImage | { text: string } | null> {
  const normalized = validateWorkspacePath(target);
  if (normalized === '/workspace' || normalized === '/agent') throw new Error('Expected a file path');
  signal?.throwIfAborted();
  if (sandbox.mounts) return withLocalRead(sandbox.mounts, normalized, async (read, handle, size) => {
    const head = Buffer.alloc(12);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const mediaType = rasterImageMime(head.subarray(0, bytesRead));
    if (mediaType) {
      if (size > MAX_VISION_IMAGE_BYTES) throw new Error('Image exceeds 5 MiB visual inspection limit');
      const bytes = await read(MAX_VISION_IMAGE_BYTES);
      if (rasterImageMime(bytes) !== mediaType) throw new Error('Image changed during inspection');
      return { mediaType, data: bytes.toString('base64'), size: bytes.length };
    }
    if (imageOnly) return null;
    const text = await read(1024 * 1024);
    try { return { text: decodeWorkspaceText(text) }; }
    catch { throw new Error('Unsupported binary file; expected UTF-8 text or raster image'); }
  }, signal);
  const result = await sandbox.commands.run(`python3 -c ${quoteShell(FILE_RUNNER)} ${quoteShell(JSON.stringify({ op: 'read', path: normalized, vision: true, imageOnly }))}`, { cwd: '/workspace', timeoutMs: 60_000, signal, maxOutputBytes: Math.ceil(MAX_VISION_IMAGE_BYTES / 3) * 4 + 1024 });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim().split('\n').at(-1) || 'File inspection failed');
  if (Buffer.byteLength(result.stdout) > Math.ceil(MAX_VISION_IMAGE_BYTES / 3) * 4 + 1024) throw new Error('Image inspection output exceeds limit');
  const value = JSON.parse(result.stdout) as WorkspaceImage | { text: string } | null;
  if (value && 'data' in value) {
    const bytes = Buffer.from(value.data, 'base64');
    if (!bytes.length || bytes.length > MAX_VISION_IMAGE_BYTES || bytes.length !== value.size || rasterImageMime(bytes) !== value.mediaType) throw new Error('Invalid image inspection response');
  } else if (value && (!('text' in value) || typeof value.text !== 'string' || Buffer.byteLength(value.text) > 1024 * 1024)) throw new Error('Invalid text inspection response');
  return value;
}
export function createWorkspaceTools(userId: string, sandbox: Sandbox, onImageRead?: (turnId: string, path: string) => void): Tool[] {
  validateUserId(userId);
  const bind = (ctx: ToolContext) => {
    if (decodeSessionId(ctx.sessionId).userId !== userId) throw new Error('Tool user/session mismatch');
    ctx.signal.throwIfAborted();
  };
  const string = (input: Record<string, unknown>, key: string): string => {
    if (typeof input[key] !== 'string') throw new Error(`Expected ${key}`);
    return input[key];
  };
  const fileTool = (op: 'read' | 'write' | 'edit'): Tool => ({
    name: op, concurrency: 'serial', description: op === 'read' ? 'Read UTF-8 text (up to 1 MiB) or visually inspect a raster image (up to 5 MiB) in /workspace or /agent; no symlinks.' : `${op} a regular file in the permitted mounts; no symlinks.`,
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, old: { type: 'string' } },
      required: op === 'read' ? ['path'] : op === 'edit' ? ['path', 'content', 'old'] : ['path', 'content'], additionalProperties: false },
    async execute(input, ctx) {
      bind(ctx);
      if (op === 'read') {
        const target = validateWorkspacePath(string(input, 'path'));
        const result = await inspectWorkspaceFile(sandbox, target, false, ctx.signal);
        if (result && 'data' in result) {
          ctx.signal.throwIfAborted();
          onImageRead?.(ctx.turnId, target);
          return `Read image ${target} (${result.mediaType}, ${result.size} bytes).`;
        }
        return result && 'text' in result ? result.text : '';
      }
      return workspaceFileOperation(sandbox, { op, path: string(input, 'path'),
        content: string(input, 'content'),
        ...(op === 'edit' ? { old: string(input, 'old') } : {}) }, ctx.signal);
    },
  });
  return [{
    name: 'shell', concurrency: 'serial', description: sandbox.mounts
      ? 'Run a trusted local host shell with a scrubbed environment. The default cwd is the workspace; use relative paths or "$WORKSPACE_DIR" and "$AGENT_DIR" inside the command. The cwd field accepts virtual /workspace and /agent paths.'
      : 'Run shell in the user sandbox: /agent read-only, /workspace read-write; scrubbed environment.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' } }, required: ['command'], additionalProperties: false },
    async execute(input, ctx) {
      bind(ctx);
      return runSandboxCommand(sandbox, string(input, 'command'), ctx.signal,
        input.cwd === undefined ? '/workspace' : validateWorkspacePath(input.cwd));
    },
  }, fileTool('read'), fileTool('write'), fileTool('edit')];
}

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
// Every command reopens the provider-owned mount and pins inbox with NOFOLLOW.
// Private random temporary names keep partial uploads invisible to the model.
export const INBOX_RUNNER = `import os,sys,json,stat,base64
p=json.loads(sys.argv[1])
root=os.open('/workspace',os.O_RDONLY|os.O_DIRECTORY)
try:
 try: os.mkdir('inbox',0o700,dir_fd=root)
 except FileExistsError: pass
 fd=os.open('inbox',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=root)
 try:
  tmp=p.get('tmp')
  if p['op']=='transcript':
   try: f=os.open(p['name'],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)
   except FileNotFoundError: pass
   else:
    try:
     st=os.fstat(f)
     if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_size>65536: raise ValueError('Invalid transcript')
     with os.fdopen(f,'rb',closefd=False) as stream: data=stream.read(65537)
     if len(data)>65536: raise ValueError('Transcript exceeds 64 KiB')
     sys.stdout.buffer.write(data)
    finally: os.close(f)
  elif p['op']=='exists':
   try: f=os.open(p['name'],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)
   except FileNotFoundError: print('false',end='')
   else:
    try:
     st=os.fstat(f)
     if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1: raise ValueError('Invalid staged attachment')
     print('true',end='')
    finally: os.close(f)
  elif p['op']=='cleanup':
   try: os.unlink(tmp,dir_fd=fd)
   except FileNotFoundError: pass
  elif p['op']=='publish':
   f=os.open(tmp,os.O_RDWR|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)
   try:
    st=os.fstat(f)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_size!=p['size']: raise ValueError('Invalid staged attachment')
    os.fsync(f)
    os.replace(tmp,p['name'],src_dir_fd=fd,dst_dir_fd=fd)
   finally: os.close(f)
  else:
   flags=os.O_WRONLY|os.O_NOFOLLOW|os.O_NONBLOCK
   flags|=(os.O_CREAT|os.O_EXCL) if p['offset']==0 else os.O_APPEND
   f=os.open(tmp,flags,0o600,dir_fd=fd)
   try:
    st=os.fstat(f)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_size!=p['offset']: raise ValueError('Invalid attachment chunk')
    data=base64.b64decode(p['data'],validate=True)
    with os.fdopen(f,'ab',closefd=False) as stream: stream.write(data)
   finally: os.close(f)
 finally: os.close(fd)
finally: os.close(root)`;
export async function stageWorkspaceAttachment(sandbox: Sandbox, input: {
  eventId: string; index: number; attachment: IngressAttachment; data: Uint8Array;
}, signal?: AbortSignal): Promise<string> {
  if (!(input.data instanceof Uint8Array) || input.data.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('Attachment exceeds 20 MiB or invalid bytes');
  const target = workspaceAttachmentPath(input);
  await publishInboxFile(sandbox, path.posix.basename(target), input.data, signal);
  return target;
}

async function publishInboxFile(sandbox: Sandbox, name: string, data: Uint8Array, signal?: AbortSignal) {
  if (sandbox.mounts) return publishLocalInboxFile(sandbox.mounts, name, data, signal);
  const tmp = `.inbox-${randomBytes(24).toString('hex')}`;
  const run = (operation: Record<string, unknown>, abort = signal) => runSandboxCommand(sandbox,
    `python3 -c ${quoteShell(INBOX_RUNNER)} ${quoteShell(JSON.stringify({ ...operation, tmp }))}`, abort);
  try {
    // 48 KiB binary => 64 KiB base64; well below Linux's per-argument limit.
    for (let offset = 0; offset < Math.max(1, data.byteLength); offset += 48 * 1024) {
      await run({ op: 'chunk', offset, data: Buffer.from(data.subarray(offset, offset + 48 * 1024)).toString('base64') });
    }
    await run({ op: 'publish', name, size: data.byteLength });
  } catch (error) {
    // Cleanup is best effort; never mask the original download/write/abort error.
    await runSandboxCommand(sandbox, `python3 -c ${quoteShell(INBOX_RUNNER)} ${quoteShell(JSON.stringify({ op: 'cleanup', tmp }))}`).catch(() => {});
    throw error;
  }
}

/** Reconstructible projection: history needs no second persistent path registry. */
export function workspaceAttachmentPath(input: { eventId: string; index: number; attachment: IngressAttachment }): string {
  if (!Number.isSafeInteger(input.index) || input.index < 0) throw new Error('Invalid attachment index');
  const safe = (value: string) => value.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^\.+/, '').slice(-100) || 'attachment';
  const extension = ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'application/pdf': '.pdf', 'audio/mpeg': '.mp3',
    'image/gif': '.gif', 'image/webp': '.webp', 'audio/amr': '.amr', 'audio/wav': '.wav', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'video/mp4': '.mp4' } as Record<string, string>)[input.attachment.mimeType ?? ''] ?? '';
  const baseName = safe(input.attachment.name ?? input.attachment.kind);
  const digest = createHash('sha256').update(input.eventId).digest('hex').slice(0, 24);
  const name = `${safe(input.eventId).slice(0, 40)}-${digest}-${input.index}-${baseName + (path.posix.extname(baseName) ? '' : extension)}`;
  return `/workspace/inbox/${name}`;
}

/** Probe only published regular inbox files; unsafe entries fail closed. */
export async function workspaceAttachmentExists(sandbox: Sandbox, targetPath: string, signal?: AbortSignal): Promise<boolean> {
  const target = validateWorkspacePath(targetPath, true);
  if (path.posix.dirname(target) !== '/workspace/inbox') throw new Error('Expected an inbox attachment path');
  if (sandbox.mounts) return Boolean(await localInboxEntry(sandbox.mounts, path.posix.basename(target), undefined, signal));
  const result = await runSandboxCommand(sandbox, `python3 -c ${quoteShell(INBOX_RUNNER)} ${quoteShell(JSON.stringify({
    op: 'exists', name: path.posix.basename(target),
  }))}`, signal);
  if (result !== 'true' && result !== 'false') throw new Error('Invalid attachment existence response');
  return result === 'true';
}


const MAX_TRANSCRIPT_BYTES = 64 * 1024;
function transcriptName(targetPath: string): string {
  const target = validateWorkspacePath(targetPath, true);
  if (path.posix.dirname(target) !== '/workspace/inbox') throw new Error('Expected an inbox attachment path');
  return `.transcript-${path.posix.basename(target)}.txt`;
}
export async function stageWorkspaceTranscript(sandbox: Sandbox, targetPath: string, transcript: string, signal?: AbortSignal): Promise<void> {
  const data = Buffer.from(transcript, 'utf8');
  if (!data.length || data.length > MAX_TRANSCRIPT_BYTES) throw new Error('Invalid transcript size (1..64 KiB)');
  await publishInboxFile(sandbox, transcriptName(targetPath), data, signal);
}
export async function readWorkspaceTranscript(sandbox: Sandbox, targetPath: string, signal?: AbortSignal): Promise<string | undefined> {
  const name = transcriptName(targetPath);
  if (sandbox.mounts) {
    const data = await localInboxEntry(sandbox.mounts, name, MAX_TRANSCRIPT_BYTES, signal);
    return Buffer.isBuffer(data) ? data.toString('utf8') || undefined : undefined;
  }
  const result = await runSandboxCommand(sandbox, `python3 -c ${quoteShell(INBOX_RUNNER)} ${quoteShell(JSON.stringify({
    op: 'transcript', name,
  }))}`, signal);
  if (Buffer.byteLength(result) > MAX_TRANSCRIPT_BYTES) throw new Error('Transcript exceeds 64 KiB');
  return result || undefined;
}
export async function readWorkspaceBinary(sandbox: Sandbox, targetPath: string, signal?: AbortSignal): Promise<Buffer> {
  const target = validateWorkspacePath(targetPath, false);
  if (target === '/workspace' || target === '/agent') throw new Error('Expected a file path');
  signal?.throwIfAborted();
  if (sandbox.mounts) return withLocalRead(sandbox.mounts, target, async (read, _handle, size) => {
    if (size < 1 || size > MAX_ATTACHMENT_BYTES) throw new Error('Invalid local file size');
    const bytes = await read(MAX_ATTACHMENT_BYTES);
    if (!bytes.length) throw new Error('Invalid local file size');
    return bytes;
  }, signal);
  const maxOutputBytes = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;
  const result = await sandbox.commands.run(`python3 -c ${quoteShell(FILE_RUNNER)} ${quoteShell(JSON.stringify({
    op: 'read', path: target, binaryLimit: MAX_ATTACHMENT_BYTES,
  }))}`, { cwd: '/workspace', timeoutMs: 60_000, maxOutputBytes, signal });
  if (result.exitCode !== 0 || result.stdout.length > maxOutputBytes) throw new Error('Cannot read local regular file (limit 20 MiB, no symlinks or hardlinks)');
  const bytes = Buffer.from(result.stdout, 'base64');
  if (!bytes.length || bytes.length > MAX_ATTACHMENT_BYTES || bytes.toString('base64') !== result.stdout) throw new Error('Invalid local file bytes');
  return bytes;
}
