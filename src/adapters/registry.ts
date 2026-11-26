import type { EndpointAdapter } from './types.js';
export function validateChannel(value: unknown): string {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid channel');
  return value;
}
export function createEndpointRegistry(adapters: readonly EndpointAdapter[]) {
  const entries = new Map<string, EndpointAdapter>();
  const routes = new Map<string, EndpointAdapter>();
  for (const adapter of adapters) {
    const channel = validateChannel(adapter.channel);
    if (entries.has(channel)) throw new Error('Duplicate endpoint channel');
    entries.set(channel, adapter);
    const path = adapter.webhookRoute?.path;
    if (path !== undefined) {
      if (!/^\/(?!\/)[^?#\s]+$/.test(path) || ['/healthz', '/events', '/control/events'].includes(path) || path.startsWith('/sessions/') || routes.has(path)) throw new Error('Invalid or duplicate endpoint webhook path');
      routes.set(path, adapter);
    }
  }
  return {
    get(channel: string | undefined): EndpointAdapter | undefined { return channel === undefined ? undefined : entries.get(channel); },
    require(channel: string): EndpointAdapter {
      const adapter = entries.get(channel);
      if (!adapter) throw new Error('Endpoint not registered');
      return adapter;
    },
    forWebhook(path: string): EndpointAdapter | undefined { return routes.get(path); },
  };
}
export type EndpointRegistry = ReturnType<typeof createEndpointRegistry>;
