import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

function worker(failure?: 'open' | 'put') {
  const listeners = new Map<string, (event: { request: Request; waitUntil: (task: Promise<unknown>) => void; respondWith: (response: Promise<Response>) => void }) => void>();
  const store = {
    match: vi.fn(async () => undefined),
    put: vi.fn(async () => { if (failure === 'put') throw new Error('Quota exceeded'); }),
  };
  const open = vi.fn(async () => {
    if (failure === 'open') throw new Error('Cache unavailable');
    return store;
  });
  const origin = 'https://example.test';
  const fetch = vi.fn(async () => ({ ok: true, type: 'basic', clone: () => new Response('asset') }));
  runInNewContext(readFileSync('public/sw.js', 'utf8'), {
    self: { location: { origin }, addEventListener: listeners.set.bind(listeners) },
    caches: { open }, fetch, URL, console: { warn: vi.fn() },
  });
  const request = async (path: string, method = 'GET') => {
    let response: Promise<Response> | undefined;
    const tasks: Promise<unknown>[] = [];
    listeners.get('fetch')!({
      request: new Request(new URL(path, origin), { method }),
      waitUntil: task => tasks.push(task),
      respondWith: result => { response = result; },
    });
    await Promise.all(tasks);
    return response;
  };
  return { request, open, fetch };
}

describe('service worker storage boundaries', () => {
  it.each(['/auth/session', '/AUTH/SESSION/', '/api/links', '/?url=private', '/auth/callback?code=test', 'https://outside.test/assets/a.js'])(
    'leaves %s to the browser network stack', async path => {
      const { request, open, fetch } = worker();
      expect(await request(path)).toBeUndefined();
      expect(open).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each(['open', 'put'] as const)('returns online assets when cache %s fails', async failure => {
    const { request } = worker(failure);
    expect(await request('/assets/index-123.js')).toMatchObject({ ok: true });
  });
});
