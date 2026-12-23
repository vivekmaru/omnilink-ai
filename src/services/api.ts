import {
  AskRepoResponse,
  ClusterGroup,
  FilterState,
  LinkItem,
  ModelOrchestratorStats,
  SystemStats,
  SessionContext,
  RssFeed,
  RssDiscoveryResult,
  RssSyncResult,
  OpmlImportResult,
  DuplicateCheckResult,
  HybridSearchMatch,
  EmbeddingsStatusResponse,
  AiSettingsChoice,
  AiSettingsResponse,
  AiSettingsView,
  AiTestResult,
  ReaderSnapshot,
  ServiceToken,
  ServiceTokenScope,
} from '../types';
import { restorePlan, type RestoreProgress } from './restore';
import { checkDuplicateInLinks, normalizeUrl } from '../utils/url';

const STORAGE_KEY = 'omnilink_local_cache_v1';
const ETAG_KEY = 'omnilink_etag_links_v1';
const REPOSITORY_CACHE_KEY = 'omnilink_repository_cache_v1';
const STATS_STORAGE_KEY = 'omnilink_stats_cache_v1';
const STATS_ETAG_KEY = 'omnilink_etag_stats_v1';
const PENDING_SYNC_KEY = 'omnilink_pending_sync_v1';
const LOCAL_WORKSPACE = 'local-default';
const OFFLINE_READING_KEY = 'omnilink_local_reading_v1';
const CACHE_NAMESPACE_KEY = 'omnilink_cache_workspace_v1';
const LEGACY_CACHE_KEYS = [STORAGE_KEY, ETAG_KEY, STATS_STORAGE_KEY, STATS_ETAG_KEY, PENDING_SYNC_KEY] as const;
const CACHE_KEYS = [...LEGACY_CACHE_KEYS, REPOSITORY_CACHE_KEY] as const;

export function isLocalSession(session: SessionContext | null): boolean {
  return session?.mode === 'local-single-user' && session.authMethod === 'local' &&
    session.actor?.kind === 'local' && session.actor.id === 'local-user' &&
    session.workspace?.id === LOCAL_WORKSPACE && session.workspace.role === 'owner';
}

export interface OfflineArticle {
  id: string;
  title: string;
  markdown: string;
}

export const AUTHENTICATION_REQUIRED_EVENT = 'omnilink:authentication-required';

interface WorkspaceCacheKeys {
  links: string | null;
  linksEtag: string | null;
  repository: string | null;
  stats: string | null;
  statsEtag: string | null;
  pendingSync: string | null;
}

interface LinksResult {
  links: LinkItem[];
  total: number;
  isOffline?: boolean;
  notModified?: boolean;
}

interface RepositorySnapshot {
  links: LinkItem[];
  total: number;
  etag?: string;
  view?: 'library';
}

function sameBookmarkVersion(a: LinkItem, b: LinkItem): boolean {
  return a.id === b.id && a.url === b.url && a.updatedAt === b.updatedAt && a.readerVersion === b.readerVersion;
}

function sameReaderVersion(a: LinkItem, b: LinkItem): boolean {
  return a.id === b.id && a.url === b.url && !!a.readerVersion && a.readerVersion === b.readerVersion &&
    (a.readerVersion !== 'legacy' || a.updatedAt === b.updatedAt);
}

export function canAttachReader(current: LinkItem, source: LinkItem, confirmed: LinkItem): boolean {
  return !isLocalDraft(current) && (sameBookmarkVersion(current, source) || sameReaderVersion(current, confirmed));
}

// A concurrent listing may already show the version returned by capture.
// Only the reader fields come from the response. Keep current edits intact.
export function attachReader(current: LinkItem, source: LinkItem, confirmed: LinkItem): LinkItem {
  if (!canAttachReader(current, source, confirmed)) return current;
  const updatedAt = sameReaderVersion(current, confirmed) ? current.updatedAt : confirmed.updatedAt;
  return { ...current, updatedAt, readerVersion: confirmed.readerVersion, readerSnapshot: confirmed.readerSnapshot };
}

// Old offline saves used this text before an explicit draft marker existed.
const offlineSummary = 'Saved locally while the server is unreachable. This item is not synchronized automatically.';
export function isLocalDraft(link: LinkItem): boolean {
  return link?.id?.startsWith('local-') &&
    ('localDraft' in link ? link.localDraft === true : link.summary?.tldr === offlineSummary);
}

// A restored server row can have a legacy offline ID and summary.
function markServerBookmark(link: LinkItem): void {
  if (isLocalDraft(link)) Object.assign(link, { localDraft: false });
}

export interface ImportLinksResult {
  success: true;
  count: number;
  skipped: number;
  total: number;
}

/**
 * Raised when the API rejects the current browser session or service token.
 *
 * Authentication failures must not fall through to the offline cache: doing so
 * would make a multi-user client appear to work while showing another local
 * user's stale data.  The error intentionally contains only the HTTP status,
 * never a token or response body.
 */
export class ApiAuthenticationError extends Error {
  readonly status: 401 | 403;

  constructor(status: 401 | 403) {
    super(status === 401 ? 'Authentication required (HTTP 401)' : 'Not authorized (HTTP 403)');
    this.name = 'ApiAuthenticationError';
    this.status = status;
  }
}

/** An HTTP failure that must never be mistaken for an offline transport error. */
export class ApiHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
  }
}

export class ApiService {
  /**
   * Optional in-memory bearer token for non-browser callers embedding the API
   * service.  Browser sessions remain cookie-based by default; callers should
   * inject a short-lived token explicitly instead of persisting it in
   * localStorage or putting it in a URL.
   */
  private static serviceToken: string | null = null;
  private static workspaceId: string | null = null;
  private static workspaceNamespace: string | null = null;
  private static workspaceGeneration = 0;
  private static repositoryRequest = 0;
  private static libraryRevision = 0;
  private static readonly pendingWrites = new Set<string>();

  static isWritingBookmark(id: string): boolean {
    return this.pendingWrites.has(`${this.workspaceGeneration}:${id}`);
  }

  private static async withWrite<T>(ids: string[], perform: () => Promise<T>): Promise<T> {
    const keys = ids.map(id => `${this.workspaceGeneration}:${id}`);
    if (keys.some(key => this.pendingWrites.has(key))) {
      throw new Error('A change is already in progress for this bookmark. Try again when it finishes.');
    }
    keys.forEach(key => this.pendingWrites.add(key));
    try {
      return await perform();
    } finally {
      keys.forEach(key => this.pendingWrites.delete(key));
    }
  }

