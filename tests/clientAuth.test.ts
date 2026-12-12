import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiAuthenticationError, ApiService } from '../src/services/api';
import {
  getMcpAuthorizationHeaders,
  resolveMcpServiceToken,
} from '../server/mcpServer';

describe('client authentication seams', () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, String(value)); },
      removeItem: (key: string) => { values.delete(key); },
    });
  });

  afterEach(() => {
    ApiService.clearWorkspaceNamespace();
    ApiService.clearServiceToken();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('namespaces browser caches and clears the previous workspace on identity switch', () => {
    localStorage.setItem('omnilink_local_cache_v1', JSON.stringify([]));
    ApiService.setWorkspaceNamespace('local-default');
    expect(localStorage.getItem('omnilink_local_cache_v1')).toBeNull();
    expect(ApiService.getLocalCache()).toEqual([]);

    ApiService.setLocalCache([]);
    expect(localStorage.getItem('omnilink_local_cache_v1:local-default')).toBe('[]');

    ApiService.setWorkspaceNamespace('workspace-a');
    ApiService.setLocalCache([]);
    expect(localStorage.getItem('omnilink_local_cache_v1:local-default')).toBeNull();
    expect(localStorage.getItem('omnilink_local_cache_v1:workspace-a')).toBe('[]');

    ApiService.setWorkspaceNamespace('workspace-b');
    expect(ApiService.getLocalCache()).toEqual([]);
    expect(localStorage.getItem('omnilink_local_cache_v1:workspace-a')).toBeNull();
  });

  it('does not repopulate a cleared namespace from an in-flight response', async () => {
    ApiService.setWorkspaceNamespace('workspace-a');
    let resolveFetch!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; })));

    const pending = ApiService.fetchLinks();
    ApiService.setWorkspaceNamespace('workspace-b');
    resolveFetch(new Response(JSON.stringify({ links: [{ id: 'prior-workspace' }], total: 1 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    await expect(pending).resolves.toMatchObject({ links: [], total: 0 });
    expect(localStorage.getItem('omnilink_local_cache_v1:workspace-a')).toBeNull();
    expect(localStorage.getItem('omnilink_local_cache_v1:workspace-b')).toBeNull();
  });

  it('keeps the current workspace when an old request receives a late 401', async () => {
    ApiService.setWorkspaceNamespace('workspace-a');
    let resolveFetch!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; })));

    const pending = ApiService.fetchAllLinks();
    ApiService.setWorkspaceNamespace('workspace-b');
    ApiService.setLocalCache([]);
    resolveFetch(new Response('unauthorized', { status: 401 }));

    await expect(pending).rejects.toThrow('workspace changed');
    expect(ApiService.getWorkspaceNamespace()).toBe('workspace-b');
    expect(localStorage.getItem('omnilink_local_cache_v1:workspace-b')).toBe('[]');
  });

  it('adds an explicitly injected bearer token without persisting or URL-encoding it', async () => {
    let requestInit: RequestInit | undefined;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestInit = init;
      return new Response(JSON.stringify({ answer: 'ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    ApiService.setServiceToken('  service-token-value  ');
    await ApiService.askRepository('test question');

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('service-token-value');
    expect(requestInit?.credentials).toBe('same-origin');
    expect(new Headers(requestInit?.headers).get('Authorization')).toBe('Bearer service-token-value');
  });

  it('does not silently use offline behavior after an auth rejection', async () => {
    ApiService.setWorkspaceNamespace('workspace-a');
    ApiService.setLocalCache([]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })));
    await expect(ApiService.askRepository('test question')).rejects.toBeInstanceOf(ApiAuthenticationError);
    expect(ApiService.getWorkspaceNamespace()).toBeNull();
    expect(localStorage.getItem('omnilink_local_cache_v1:workspace-a')).toBeNull();
  });

  it('rejects online transport failures without creating a local save', async () => {
    ApiService.setWorkspaceNamespace('workspace-a');
    ApiService.setLocalCache([]);
    vi.stubGlobal('navigator', { onLine: true });
    const failure = new TypeError('Failed to fetch');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(failure));
    await expect(ApiService.createLink({ url: 'https://example.test' })).rejects.toBe(failure);
    expect(ApiService.getLocalCache()).toEqual([]);
  });

  it('allows a local save when the browser is explicitly offline', async () => {
    ApiService.setWorkspaceNamespace('workspace-a');
    vi.stubGlobal('navigator', { onLine: false });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const link = await ApiService.createLink({ url: 'https://example.test' });
    expect(link.id).toMatch(/^local-/);
    expect(ApiService.getLocalCache()).toEqual([link]);
  });

  it.each([401, 403, 429, 500])('never converts HTTP %s into an offline save', async (status) => {
    ApiService.setWorkspaceNamespace('workspace-a');
    ApiService.setLocalCache([]);
    vi.stubGlobal('navigator', { onLine: false });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })));
    await expect(ApiService.createLink({ url: 'https://example.test' })).rejects.toThrow();
    expect(ApiService.getLocalCache()).toEqual([]);
  });

  it('resolves MCP credentials from the service-token environment variable', () => {
    expect(resolveMcpServiceToken({ OMNILINK_SERVICE_TOKEN: '  mcp-token  ' })).toBe('mcp-token');
    expect(resolveMcpServiceToken({ OMNILINK_API_TOKEN: 'legacy-token' })).toBe('legacy-token');
    expect(getMcpAuthorizationHeaders('mcp-token')).toEqual({ Authorization: 'Bearer mcp-token' });
    expect(getMcpAuthorizationHeaders(null)).toEqual({});
  });
});
