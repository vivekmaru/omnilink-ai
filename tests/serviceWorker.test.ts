import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

function asset(path: string, type: string, body = 'asset', redirected = false): Response {
  const response = new Response(body, { headers: { 'Content-Type': type } });
  return Object.defineProperties(response, {
    type: { value: 'basic' },
    url: { value: new URL(path, 'https://example.test').href },
    redirected: { value: redirected },
    clone: { value: () => asset(path, type, body, redirected) },
  });
}

function worker(failure?: 'open' | 'put') {
  const listeners = new Map<string, (event: { request: Request; waitUntil: (task: Promise<unknown>) => void; respondWith: (response: Promise<Response>) => void }) => void>();
  const store = {
    match: vi.fn(async (): Promise<Response | undefined> => undefined),
    addAll: vi.fn(async () => {}),
    put: vi.fn(async (_key: string | Request, _response: Response) => { if (failure === 'put') throw new Error('Quota exceeded'); }),
  };
  const open = vi.fn(async () => {
    if (failure === 'open') throw new Error('Cache unavailable');
    return store;
  });
  const origin = 'https://example.test';
  const fetch = vi.fn(async () => asset('/assets/index-123.js', 'text/javascript'));
  runInNewContext(readFileSync('public/sw.js', 'utf8'), {
    self: { skipWaiting: vi.fn(), location: { origin }, addEventListener: listeners.set.bind(listeners) },
    caches: { open }, fetch, URL, console: { warn: vi.fn() },
  });
  const request = async (path: string, method = 'GET', navigate = false) => {
    let response: Promise<Response> | undefined;
    const tasks: Promise<unknown>[] = [];
    const input = new Request(new URL(path, origin), { method });
    if (navigate) Object.defineProperty(input, 'mode', { value: 'navigate' });
    listeners.get('fetch')!({
      request: input,
      waitUntil: task => tasks.push(task),
      respondWith: result => { response = result; },
    });
    await Promise.all(tasks);
    return response;
  };
  const install = async () => {
    const tasks: Promise<unknown>[] = [];
    listeners.get('install')!({
      request: new Request(origin),
      waitUntil: task => tasks.push(task),
      respondWith: vi.fn(),
    });
    await Promise.all(tasks);
  };
  return { request, open, fetch, store, install };
}

describe('service worker storage boundaries', () => {
  it('prepares the built shell and its public assets on first installation', async () => {
    const { install, fetch, store } = worker();
    const html = '<script src="/assets/index-abc.js"></script><link href="/assets/main.css">' +
      '<link href="/api/links"><link href="https://elsewhere.test/assets/a.js">';
    fetch.mockResolvedValueOnce(asset('/index.html', 'text/html', html))
      .mockResolvedValueOnce(asset('/assets/index-abc.js', 'application/javascript; charset=utf-8'))
      .mockResolvedValueOnce(asset('/assets/main.css', 'text/css'));
    await install();
    expect(store.addAll.mock.calls).toEqual([[['/manifest.json', '/icon.svg']]]);
    expect(store.put.mock.calls.map(call => call[0])).toEqual(['/assets/index-abc.js', '/assets/main.css', '/index.html']);
  });

  it.each([
    ['/assets/missing.js', 'text/html', false],
    ['/assets/missing.css', 'text/html', false],
    ['/assets/missing.js', 'text/javascript', true],
    ['https://outside.test/assets/missing.js', 'text/javascript', false],
  ] as const)('rejects an unusable %s (%s, redirected %s) during installation and refresh', async (url, type, redirected) => {
    const { install, request, store, fetch } = worker();
    const path = new URL(url, 'https://example.test').pathname;
    const shell = () => asset('/index.html', 'text/html', `<script src="${path}"></script>`);
    const invalid = () => asset(url, type, 'unusable', redirected);
    fetch.mockResolvedValueOnce(shell()).mockResolvedValueOnce(invalid());
    await expect(install()).rejects.toThrow('Invalid shell asset');

    store.match.mockResolvedValueOnce(asset('/index.html', 'text/html', 'working shell'));
    fetch.mockResolvedValueOnce(shell()).mockResolvedValueOnce(invalid());
    expect(await (await request('/'))?.text()).toBe('working shell');

    store.match.mockResolvedValueOnce(asset(path, path.endsWith('.js') ? 'text/javascript' : 'text/css', 'working asset'));
    fetch.mockResolvedValueOnce(invalid());
    expect(await (await request(path))?.text()).toBe('working asset');
    expect(store.put).not.toHaveBeenCalled();
  });

  it('serves only the public shell when an article navigation fails', async () => {
    const { request, store, fetch } = worker();
    fetch.mockRejectedValueOnce(new TypeError('offline'));
    store.match.mockResolvedValueOnce(new Response('shell'));
    expect(await (await request('/link/private', 'GET', true))?.text()).toBe('shell');
    expect(store.match).toHaveBeenCalledWith('/index.html');
    expect(store.put).not.toHaveBeenCalled();
  });

  it.each(['/link/private', '/auth/session', '/AUTH/SESSION/', '/api/links', '/?url=private', '/auth/callback?code=test', 'https://outside.test/assets/a.js'])(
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