  /**
   * Select the authenticated workspace before rendering repository UI. All
   * repository data, ETags, and pending-sync state are isolated under this
   * namespace. Switching identities clears the previously active namespace so
   * a shared browser profile cannot expose the prior workspace offline.
   */
  static setWorkspaceNamespace(workspaceId: string, session: SessionContext | null = null): void {
    const id = typeof workspaceId === 'string' ? workspaceId.trim() : '';
    if (!id || id.length > 255) {
      throw new TypeError('workspaceId must be a non-empty string of at most 255 characters.');
    }

    // The local cache includes legacy data. A hosted identity must never
    // inherit or populate that cache, even with a matching workspace ID.
    const local = isLocalSession(session) && id === LOCAL_WORKSPACE;
    const normalized = session && !local && id === LOCAL_WORKSPACE ? 'hosted:local-default' : id;
    if (this.workspaceNamespace !== normalized) this.workspaceGeneration += 1;
    this.workspaceId = id;

    try {
      const previous = localStorage.getItem(CACHE_NAMESPACE_KEY);
      if (!local || previous !== normalized) {
        localStorage.removeItem(OFFLINE_READING_KEY);
      }
      if (previous && previous !== normalized) {
        this.removeWorkspaceCache(previous);
      }

      this.workspaceNamespace = normalized;
      if (normalized === 'local-default') {
        this.migrateLegacyLocalCache(normalized);
      } else {
        // Unscoped caches pre-date tenant isolation and must never be assigned
        // to the first multi-user workspace that happens to sign in.
        for (const key of CACHE_KEYS) localStorage.removeItem(key);
      }
      localStorage.setItem(CACHE_NAMESPACE_KEY, normalized);
    } catch {
      // Storage can be disabled or quota-restricted. The in-memory namespace
      // still prevents this tab from reading an unscoped cache.
      this.workspaceNamespace = normalized;
    }
  }

  static getWorkspaceNamespace(): string | null {
    return this.workspaceNamespace;
  }

  static getWorkspaceGeneration(): number {
    return this.workspaceGeneration;
  }

  static assertWorkspace(generation: number): void {
    if (generation !== this.workspaceGeneration) {
      throw new Error('The workspace changed while the operation was in progress.');
    }
  }

  /**
   * Remove the active workspace's browser cache and disable cache access. This
   * is used for logout, expired sessions, and unauthenticated/error states.
   */
  static clearWorkspaceNamespace(): void {
    try {
      localStorage.removeItem(OFFLINE_READING_KEY);
      const active = this.workspaceNamespace || localStorage.getItem(CACHE_NAMESPACE_KEY);
      if (active) this.removeWorkspaceCache(active);
      for (const key of CACHE_KEYS) localStorage.removeItem(key);
      localStorage.removeItem(CACHE_NAMESPACE_KEY);
    } catch {
      // Best effort only; setting the in-memory namespace to null below is the
      // critical boundary for the active application instance.
    }
    this.workspaceId = null;
    this.workspaceNamespace = null;
    this.workspaceGeneration += 1;
    this.clearServiceToken();
  }

  static async logout(): Promise<void> {
    try {
      await fetch('/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });
    } finally {
      this.clearWorkspaceNamespace();
      this.notifyAuthenticationRequired();
    }
  }

  private static namespacedKey(base: string, workspaceId: string | null = this.workspaceNamespace): string | null {
    return workspaceId ? `${base}:${encodeURIComponent(workspaceId)}` : null;
  }

  private static currentCacheKeys(): WorkspaceCacheKeys {
    return {
      links: this.namespacedKey(STORAGE_KEY),
      linksEtag: this.namespacedKey(ETAG_KEY),
      repository: this.namespacedKey(REPOSITORY_CACHE_KEY),
      stats: this.namespacedKey(STATS_STORAGE_KEY),
      statsEtag: this.namespacedKey(STATS_ETAG_KEY),
      pendingSync: this.namespacedKey(PENDING_SYNC_KEY),
    };
  }

  private static readLinksFromKey(key: string | null): LinkItem[] {
    if (!key) return [];
    try {
      const raw = localStorage.getItem(key);
      const links = raw ? JSON.parse(raw) : null;
      return Array.isArray(links) ? links : [];
    } catch {
      return [];
    }
  }

  private static readRepository(key: string | null): RepositorySnapshot | null {
    if (!key) return null;
    try {
      const raw = localStorage.getItem(key);
      const snapshot = raw ? JSON.parse(raw) : null;
      if (!Array.isArray(snapshot?.links) || snapshot.total !== snapshot.links.length) return null;
      if (snapshot.etag) snapshot.links.forEach(markServerBookmark);
      return snapshot;
    } catch {
      return null;
    }
  }

  private static writeRepository(key: string | null, snapshot: RepositorySnapshot): boolean {
    if (!key) return false;
    try {
      // Store the validator and its payload together so a storage failure cannot
      // attach a current ETag to an older payload.
      localStorage.setItem(key, JSON.stringify(snapshot));
    } catch {
      // Keep searchable metadata if full reader snapshots exceed browser quota.
      // Never associate this reduced copy with a complete response validator.
      const links = snapshot.links.map(({ readerSnapshot, ...metadata }) =>
        readerSnapshot ? { ...metadata, readerVersion: metadata.readerVersion ?? 'legacy' } : metadata);
      try {
        localStorage.setItem(key, JSON.stringify({ links, total: links.length }));
      } catch {
        // Drop server rows before sacrificing the only copy of a device draft.
        const drafts = snapshot.links.filter(isLocalDraft);
        if (drafts.length) {
          try {
            localStorage.setItem(key, JSON.stringify({ links: drafts, total: drafts.length }));
            return true;
          } catch {
            // setItem is atomic. Keep previously saved drafts if storage is full.
            console.warn('Browser storage cannot hold the device drafts.');
            return false;
          }
        }
        if (!this.readRepository(key)?.links.some(isLocalDraft)) this.removeCacheKey(key);
        console.warn('Browser storage cannot hold the workspace listing.');
        return false;
      }
    }
    return true;
  }

  private static removeCacheKey(key: string | null): void {
    if (!key) return;
    try {
      localStorage.removeItem(key);
    } catch {
      // Storage is best effort.
    }
  }

  private static readOfflineLinks(keys: WorkspaceCacheKeys): LinkItem[] {
    return this.readRepository(keys.repository)?.links ?? this.readLinksFromKey(keys.links);
  }

  private static writeOfflineLinks(keys: WorkspaceCacheKeys, links: LinkItem[]): void {
    const saved = this.storeChangedLinks(keys, links);
    if (!saved) throw new Error('Could not save this draft on this device. Check browser storage and try again.');
    this.libraryRevision += 1;
    this.repositoryRequest += 1;
  }

  private static storeChangedLinks(keys: WorkspaceCacheKeys, links: LinkItem[]): boolean {
    if (this.readRepository(keys.repository)) {
      return this.writeRepository(keys.repository, { links, total: links.length });
    }
    this.removeCacheKey(keys.linksEtag);
    return this.writeLinksToKey(keys.links, links);
  }

  private static writeLinksToKey(key: string | null, links: LinkItem[]): boolean {
    if (!key) return false;
    try {
      localStorage.setItem(key, JSON.stringify(links));
      return true;
    } catch (e) {
      console.warn('LocalStorage save failed:', e);
      return false;
    }
  }

  private static readStatsFromKey(key: string | null): SystemStats | null {
    if (!key) return null;
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  private static writeStatsToKey(key: string | null, stats: SystemStats): void {
    if (!key) return;
    try {
      localStorage.setItem(key, JSON.stringify(stats));
    } catch (e) {
      console.warn('LocalStorage stats save failed:', e);
    }
  }

  private static removeWorkspaceCache(workspaceId: string): void {
    for (const base of CACHE_KEYS) {
      const key = this.namespacedKey(base, workspaceId);
      if (key) localStorage.removeItem(key);
    }
  }

  private static migrateLegacyLocalCache(workspaceId: string): void {
    for (const base of LEGACY_CACHE_KEYS) {
      const legacyValue = localStorage.getItem(base);
      const target = this.namespacedKey(base, workspaceId);
      if (legacyValue !== null && target && localStorage.getItem(target) === null) {
        localStorage.setItem(target, legacyValue);
      }
      localStorage.removeItem(base);
    }
  }

  private static notifyAuthenticationRequired(): void {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event(AUTHENTICATION_REQUIRED_EVENT));
    }
  }

