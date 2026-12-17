// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthGate } from '../src/components/AuthGate';
import { ApiService } from '../src/services/api';
import type { SessionContext } from '../src/types';

const local: SessionContext = {
  mode: 'local-single-user', authMethod: 'local',
  workspace: { id: 'local-default', role: 'owner' }, actor: { id: 'local-user', kind: 'local' },
};
const hosted: SessionContext = {
  mode: 'multi-user', authMethod: 'session',
  workspace: { id: 'hosted-workspace', role: 'owner' }, actor: { id: 'user', kind: 'user' },
};
const snapshot = { contentMarkdown: 'Saved text [link](https://example.org)\n\n![Picture](https://example.org/image)' };
const links = [
  { id: 'a', title: 'First article', notes: 'Notes', readerSnapshot: snapshot },
  { id: 'b', title: 'Unopened' },
  { id: 'local-draft', title: 'Draft', localDraft: true, readerSnapshot: snapshot },
];
const cache = 'omnilink_repository_cache_v1:local-default';
const preference = 'omnilink_local_reading_v1';
const fetchMock = vi.fn<typeof fetch>();
let root: Root;

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, String(value)); },
    removeItem: (key: string) => { values.delete(key); },
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', fetchMock.mockReset().mockRejectedValue(new TypeError('offline')));
  window.history.replaceState({}, '', '/');
  root = createRoot(document.body.appendChild(document.createElement('div')));
  // Simulate a restart. No session or workspace has been selected in memory.
  localStorage.setItem('omnilink_cache_workspace_v1', local.workspace.id);
  localStorage.setItem(preference, 'enabled');
  localStorage.setItem(cache, JSON.stringify({ total: links.length, links }));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  ApiService.clearWorkspaceNamespace();
  vi.unstubAllGlobals();
});

async function launch() {
  await act(async () => root.render(<AuthGate>Authenticated library</AuthGate>));
}

describe('offline reading', () => {
  it('projects only cached article text without mounting a workspace or fetching external media', async () => {
    await launch();
    expect(document.body.textContent).toContain('Offline articles');
    expect(document.body.textContent).not.toMatch(/Authenticated library|Draft|Unopened|Notes/);
    act(() => document.querySelector<HTMLButtonElement>('li button')!.click());
    expect(document.activeElement?.textContent).toBe('First article');
    expect(document.body.textContent).toContain('Saved text link');
    expect(document.querySelector('a, img')).toBeNull();
    act(() => document.querySelector<HTMLButtonElement>('article button')!.click());
    expect(document.activeElement?.textContent).toBe('Offline articles');
    expect(ApiService.getWorkspaceNamespace()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/auth/session', expect.objectContaining({ cache: 'no-store' }));
  });

  it('follows the current article URL through offline navigation and reconnect', async () => {
    const second = { ...links[0], id: 'other/article', title: 'Other article' };
    localStorage.setItem(cache, JSON.stringify({ total: 2, links: [links[0], second] }));
    window.history.replaceState({}, '', '/link/a');
    await launch();
    act(() => document.querySelector<HTMLButtonElement>('article button')!.click());
    expect(location.pathname).toBe('/');
    act(() => document.querySelector<HTMLButtonElement>('li:last-child button')!.click());
    expect(location.pathname).toBe('/link/other%2Farticle');
    expect(document.activeElement?.textContent).toBe('Other article');
    fetchMock.mockResolvedValueOnce(Response.json({ authenticated: true, context: local }));
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(document.body.textContent).toBe('Authenticated library');
    expect(location.pathname).toBe('/link/other%2Farticle');
  });

  it('opens a deep link and rechecks identity before entering the app on reconnect', async () => {
    window.history.replaceState({}, '', '/link/a');
    await launch();
    expect(document.body.textContent).toContain('Saved text');
    fetchMock.mockResolvedValueOnce(Response.json({ authenticated: true, context: hosted }));
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(document.body.textContent).toBe('Authenticated library');
    expect(ApiService.getWorkspaceNamespace()).toBe(hosted.workspace.id);
    expect(ApiService.isOfflineReadingEnabled()).toBe(false);
    expect(localStorage.getItem(cache)).toBeNull();
  });

  it('removes an open article when another tab disables offline reading', async () => {
    window.history.replaceState({}, '', '/link/a');
    await launch();
    localStorage.removeItem(preference);
    act(() => { window.dispatchEvent(new StorageEvent('storage')); });
    expect(document.body.textContent).not.toMatch(/Saved text|First article/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('can revoke local access without fetching or mutating the library', async () => {
    await launch();
    const value = localStorage.getItem(cache);
    const button = [...document.querySelectorAll('button')].find(item => item.textContent === 'Turn off offline reading');
    act(() => button!.click());
    expect(document.body.textContent).toContain('Offline reading is turned off');
    expect(ApiService.isOfflineReadingEnabled()).toBe(false);
    expect(localStorage.getItem(cache)).toBe(value);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the reader closed without opt-in and preserves drafts on transport failure', async () => {
    localStorage.removeItem(preference);
    const before = localStorage.getItem(cache);
    await launch();
    expect(ApiService.getWorkspaceNamespace()).toBeNull();
    expect(localStorage.getItem(cache)).toBe(before);
    expect(document.body.textContent).not.toMatch(/Offline articles|Authenticated library|First article/);
  });

  it.each([200, 401, 403, 503])('revokes access on an invalid session response with status %i', async status => {
    fetchMock.mockResolvedValueOnce(new Response('invalid', { status }));
    await launch();
    expect(document.body.textContent).not.toMatch(/Offline articles|Authenticated library|First article/);
    expect(ApiService.isOfflineReadingEnabled()).toBe(false);
  });

  it('requires verified local identity, even if a hosted session has the same workspace ID', async () => {
    localStorage.removeItem(preference);
    ApiService.setWorkspaceNamespace(local.workspace.id, local);
    expect(ApiService.isOfflineReadingEnabled()).toBe(false);
    expect(ApiService.enableOfflineReading(local)).toBe(true);
    expect(ApiService.offlineArticles()).toHaveLength(1);
    expect(ApiService.disableOfflineReading()).toBe(true);
    expect(ApiService.offlineArticles()).toEqual([]);
    expect(ApiService.enableOfflineReading(local)).toBe(true);
    const session = { ...hosted, workspace: local.workspace };
    ApiService.setWorkspaceNamespace(session.workspace.id, session);
    expect(localStorage.getItem(cache)).toBeNull();
    expect(ApiService.enableOfflineReading(session)).toBe(false);
    expect(ApiService.enableOfflineReading(local)).toBe(false);
    fetchMock.mockResolvedValueOnce(Response.json({ total: 1, links: [{ ...links[0], title: 'Hosted only' }] }));
    await ApiService.fetchAllLinks({ view: 'library' });
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('X-OmniLink-Workspace')).toBe(local.workspace.id);
    expect(ApiService.getLocalCache()[0].title).toBe('Hosted only');
    ApiService.setWorkspaceNamespace(local.workspace.id, local);
    expect(ApiService.enableOfflineReading(local)).toBe(true);
    expect(ApiService.offlineArticles()).toEqual([]);
  });

  it('revokes access on logout even when disconnected', async () => {
    ApiService.setWorkspaceNamespace(local.workspace.id, local);
    await expect(ApiService.logout()).rejects.toThrow('offline');
    expect(ApiService.offlineArticles()).toEqual([]);
    expect(localStorage.getItem(cache)).toBeNull();
  });
});
