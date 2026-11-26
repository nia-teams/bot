import { Agent } from 'undici';
import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import { posix } from 'node:path';

/** Trusted service configuration only; untrusted attachments use the public download policy. */
export function validateServiceUrl(value: string, label: string): URL {
  const url = new URL(value);
  const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?]|$)/i.test(value);
  const hasUserInfo = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(value);
  if (hasUserInfo || url.username || url.password || value.includes('#') || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error(`${label} requires HTTPS or explicit loopback HTTP, without credentials or fragment`);
  }
  return url;
}

/** Service-owned credentials may use HTTP only within the deployment's private network. */
export function validateHttpServerUrl(value: string): URL {
  const url = new URL(value), host = url.hostname;
  const [a, b] = host.split('.').map(Number);
  const privateIp = isIP(host) === 4 && (a === 127 || a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168));
  const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
  const internal = host === 'localhost' || host === '[::1]' || privateIp ||
    (dnsName.test(host) && (!host.includes('.') || host.endsWith('.svc') || host.endsWith('.svc.cluster.local')));
  if (url.username || url.password || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && internal))) {
    throw new Error('Server URL requires HTTPS or private HTTP, without credentials or fragment');
  }
  return url;
}

/** Untrusted download destinations: HTTPS on public DNS names or globally routable IPv4 only. */
export function validatePublicDownloadUrl(value: string): URL {
  const url = new URL(value);
  const host = url.hostname.replace(/\.$/, '').toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || value.includes('#') || host.includes(':') ||
      !host.includes('.') || !/^[a-z0-9.-]+$/.test(host) ||
      /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|corp|lan|home|test|invalid|svc|cluster\.local)$/.test(host)) throw new Error('Invalid public download URL');
  if (isIP(host) === 4) {
    const [a, b, c] = host.split('.').map(Number) as [number, number, number];
    if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
        (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113)) throw new Error('Invalid public download URL');
  } else if (!host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) throw new Error('Invalid public download URL');
  return url;
}

/** Shared dispatcher: validate at socket lookup (no DNS-rebinding preflight gap),
 * and retire idle connections promptly rather than creating a pool per download. */
export const publicDownloadDispatcher = new Agent({ keepAliveTimeout: 1_000, keepAliveMaxTimeout: 1_000, connect: { lookup(hostname, options, callback) {
  lookup(hostname, { all: true, family: 4 }, (error, addresses) => {
    if (error) { callback(error, [], 4); return; }
    try {
      if (!addresses.length) throw new Error('No public download address');
      for (const { address } of addresses) validatePublicDownloadUrl(`https://${address}/`);
    } catch { callback(new Error('Download DNS address is not public'), [], 4); return; }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0]!.address, 4);
  });
} } });

export function httpsBase(value: string, service: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error(`${service} base requires HTTPS without credentials/query/fragment`);
  return url;
}

/** A service credential is only sent to a public HTTPS origin on the standard port. */
export function publicHttpsBase(value: string, service: string): URL {
  try {
    if (typeof value !== 'string' || /[?#]/.test(value)) throw new Error('Invalid base');
    const url = validatePublicDownloadUrl(httpsBase(value, service).href);
    if (url.port) throw new Error('Invalid port');
    return url;
  } catch { throw new Error(`${service} base requires public HTTPS on the standard port, without credentials/query/fragment`); }
}

export const deadline = (timeout: number, signal?: AbortSignal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);

export async function readBytes(response: Response, limit: number): Promise<Buffer> {
  const length = response.headers.get('content-length');
  if (!response.ok || (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))) {
    await response.body?.cancel(); throw new Error('HTTP response failure');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response');
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > limit) throw new Error('Response exceeds limit');
      chunks.push(value);
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  if (!size) throw new Error('Empty response');
  return Buffer.concat(chunks, size);
}

export async function readJson(response: Response, limit = 64 * 1024): Promise<Record<string, unknown>> {
  const parsed = JSON.parse((await readBytes(response, limit)).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected JSON object');
  return parsed as Record<string, unknown>;
}

const extensionMime: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.amr': 'audio/amr', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.pdf': 'application/pdf' };

export function urlMime(value: string): string | undefined {
  try { return extensionMime[posix.extname(new URL(value).pathname).toLowerCase()]; } catch { return undefined; }
}