  static setServiceToken(token: string | null | undefined): void {
    const normalized = typeof token === 'string' ? token.trim() : '';
    this.serviceToken = normalized || null;
  }

  static clearServiceToken(): void {
    this.serviceToken = null;
  }

  static hasServiceToken(): boolean {
    return this.serviceToken !== null;
  }

  private static isAuthenticationError(err: unknown): err is ApiAuthenticationError {
    return err instanceof ApiAuthenticationError;
  }

  /**
   * Centralize credentials and bearer handling for every API request.  The
   * default same-origin credentials mode sends an HttpOnly browser session
   * cookie, while an explicitly injected service token is sent as an
   * Authorization header only.
   */
  private static async request(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const generation = this.workspaceGeneration;
    const headers = new Headers(init.headers);
    if (this.workspaceId) headers.set('X-OmniLink-Workspace', this.workspaceId);
    if (this.serviceToken && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${this.serviceToken}`);
    }

    const res = await fetch(input, {
      ...init,
      headers,
      credentials: init.credentials ?? 'same-origin',
    });
    this.assertWorkspace(generation);

    if (res.status === 409 && (await res.clone().json().catch(() => null))?.code === 'WORKSPACE_CHANGED') {
      this.assertWorkspace(generation);
      this.clearWorkspaceNamespace();
      this.notifyAuthenticationRequired();
      throw new ApiHttpError(409, 'The signed-in workspace changed. Reload before continuing.');
    }
    if (res.status === 401) {
      this.clearWorkspaceNamespace();
      this.notifyAuthenticationRequired();
      throw new ApiAuthenticationError(res.status);
    }
    if (res.status === 403) {
      throw new ApiAuthenticationError(res.status);
    }
    return res;
  }

  private static isOnline(): boolean {
    return typeof navigator !== 'undefined' ? navigator.onLine : true;
  }

  // Load from local storage cache
  static getLocalCache(): LinkItem[] {
    return this.readOfflineLinks(this.currentCacheKeys());
  }

  static setLocalCache(links: LinkItem[]): void {
    this.writeOfflineLinks(this.currentCacheKeys(), links);
  }

  // Load from local stats cache
  static getLocalStats(): SystemStats | null {
    return this.readStatsFromKey(this.currentCacheKeys().stats);
  }

  static setLocalStats(stats: SystemStats): void {
    this.writeStatsToKey(this.currentCacheKeys().stats, stats);
  }

  static async fetchAllLinks(
    { fresh = false, cacheResult = true, view }: { fresh?: boolean; cacheResult?: boolean; view?: 'library' } = {},
  ): Promise<LinksResult> {
    const cacheKeys = this.currentCacheKeys();
    const generation = this.workspaceGeneration;
    const requestId = cacheResult ? ++this.repositoryRequest : null;
    const revision = this.libraryRevision;
    const stored = fresh ? null : this.readRepository(cacheKeys.repository);
    const cached = stored?.view === view ? stored : null;

    try {
      const url = '/api/links?isArchived=all' + (view === 'library' ? '&view=library' : '');
      const headers = cached?.etag ? { 'If-None-Match': cached.etag } : undefined;
      let res = await this.request(url, { headers, cache: 'no-store' });
      this.assertWorkspace(generation);
      if (revision !== this.libraryRevision) throw new Error('Library changed during refresh.');
      if (res.status === 304) {
        const current = this.readRepository(cacheKeys.repository);
        if (cached?.etag && typeof cached.etag === 'string' && current?.etag === cached.etag && current.view === view) {
          return { links: current.links, total: current.total, notModified: true };
        }
        res = await this.request(url, { cache: 'no-store' });
      }
      if (!res.ok) throw new ApiHttpError(res.status, `Could not load the workspace links (HTTP ${res.status}).`);
      const data = await res.json();
      this.assertWorkspace(generation);
      if (revision !== this.libraryRevision) throw new Error('Library changed during refresh.');
      if (!Array.isArray(data?.links) || data.total !== data.links.length) {
        throw new Error('The server returned an incomplete workspace link list.');
      }
      const { links, total }: RepositorySnapshot = data;
      // A feed sync refreshes the server list. Keep unsent drafts on this
      // device, outside verified exports and any server ETag.
      if (cacheResult) {
        links.forEach(markServerBookmark);
        const current = this.readRepository(cacheKeys.repository);
        const previous = current?.links ?? this.readLinksFromKey(cacheKeys.links);
        if (view === 'library') {
          // Keep previously opened copies, including those cached by the old full listing.
          const saved = new Map(previous.filter(item => item.readerSnapshot && !isLocalDraft(item)).map(item => [item.id, item]));
          for (const link of links) {
            const prior = saved.get(link.id);
            if (link.readerVersion && !link.readerSnapshot && prior && prior.url === link.url &&
                link.readerVersion === (prior.readerVersion ?? 'legacy') &&
                (link.readerVersion !== 'legacy' || prior.updatedAt === link.updatedAt)) {
              link.readerSnapshot = prior.readerSnapshot;
            }
          }
        }
        const drafts = previous.filter(isLocalDraft);
        if (drafts.length) {
          const ids = new Set(links.map(link => link.id));
          const retained = drafts.filter(draft => !ids.has(draft.id));
          if (retained.length) {
            const combined = [...retained, ...links];
            const snapshot = { links: combined, total: combined.length };
            if (requestId === this.repositoryRequest) this.writeRepository(cacheKeys.repository, snapshot);
            return snapshot;
          }
        }
      }
      if (requestId === this.repositoryRequest) {
        this.writeRepository(cacheKeys.repository, { links, total, view, etag: res.headers.get('etag') ?? undefined });
      }
      return { links, total };
    } catch (err) {
      if (revision !== this.libraryRevision || fresh || generation !== this.workspaceGeneration || this.isAuthenticationError(err)) throw err;
      const links = this.readOfflineLinks(cacheKeys);
      return { links, total: links.length, isOffline: true };
    }
  }

  // Fetch links using the API's active-only default with optional filters.
  static async fetchLinks(filters?: Partial<FilterState>): Promise<LinksResult> {
    const isDefaultFetch =
      !filters ||
      (!filters.searchQuery &&
        (!filters.platform || filters.platform === 'all') &&
        (!filters.category || filters.category === 'all') &&
        (!filters.tag || filters.tag === 'all') &&
        (!filters.readStatus || filters.readStatus === 'all') &&
        !filters.onlyFavorites &&
        !filters.includeArchived &&
        !filters.sortBy);

    const params = new URLSearchParams();
    if (filters?.searchQuery) params.append('q', filters.searchQuery);
    if (filters?.platform && filters.platform !== 'all') params.append('platform', filters.platform);
    if (filters?.category && filters.category !== 'all') params.append('category', filters.category);
    if (filters?.tag && filters.tag !== 'all') params.append('tag', filters.tag);
    if (filters?.readStatus && filters.readStatus !== 'all') params.append('readStatus', filters.readStatus);
    if (filters?.onlyFavorites) params.append('isFavorite', 'true');
    if (filters?.includeArchived) params.append('isArchived', 'true');
    if (filters?.sortBy) params.append('sort', filters.sortBy);

    const cacheKeys = this.currentCacheKeys();
    const cacheGeneration = this.workspaceGeneration;
    try {
      const headers: Record<string, string> = {};
      if (isDefaultFetch) {
        const lastEtag = cacheKeys.linksEtag ? localStorage.getItem(cacheKeys.linksEtag) : null;
        if (lastEtag) {
          headers['If-None-Match'] = lastEtag;
        }
      }

      const res = await this.request(`/api/links?${params.toString()}`, { headers });
      
      // If 304 Not Modified, reuse existing local cache instantly with 0 payload transferred
      if (res.status === 304) {
        if (cacheGeneration !== this.workspaceGeneration) return { links: [], total: 0 };
        const cached = this.readLinksFromKey(cacheKeys.links);
        return { links: cached, total: cached.length, notModified: true };
      }

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (cacheGeneration !== this.workspaceGeneration) return { links: [], total: 0 };
      
      const newEtag = res.headers.get('etag');
      if (newEtag && isDefaultFetch) {
        try {
          if (cacheKeys.linksEtag) localStorage.setItem(cacheKeys.linksEtag, newEtag);
        } catch {}
      }

      // Update local offline cache
      if (isDefaultFetch) {
        data.links.forEach(markServerBookmark);
        this.writeLinksToKey(cacheKeys.links, data.links);
      }
      return { links: data.links, total: data.total };
    } catch (err) {
      if (this.isAuthenticationError(err)) throw err;
      if (cacheGeneration !== this.workspaceGeneration) return { links: [], total: 0 };
      console.warn('Server fetch failed, falling back to local cache:', err);
      let local = this.readLinksFromKey(cacheKeys.links);
      
      // Apply basic local filtering if offline
      if (filters?.searchQuery) {
        const q = filters.searchQuery.toLowerCase();
        local = local.filter(l => l.title.toLowerCase().includes(q) || l.tags.some(t => t.toLowerCase().includes(q)));
      }
      if (filters?.platform && filters.platform !== 'all') {
        local = local.filter(l => l.platform === filters.platform);
      }
      if (filters?.onlyFavorites) {
        local = local.filter(l => l.isFavorite);
      }
      return { links: local, total: local.length, isOffline: true };
    }
  }

  // Fetch URL preview metadata (title, description, platform)
  static async previewMetadata(url: string): Promise<{
    url: string;
    title: string;
    description: string;
    platform: string;
  }> {
    try {
      const res = await this.request('/api/links/preview-metadata', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new ApiHttpError(res.status, err.error || `Preview failed (HTTP ${res.status})`);
      }
      return await res.json();
    } catch (err) {
      if (this.isAuthenticationError(err) || err instanceof ApiHttpError) throw err;
      return {
        url,
        title: '',
        description: '',
        platform: 'other',
      };
    }
  }

  // Add new link
  static async createLink(payload: {
    url: string;
    title?: string;
    notes?: string;
    category?: string;
    tags?: string[];
    autoAiExtract?: boolean;
  }): Promise<LinkItem> {
    const cacheKeys = this.currentCacheKeys();
    const cacheGeneration = this.workspaceGeneration;
    try {
      const res = await this.request('/api/links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new ApiHttpError(res.status, err.error || `Failed to add link (HTTP ${res.status})`);
      }
      const data = await res.json();
      this.assertWorkspace(cacheGeneration);
      if (!data?.link?.id || typeof data.link.url !== 'string') {
        throw new ApiHttpError(res.status, 'The server did not confirm the new bookmark.');
      }
      this.recordConfirmedWrite(data.link.id, data.link);
      return data.link;
    } catch (err) {
      if (cacheGeneration !== this.workspaceGeneration) throw err;
      if (this.isAuthenticationError(err) || err instanceof ApiHttpError) throw err;
      // Only a genuine transport failure may use the local fallback. HTTP
      // errors (including quota exhaustion) are actionable and must be shown.
      // A browser can remain "online" while the configured server, reverse
      // proxy, or container is unavailable. Do not convert that failure into
      // a misleading local-only save; offline fallback is reserved for an
      // explicitly offline browser state.
      if (this.isOnline()) throw err;
      // Offline fallback: create item locally
      const localItem: LinkItem & { localDraft: true } = {
        localDraft: true,
        id: 'local-' + Date.now(),
        url: payload.url,
        title: payload.title || payload.url,
        platform: 'other',
        category: payload.category || 'Dev & Tech',
        tags: payload.tags || ['offline-queued'],
        summary: {
          tldr: offlineSummary,
          keyTakeaways: ['Offline bookmark; save again when the server is available'],
        },
        isFavorite: false,
        isArchived: false,
        readStatus: 'unread',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        notes: payload.notes || '',
      };
      const cache = this.readOfflineLinks(cacheKeys);
      this.writeOfflineLinks(cacheKeys, [localItem, ...cache]);
      return localItem;
    }
  }

  private static findDraft(id: string): LinkItem | undefined {
    if (!id.startsWith('local-')) return undefined;
    return this.getLocalCache().find(link => link.id === id && isLocalDraft(link));
  }

  private static saveDraft(draft: LinkItem, updates: Partial<LinkItem>): LinkItem {
    const changed = { ...draft, ...updates, id: draft.id, localDraft: true, updatedAt: new Date().toISOString() };
    this.writeOfflineLinks(this.currentCacheKeys(), this.getLocalCache().map(link => link.id === draft.id ? changed : link));
    return changed;
  }

  private static recordConfirmedWrite(id: string, updated?: LinkItem): void {
    this.libraryRevision += 1;
    const keys = this.currentCacheKeys();
    const cached = this.readOfflineLinks(keys);
    const index = cached.findIndex(link => link.id === id);
    if (index === -1 && !updated) return;
    if (index === -1 && updated) cached.unshift(updated);
    else if (updated) cached[index] = updated;
    else cached.splice(index, 1);
    // The server has committed. Failure to refresh the optional browser copy
    // must not cause a second submission of the same write.
    if (!this.storeChangedLinks(keys, cached)) {
      // An older active-only cache must not resurrect the pre-edit server row.
      const legacy = this.readLinksFromKey(keys.links);
      this.removeCacheKey(keys.linksEtag);
      if (!legacy.some(isLocalDraft)) this.removeCacheKey(keys.links);
      else this.writeLinksToKey(keys.links, legacy.filter(isLocalDraft));
    }
  }

  private static async writeBookmark(
    id: string,
    method: 'PUT' | 'POST',
    body: object,
    path = (method === 'PUT' ? '/api/links/' : '/api/links/merge/') + encodeURIComponent(id),
  ): Promise<LinkItem> {
    const generation = this.workspaceGeneration;
    const res = await this.request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    this.assertWorkspace(generation);
    if (!res.ok) throw new ApiHttpError(res.status, data?.error || `Could not save bookmark (HTTP ${res.status}).`);
    const link = data?.link;
    if (link?.id !== id || typeof link.url !== 'string' || typeof link.title !== 'string' ||
        typeof link.category !== 'string' || !Array.isArray(link.tags) || typeof link.summary?.tldr !== 'string' ||
        typeof link.isFavorite !== 'boolean' || typeof link.isArchived !== 'boolean' ||
        !['unread', 'reading', 'read'].includes(link.readStatus)) {
      throw new Error('The server did not confirm the bookmark change. Reload to verify it.');
    }
    markServerBookmark(link);
    this.recordConfirmedWrite(id, link);
    return link;
  }

  static async updateLink(id: string, updates: Partial<LinkItem>): Promise<LinkItem> {
    const draft = this.findDraft(id);
    return draft ? this.saveDraft(draft, updates) : this.withWrite([id], () => this.writeBookmark(id, 'PUT', updates));
  }

  /**
   * Run AI extraction on a bookmark the server has, and return it as saved.
   * The server keeps edits made meanwhile, so do not send the result back.
   */
  static async reExtractBookmark(link: LinkItem): Promise<LinkItem> {
    return this.writeBookmark(link.id, 'POST', { url: link.url, title: link.title, notes: link.notes, linkId: link.id }, '/api/ai/extract');
  }

  // Check duplicate link in background (offline cache + server validation)
  static async checkDuplicate(url: string, localLinks?: LinkItem[]): Promise<DuplicateCheckResult> {
    const trimmed = url ? url.trim() : '';
    if (!trimmed) {
      return { isDuplicate: false, existingLink: null, normalizedUrl: '' };
    }

    // 1. Check in provided local links or cached items first (instant synchronous-speed check)
    const pool = localLinks && localLinks.length > 0 ? localLinks : this.getLocalCache();
    const localResult = checkDuplicateInLinks(trimmed, pool);
    if (localResult.isDuplicate && localResult.existingLink) {
      return localResult;
    }

    // 2. Query server check-duplicate endpoint
    try {
      const res = await this.request('/api/links/check-duplicate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
      });
      if (res.ok) {
        const serverResult: DuplicateCheckResult = await res.json();
        return serverResult;
      }
    } catch (err) {
      if (this.isAuthenticationError(err)) throw err;
      console.warn('Server duplicate check fallback to local:', err);
    }

    return localResult;
  }

  // Merge link with existing bookmark
  static async mergeLink(
    id: string,
    payload: {
      title?: string;
      category?: string;
      tags?: string[];
      notes?: string;
      mode?: 'smart_merge' | 'overwrite';
      autoAiExtract?: boolean;
    }
  ): Promise<LinkItem> {
    const draft = this.findDraft(id);
    if (!draft) {
      return this.withWrite([id], () => this.writeBookmark(id, 'POST', {
        ...payload,
        mode: payload.mode === 'overwrite' ? 'overwrite' : 'smart',
      }));
    }

    const overwrite = payload.mode === 'overwrite';
    const tags = overwrite ? payload.tags ?? draft.tags : [...new Set([...draft.tags, ...(payload.tags ?? [])])];
    let notes = draft.notes || '';
    if (overwrite) {
      notes = payload.notes ?? notes;
    } else if (payload.notes?.trim() && !notes.includes(payload.notes.trim())) {
      const date = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      notes = notes ? `${notes}\n\n[Merged Update • ${date}]:\n${payload.notes.trim()}` : payload.notes.trim();
    }
    return this.saveDraft(draft, {
      title: payload.title || draft.title,
      category: payload.category || draft.category,
      tags,
      notes,
    });
  }

  static async deleteLink(id: string): Promise<boolean> {
    if (this.findDraft(id)) {
      this.writeOfflineLinks(this.currentCacheKeys(), this.getLocalCache().filter(link => link.id !== id));
      return true;
    }
    return this.withWrite([id], async () => {
      const generation = this.workspaceGeneration;
      const res = await this.request(`/api/links/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => null);
      this.assertWorkspace(generation);
      if (!res.ok) throw new ApiHttpError(res.status, data?.error || `Could not delete bookmark (HTTP ${res.status}).`);
      if (data?.success !== true || data.id !== id) {
        throw new Error('The server did not confirm the deletion. Reload to verify it.');
      }
      this.recordConfirmedWrite(id);
      return true;
    });
  }

  // Batch operations
  static async batchAction(ids: string[], action: string, value?: unknown): Promise<boolean> {
    return this.withWrite(ids, () => this.applyBatch(ids, action, value));
  }

  private static async applyBatch(ids: string[], action: string, value: unknown): Promise<boolean> {
    try {
      const keys = this.currentCacheKeys();
      const selected = new Set(ids);
      const drafts = new Set(ids.some(id => id.startsWith('local-'))
        ? this.readOfflineLinks(keys).filter(link => selected.has(link.id) && isLocalDraft(link)).map(link => link.id)
        : []);
      const remote = ids.filter(id => !drafts.has(id));
      if (remote.length || !drafts.size) {
        const res = await this.request('/api/links/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: remote, action, value }),
        });
        if (!res.ok) return false;
        this.libraryRevision += 1;
      }
      if (drafts.size) {
        const updated = this.readOfflineLinks(keys).filter(link => {
          if (!drafts.has(link.id) || !isLocalDraft(link)) return true;
          if (action === 'delete') return false;
          if (action === 'markRead' || action === 'markUnread') link.readStatus = action === 'markRead' ? 'read' : 'unread';
          else if (action === 'archive' || action === 'unarchive') link.isArchived = action === 'archive';
          else if (action === 'setCategory' && value) link.category = String(value);
          else if (action === 'addTag' && value) link.tags = [...new Set([...link.tags, String(value).trim().toLowerCase()])];
          else throw new Error('Unsupported draft action');
          link.updatedAt = new Date().toISOString();
          return true;
        });
        this.writeOfflineLinks(keys, updated);
      }
      return true;
    } catch (err) {
      if (this.isAuthenticationError(err)) throw err;
      return false;
    }
  }

  // AI Extraction for a single link with Model Orchestrator
  static async extractAI(
    url: string,
    title?: string,
    notes?: string,
  ): Promise<any> {
    try {
      const res = await this.request('/api/ai/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, title, notes }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'AI Extraction failed');
      }
      const data = await res.json();
      return data.result || data;
    } catch (err: any) {
      if (this.isAuthenticationError(err)) throw err;
      console.warn('extractAI network notice, generating local extraction:', err);
      // Return a safe minimal structure so the app never breaks
      return {
        title: title || url,
        category: 'Dev & Tech',
        tags: ['inbox'],
        summary: {
          tldr: 'Saved bookmark in OmniLink repository.',
          keyTakeaways: ['Reference link preserved in repository cache'],
        },
        readingTimeMinutes: 3,
        aiScore: 85,
      };
    }
  }

  // AI topic clusters
  static async fetchClusters(): Promise<ClusterGroup[]> {
    const res = await this.request('/api/ai/cluster', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) {
      throw new Error('Clustering failed');
    }
    const data = await res.json();
    return data.clusters || [];
  }

  // Ask AI
  static async askRepository(question: string, preferredModel?: string): Promise<AskRepoResponse> {
    const res = await this.request('/api/ai/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, preferredModel }),
    });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error || 'Ask AI failed');
    }
    return res.json();
  }

  // Model Orchestrator Telemetry & Stats
  static async getOrchestratorStats(signal?: AbortSignal): Promise<ModelOrchestratorStats> {
    const res = await this.request('/api/ai/orchestrator-stats', { signal });
    if (!res.ok) throw new ApiHttpError(res.status, 'Unable to load AI activity');
    return (await res.json()).stats;
  }

  static async getAiUsage(signal?: AbortSignal): Promise<{ used: number; reserved?: number; limit: number | null; remaining: number | null; resetAt?: string }> {
    const res = await this.request('/api/ai/usage', { signal });
    if (!res.ok) throw new ApiHttpError(res.status, 'Unable to load AI usage');
    return res.json();
  }

  // Model Route Preview
  static async previewRoute(payload: any): Promise<any> {
    try {
      const res = await this.request('/api/ai/route-preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error('Failed to preview route');
      const data = await res.json();
      return data.decision;
    } catch (e) {
      if (this.isAuthenticationError(e)) throw e;
      console.warn('previewRoute fallback:', e);
      return null;
    }
  }

  // Fetch Dashboard Stats with ETag caching
  static async fetchStats(): Promise<SystemStats> {
    const cacheKeys = this.currentCacheKeys();
    const cacheGeneration = this.workspaceGeneration;
    try {
      const headers: Record<string, string> = {};
      const lastEtag = cacheKeys.statsEtag ? localStorage.getItem(cacheKeys.statsEtag) : null;
      if (lastEtag) {
        headers['If-None-Match'] = lastEtag;
      }

      const res = await this.request('/api/stats', { headers });
      if (res.status === 304) {
        if (cacheGeneration !== this.workspaceGeneration) throw new Error('Workspace changed while fetching stats.');
        const cached = this.readStatsFromKey(cacheKeys.stats);
        if (cached) return cached;
      }

      if (!res.ok) throw new Error('Stats fetch failed');
      const data: SystemStats = await res.json();
      if (cacheGeneration !== this.workspaceGeneration) throw new Error('Workspace changed while fetching stats.');

      const newEtag = res.headers.get('etag');
      if (newEtag) {
        try {
          if (cacheKeys.statsEtag) localStorage.setItem(cacheKeys.statsEtag, newEtag);
        } catch {}
      }
      this.writeStatsToKey(cacheKeys.stats, data);
      return data;
    } catch (e) {
      if (cacheGeneration !== this.workspaceGeneration) throw e;
      if (this.isAuthenticationError(e)) throw e;
      const cached = this.readStatsFromKey(cacheKeys.stats);
      if (cached) return cached;
      throw e;
    }
  }

  private static async requestImport(links: LinkItem[], mode: 'merge' | 'replace', progress?: RestoreProgress): Promise<Response> {
    const generation = this.workspaceGeneration;
    const post = (path: string, data: unknown, signal?: AbortSignal) => {
      this.assertWorkspace(generation);
      return this.request('/api/import' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data), signal,
      });
    };
    const ends = restorePlan(links, mode);
    let uploadId: string | undefined;
    let offset = 0;
    let committing = false;
    let res: Response;
    try {
      for (const end of ends) {
        progress?.signal.throwIfAborted();
        const stage = await post('/stage', {
          uploadId, mode, total: links.length, offset, links: links.slice(offset, end),
        }, progress?.signal);
        if (!stage.ok) return stage;
        const receipt = await stage.json();
        if (!receipt?.uploadId || typeof receipt.uploadId !== 'string' ||
            (uploadId && receipt.uploadId !== uploadId) || receipt.received !== end) {
          throw new Error('The server did not confirm the uploaded batch. Restore stopped.');
        }
        uploadId = receipt.uploadId;
        offset = end;
        progress?.update(offset, false);
      }
      progress?.signal.throwIfAborted();
      this.assertWorkspace(generation);
      progress?.update(offset, true);
      committing = true;
      // A lost acknowledgement cannot safely be described as a rollback.
      res = await (uploadId ? post('/commit', { uploadId }) : post('', { links, mode }));
    } catch (error) {
      if (committing && error instanceof TypeError) {
        throw new Error('Could not confirm the restore. Reload the library before trying again.');
      }
      throw error;
    } finally {
      if (uploadId && !committing && generation === this.workspaceGeneration) {
        // Interrupted transfers also expire on the server if cleanup cannot reach it.
        void post('/cancel', { uploadId }).catch(() => {});
      }
    }
    this.assertWorkspace(generation);
    if (res.ok) {
      // A committed import supersedes snapshots and GETs started before it.
      this.libraryRevision += 1;
      const cacheKeys = this.currentCacheKeys();
      this.repositoryRequest += 1;
      const snapshot = this.readRepository(cacheKeys.repository);
      if (snapshot?.etag) {
        this.writeRepository(cacheKeys.repository, { links: snapshot.links, total: snapshot.total });
      }
      this.removeCacheKey(cacheKeys.linksEtag);
      this.removeCacheKey(cacheKeys.statsEtag);
    }
    return res;
  }

  // Keep the boolean form for callers that only check the HTTP outcome.
  static async importLinks(links: LinkItem[], mode: 'merge' | 'replace'): Promise<boolean> {
    return (await this.requestImport(links, mode)).ok;
  }

  static async importLinksWithResult(links: LinkItem[], mode: 'merge' | 'replace', progress?: RestoreProgress): Promise<ImportLinksResult> {
    const generation = this.workspaceGeneration;
    const res = await this.requestImport(links, mode, progress);
    const result = await res.json().catch(() => null);
    this.assertWorkspace(generation);
    if (!res.ok) {
      const message = typeof result?.error === 'string' ? result.error : `Import failed (HTTP ${res.status}).`;
      throw new ApiHttpError(res.status, message);
    }
    if (result?.success !== true || result.count + result.skipped !== links.length || ![result.count, result.skipped, result.total].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    )) {
      throw new Error('The server did not confirm the restore counts. Check the repository before retrying.');
    }
    return result;
  }

  // =====================================
  // RSS Feed Subscriptions Client API
  // =====================================

  // List all subscribed feeds
  static async fetchRssFeeds(): Promise<RssFeed[]> {
    try {
      const res = await this.request('/api/rss/feeds');
      if (!res.ok) throw new Error('Failed to fetch feeds');
      const data = await res.json();
      return data.feeds || [];
    } catch (err) {
      if (this.isAuthenticationError(err)) throw err;
      console.warn('Feeds fetch error:', err);
      return [];
    }
  }

  // Subscribe to a new RSS feed
  static async subscribeRssFeed(feedInput: {
    url: string;
    siteUrl?: string;
    title?: string;
    description?: string;
    category?: string;
    defaultTags?: string[];
    autoAiExtract?: boolean;
    pollIntervalMinutes?: number;
    initialSync?: boolean;
  }): Promise<{ feed: RssFeed; newItemsCount: number }> {
    const res = await this.request('/api/rss/feeds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(feedInput),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to subscribe to feed');
    }
    return res.json();
  }

  // Update feed settings
  static async updateRssFeed(id: string, updates: Partial<RssFeed>): Promise<RssFeed> {
    const res = await this.request(`/api/rss/feeds/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to update feed');
    }
    const data = await res.json();
    return data.feed;
  }

  // Delete feed subscription
  static async deleteRssFeed(id: string, deleteAssociatedLinks = false): Promise<boolean> {
    const res = await this.request(`/api/rss/feeds/${encodeURIComponent(id)}?deleteAssociatedLinks=${deleteAssociatedLinks}`, {
      method: 'DELETE',
    });
    return res.ok;
  }

  // Auto-discover RSS feed from web URL
  static async discoverRssFeed(url: string): Promise<RssDiscoveryResult> {
    const res = await this.request('/api/rss/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Feed discovery failed');
    }
    return res.json();
  }

  // Sync single feed
  static async syncRssFeed(id: string): Promise<RssSyncResult> {
    const res = await this.request(`/api/rss/feeds/${encodeURIComponent(id)}/sync`, {
      method: 'POST',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Sync failed');
    }
    return res.json();
  }

  // Sync all enabled feeds
  static async syncAllRssFeeds(): Promise<RssSyncResult> {
    const res = await this.request('/api/rss/sync', {
      method: 'POST',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'All feeds sync failed');
    }
    return res.json();
  }

  // Fetch curated dev & engineering blogs catalog
  static async fetchRssCatalog(): Promise<Array<Omit<RssFeed, 'id' | 'createdAt' | 'updatedAt' | 'totalFetchedCount'> & { isSubscribed: boolean }>> {
    try {
      const res = await this.request('/api/rss/catalog');
      if (!res.ok) throw new Error('Failed to fetch catalog');
      const data = await res.json();
      return data.catalog || [];
    } catch (err) {
      if (this.isAuthenticationError(err)) throw err;
      return [];
    }
  }

  // Import feeds from OPML
  static async importOpml(opmlContent: string, initialSync = true): Promise<OpmlImportResult> {
    const res = await this.request('/api/rss/opml/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ opmlContent, initialSync }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'OPML import failed');
    }
    return res.json();
  }

  // Get OPML export download link
  static getOpmlExportUrl(): string {
    return '/api/rss/opml/export';
  }

  // --- Hybrid Search & Vector Embedding APIs ---

  // Perform Hybrid (FTS5 + Dense Vector + RRF) search
  static async searchHybrid(query: string, options: {
    category?: string;
    platform?: string;
    readStatus?: string;
    limit?: number;
    minScore?: number;
  } = {}): Promise<HybridSearchMatch[]> {
    try {
      const res = await this.request('/api/ai/search/hybrid', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, ...options }),
      });
      if (!res.ok) throw new Error('Hybrid search failed');
      const data = await res.json();
      return data.results || [];
    } catch (err) {
      if (this.isAuthenticationError(err)) throw err;
      console.warn('Hybrid search API error, falling back to local filter:', err);
      return [];
    }
  }

  // Trigger full vector embedding re-indexing
  static async reindexEmbeddings(): Promise<{ indexed: number; total: number }> {
    const res = await this.request('/api/ai/embeddings/reindex', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) throw new Error('Failed to trigger reindexing');
    return res.json();
  }

  /** Start indexing and return at once; poll getEmbeddingsStatus for progress. */
  static async startIndexing(): Promise<void> {
    const res = await this.request('/api/ai/embeddings/reindex', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ background: true }),
    });
    if (!res.ok) throw new ApiHttpError(res.status, 'Couldn’t start indexing.');
  }

  static async getAiSettings(): Promise<AiSettingsResponse> {
    return this.aiSettingsRequest('/api/settings/ai');
  }

  static async saveAiSettings(choice: AiSettingsChoice, revision: string): Promise<AiSettingsView> {
    return this.aiSettingsRequest('/api/settings/ai', 'PUT', { ...choice, revision });
  }

  /** Makes one small billed call per chosen model. */
  static async testAiSettings(choice: AiSettingsChoice): Promise<AiTestResult[]> {
    const { results } = await this.aiSettingsRequest<{ results: AiTestResult[] }>('/api/settings/ai/test', 'POST', choice);
    return results;
  }

  private static async aiSettingsRequest<T>(path: string, method = 'GET', body?: AiSettingsChoice & { revision?: string }): Promise<T> {
    const res = await this.request(path, body
      ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { method });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new ApiHttpError(res.status, err.error || `Request failed (HTTP ${res.status})`);
    }
    return res.json();
  }

  // Check vector embeddings index status
  static async getEmbeddingsStatus(): Promise<EmbeddingsStatusResponse> {
    const res = await this.request('/api/ai/embeddings/status');
    if (!res.ok) throw new Error('Failed to get embeddings status');
    return res.json();
  }

  // --- Offline Reader Mode APIs ---

  static isOfflineReadingEnabled(): boolean {
    try {
      return localStorage.getItem(CACHE_NAMESPACE_KEY) === LOCAL_WORKSPACE &&
        localStorage.getItem(OFFLINE_READING_KEY) === 'enabled';
    } catch {
      return false;
    }
  }

  static enableOfflineReading(session: SessionContext | null): boolean {
    if (!isLocalSession(session) || this.workspaceNamespace !== LOCAL_WORKSPACE) return false;
    try {
      if (localStorage.getItem(CACHE_NAMESPACE_KEY) !== LOCAL_WORKSPACE) return false;
      localStorage.setItem(OFFLINE_READING_KEY, 'enabled');
      return true;
    } catch {
      return false;
    }
  }

  static disableOfflineReading(): boolean {
    try {
      localStorage.removeItem(OFFLINE_READING_KEY);
      return true;
    } catch {
      return false;
    }
  }

  // Project only the article text. Offline reading never authenticates a user
  // or selects a workspace for API requests.
  static offlineArticles(): OfflineArticle[] {
    if (!this.isOfflineReadingEnabled()) return [];
    const repository = this.readRepository(this.namespacedKey(REPOSITORY_CACHE_KEY, LOCAL_WORKSPACE));
    return (repository?.links ?? []).flatMap(link => {
      const markdown = link?.readerSnapshot?.contentMarkdown;
      if (typeof link?.id !== 'string' || typeof markdown !== 'string' || !markdown.trim() || isLocalDraft(link)) return [];
      const title = typeof link.title === 'string' && link.title.trim() ? link.title : 'Untitled article';
      return [{ id: link.id, title, markdown }];
    });
  }

  static async fetchSavedReader(link: LinkItem, signal: AbortSignal): Promise<ReaderSnapshot> {
    const generation = this.workspaceGeneration;
    const res = await this.request(`/api/links/${encodeURIComponent(link.id)}/saved-reader`, { signal, cache: 'no-store' });
    if (!res.ok) throw new ApiHttpError(res.status, 'Could not load the saved article.');
    const data = await res.json();
    this.assertWorkspace(generation);
    signal.throwIfAborted();
    if (data?.id !== link.id || data.url !== link.url || data.readerVersion !== link.readerVersion ||
        (link.readerVersion === 'legacy' && data.updatedAt !== link.updatedAt)) {
      throw new ApiHttpError(409, 'The server did not return the requested saved article. Reload the library.');
    }
    if (typeof data.snapshot?.contentMarkdown !== 'string') throw new Error('Invalid saved article.');
    this.cacheReader(link, data.snapshot);
    return data.snapshot;
  }

  static cacheReader(link: LinkItem, snapshot: ReaderSnapshot): void {
    const keys = this.currentCacheKeys();
    const cached = this.readRepository(keys.repository);
    const key = cached ? keys.repository : keys.links;
    const links = cached?.links ?? this.readLinksFromKey(keys.links);
    const item = links.find(entry => sameReaderVersion(entry, link));
    if (key && item?.readerVersion && !isLocalDraft(item)) {
      item.readerSnapshot = snapshot;
      try {
        // This optional addition must never evict a prior copy or a device draft.
        localStorage.setItem(key, JSON.stringify(cached ?? links));
      } catch {
        console.warn('Browser storage cannot hold this saved article.');
      }
    }
  }

  // Get or extract offline reader mode article snapshot
  static async getReaderSnapshot(linkId: string): Promise<ReaderSnapshot> {
    const res = await this.request(`/api/links/${encodeURIComponent(linkId)}/reader`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Failed to fetch article content');
    }
    const data = await res.json();
    return data.snapshot;
  }

  // Force capture fresh offline reader snapshot
  static async captureReaderSnapshot(link: LinkItem): Promise<{ link: LinkItem; needsReload: boolean }> {
    return this.withWrite([link.id], async () => {
      const generation = this.workspaceGeneration;
      const res = await this.request(`/api/links/${encodeURIComponent(link.id)}/reader/snapshot`, { method: 'POST' });
      if (!res.ok) throw new ApiHttpError(res.status, 'Failed to capture snapshot');
      const { link: updated } = await res.json();
      this.assertWorkspace(generation);
      if (updated?.id !== link.id || updated.url !== link.url || typeof updated.updatedAt !== 'string' ||
          typeof updated.readerSnapshot?.contentMarkdown !== 'string') {
        throw new Error('The server did not confirm the saved article.');
      }
      updated.readerVersion ??= 'legacy';
      markServerBookmark(updated);
      const current = this.getLocalCache().find(item => item.id === link.id);
      // A listing can reach the cache before React renders it.
      const needsReload = !!current && !canAttachReader(current, link, updated);
      if (current && !needsReload) {
        const { readerSnapshot, ...metadata } = sameReaderVersion(current, updated)
          ? attachReader(current, link, updated)
          : updated;
        this.recordConfirmedWrite(link.id, metadata);
        this.cacheReader(metadata, readerSnapshot);
      } else {
        // A replacement or deletion supersedes this response. Never put the
        // previous bookmark back into the cache.
        this.libraryRevision += 1;
      }
      return { link: updated, needsReload };
    });
  }
  // Service tokens (multi-user mode, workspace owner sessions only)
  static async listServiceTokens(): Promise<ServiceToken[]> {
    const res = await this.request('/api/auth/tokens', { headers: { Accept: 'application/json' } });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new ApiHttpError(res.status, err.error || `Failed to load service tokens (HTTP ${res.status})`);
    }
    const data = await res.json();
    return data.tokens || [];
  }

  /** Returns the plaintext token exactly once; callers must not persist it. */
  static async createServiceToken(payload: {
    name: string;
    scopes: ServiceTokenScope[];
    expiresAt?: string;
  }): Promise<{ token: string; serviceToken: ServiceToken }> {
    const res = await this.request('/api/auth/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new ApiHttpError(res.status, err.error || `Failed to create service token (HTTP ${res.status})`);
    }
    return res.json();
  }

  static async revokeServiceToken(id: string): Promise<void> {
    const res = await this.request(`/api/auth/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new ApiHttpError(res.status, err.error || `Failed to revoke service token (HTTP ${res.status})`);
    }
  }
}
