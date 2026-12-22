import { DATA_DIR } from './dataDirectory';
import Database from 'better-sqlite3';
import { TERM_HASH_EMBEDDING_MODEL, termHashVector } from './termHash';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'path';
import fs from 'fs';
import { LinkItem, PlatformType, ReadStatus, SystemStats } from '../src/types';
import { PASSWORD_ISSUER } from './auth/password';

const DB_FILE = path.join(DATA_DIR, 'omnilink.db');
export class DuplicateRestoreUrlError extends Error {}
export const LOCAL_WORKSPACE_ID = 'local-default';
const AI_RESERVATION_TTL_MS = 5 * 60_000;

function reservationCutoff(now: Date): string {
  return new Date(now.getTime() - AI_RESERVATION_TTL_MS).toISOString();
}

export type WorkspaceRole = 'owner' | 'editor' | 'viewer';

export interface UserRecord {
  id: string;
  issuer: string;
  subject: string;
  email?: string;
  name?: string;
  createdAt: string;
  updatedAt: string;
}

export type PasswordSignupResult =
  | { ok: true; user: UserRecord; membership: WorkspaceMembershipRecord }
  | { ok: false; reason: 'email-taken' | 'signup-closed' };

export interface WorkspaceMembershipRecord {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: string;
}

export interface SessionRecord {
  id: string;
  userId: string;
  workspaceId: string;
  expiresAt: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface ServiceTokenRecord {
  id: string;
  userId: string;
  workspaceId: string;
  tokenPrefix: string;
  name: string;
  scopes: string[];
  expiresAt?: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface CreatedServiceToken extends ServiceTokenRecord {
  /** Raw token is returned exactly once and is never persisted. */
  token: string;
}

/**
 * How a provider attempt ended.
 *
 * | Status        | Usable result | Charged to the quota |
 * | ------------- | ------------- | -------------------- |
 * | completed     | yes           | yes                  |
 * | failed        | no            | no                   |
 * | failed_billed | no            | yes                  |
 *
 * failed_billed covers calls the provider probably billed anyway, such as a
 * timeout or a reply in the wrong format.
 */
export type AiAttemptStatus = 'completed' | 'failed' | 'failed_billed';

export interface AiUsageRecord {
  id: string;
  actorId: string;
  workspaceId: string;
  operation: string;
  model: string;
  source: string;
  requestId?: string;
  inputTokens: number;
  outputTokens: number;
  weightedUnits: number;
  status: AiAttemptStatus | 'reserved' | 'released';
  createdAt: string;
}

export interface OidcTransactionRecord {
  stateHash: string;
  nonce: string;
  codeVerifier: string;
  redirectAfter: string;
  expiresAt: string;
}

function parseStatsTags(raw: string | null): string[] {
  try {
    if (!raw) return [];
    const tags: unknown = JSON.parse(raw);
    return Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === 'string') : [];
  } catch {
    // Older imports can contain malformed JSON. The rest of the bookmark is usable.
    return [];
  }
}

export class OmniLinkDB {
  private db: Database.Database;

  constructor(private readonly dbPath: string = DB_FILE) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.initSchema();
    this.removeMislabelledHashEmbeddings();
  }

  /**
   * Before version 1, a failed Gemini embedding call stored the term-hash
   * fallback vector labelled as gemini-embedding-001. Search now trusts that
   * label, so delete those rows once; background indexing re-embeds them.
   * A row is mislabelled when its vector is exactly the term hash of its text.
   */
  private removeMislabelledHashEmbeddings() {
    this.db.transaction(() => {
      if ((this.db.pragma('user_version', { simple: true }) as number) >= 1) return;
      type Row = { link_id: string; vector: Buffer; text_chunk: string | null };
      const rows = this.db.prepare<[], Row>(
        "SELECT link_id, vector, text_chunk FROM embeddings WHERE model = 'gemini-embedding-001'",
      ).all();
      const remove = this.db.prepare('DELETE FROM embeddings WHERE link_id = ?');
      for (const row of rows) {
        const hash = termHashVector(row.text_chunk ?? '', row.vector.byteLength / 4);
        if (Buffer.from(hash.buffer).equals(row.vector)) remove.run(row.link_id);
      }
      this.db.pragma('user_version = 1');
    }).immediate();
  }

  private initSchema() {
    this.db.exec(`
      -- Tenant and identity primitives.  These tables are intentionally
      -- provider-neutral; authentication adapters resolve users into a
      -- workspace before repository services are called.
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        email TEXT,
        name TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (issuer, subject)
      );

      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workspace_memberships (
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, user_id),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_memberships_user ON workspace_memberships(user_id);
      CREATE INDEX IF NOT EXISTS idx_memberships_workspace ON workspace_memberships(workspace_id);

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

      CREATE TABLE IF NOT EXISTS oidc_transactions (
        state_hash TEXT PRIMARY KEY,
        nonce TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        redirect_after TEXT NOT NULL DEFAULT '/',
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_oidc_transactions_expiry ON oidc_transactions(expires_at);

      -- Built-in password provider. The user row carries the normalized email
      -- as its subject under PASSWORD_ISSUER; only the scrypt hash lives here.
      CREATE TABLE IF NOT EXISTS password_credentials (
        user_id TEXT PRIMARY KEY,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS service_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        name TEXT NOT NULL,
        scopes TEXT NOT NULL, -- JSON string array
        expires_at TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_service_tokens_workspace ON service_tokens(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_service_tokens_user ON service_tokens(user_id);
      CREATE INDEX IF NOT EXISTS idx_service_tokens_expiry ON service_tokens(expires_at);

      CREATE TABLE IF NOT EXISTS ai_usage (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        model TEXT NOT NULL,
        source TEXT NOT NULL,
        request_id TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        weighted_units REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'completed',
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_ai_usage_workspace_created ON ai_usage(workspace_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_ai_usage_actor_created ON ai_usage(actor_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_ai_usage_request ON ai_usage(request_id);

      INSERT OR IGNORE INTO workspaces (id, name, created_at, updated_at)
      VALUES ('local-default', 'Local workspace', datetime('now'), datetime('now'));

      -- App-wide choices made in the settings screen. Never holds secrets.
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS local_library_bootstrap (
        id INTEGER PRIMARY KEY CHECK (id = 1)
      );

      CREATE TABLE IF NOT EXISTS links (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL DEFAULT 'local-default',
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        author TEXT,
        platform TEXT NOT NULL,
        category TEXT NOT NULL,
        tags TEXT NOT NULL, -- JSON string array
        summary TEXT NOT NULL, -- JSON string object
        ai_summary TEXT, -- JSON string object
        thumbnail_url TEXT,
        favicon_url TEXT,
        notes TEXT,
        is_favorite INTEGER DEFAULT 0,
        is_archived INTEGER DEFAULT 0,
        read_status TEXT DEFAULT 'unread',
        reading_time_minutes INTEGER DEFAULT 3,
        ai_score INTEGER DEFAULT 85,
        feed_id TEXT,
        feed_title TEXT,
        is_rss_feed_item INTEGER DEFAULT 0,
        reader_snapshot TEXT, -- JSON string of offline article snapshot
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
      );

      -- FTS5 Full Text Search Virtual Table
      CREATE VIRTUAL TABLE IF NOT EXISTS links_fts USING fts5(
        id UNINDEXED,
        title,
        url,
        category,
        tags,
        notes,
        summary
      );

      -- Triggers for FTS Synchronization
      CREATE TRIGGER IF NOT EXISTS links_ai AFTER INSERT ON links BEGIN
        INSERT INTO links_fts(id, title, url, category, tags, notes, summary)
        VALUES (new.id, new.title, new.url, new.category, new.tags, new.notes, new.summary);
      END;

      CREATE TRIGGER IF NOT EXISTS links_ad AFTER DELETE ON links BEGIN
        DELETE FROM links_fts WHERE id = old.id;
      END;

      CREATE TRIGGER IF NOT EXISTS links_au AFTER UPDATE ON links BEGIN
        DELETE FROM links_fts WHERE id = old.id;
        INSERT INTO links_fts(id, title, url, category, tags, notes, summary)
        VALUES (new.id, new.title, new.url, new.category, new.tags, new.notes, new.summary);
      END;

      -- Dense Vector Embeddings Table
      CREATE TABLE IF NOT EXISTS embeddings (
        link_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL DEFAULT 'local-default',
        dimensions INTEGER NOT NULL,
        model TEXT NOT NULL,
        vector BLOB NOT NULL, -- Float32Array binary buffer
        text_chunk TEXT,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(link_id) REFERENCES links(id) ON DELETE CASCADE
      );
    `);

    // Safe column migrations for databases created before tenant ownership.
    // SQLite applies a constant DEFAULT to existing rows, which backfills all
    // legacy data into the single local workspace without a data rewrite.
    // HTTP and MCP can start together. Lock before checking for missing columns.
    this.db.transaction(() => {
      this.addColumnIfMissing('links', 'workspace_id TEXT NOT NULL DEFAULT \'local-default\'');
      this.addColumnIfMissing('links', 'reader_snapshot TEXT');
      this.addColumnIfMissing('links', 'reader_version TEXT');
      // Existing holds use their original creation time until the first renewal.
      this.addColumnIfMissing('ai_usage', 'renewed_at TEXT');
      this.addColumnIfMissing('embeddings', 'workspace_id TEXT NOT NULL DEFAULT \'local-default\'');
    }).immediate();
    this.removeLegacyGlobalUrlUniqueness();

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_links_workspace ON links(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_links_workspace_created ON links(workspace_id, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_links_workspace_url ON links(workspace_id, url);
      CREATE INDEX IF NOT EXISTS idx_links_url ON links(url);
      CREATE INDEX IF NOT EXISTS idx_links_category ON links(category);
      CREATE INDEX IF NOT EXISTS idx_links_platform ON links(platform);
      CREATE INDEX IF NOT EXISTS idx_links_read_status ON links(read_status);
      CREATE INDEX IF NOT EXISTS idx_links_favorite ON links(is_favorite);
      CREATE INDEX IF NOT EXISTS idx_links_archived ON links(is_archived);
      CREATE INDEX IF NOT EXISTS idx_links_created_at ON links(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_embeddings_workspace ON embeddings(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_embeddings_workspace_link ON embeddings(workspace_id, link_id);
      CREATE INDEX IF NOT EXISTS idx_ai_usage_pending ON ai_usage(workspace_id) WHERE status = 'reserved';
    `);
  }

  private addColumnIfMissing(table: string, definition: string): void {
    const columnName = definition.trim().split(/\s+/)[0];
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === columnName)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }

  /** Rebuild pre-tenant link tables whose inline `url UNIQUE` would couple workspaces. */
  private removeLegacyGlobalUrlUniqueness(): void {
    const indexes = this.db.prepare('PRAGMA index_list(links)').all() as Array<{ name: string; unique: number }>;
    const hasGlobalUrlUnique = indexes.some((index) => {
      if (!index.unique) return false;
      const columns = this.db.prepare(`PRAGMA index_info(${JSON.stringify(index.name)})`).all() as Array<{ name: string }>;
      return columns.length === 1 && columns[0].name === 'url';
    });
    if (!hasGlobalUrlUnique) return;

    this.db.pragma('foreign_keys = OFF');
    try {
      this.db.exec(`
        BEGIN IMMEDIATE;
        DROP TRIGGER IF EXISTS links_ai;
        DROP TRIGGER IF EXISTS links_ad;
        DROP TRIGGER IF EXISTS links_au;
        CREATE TABLE links_tenant_migration (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL DEFAULT 'local-default',
          url TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT, author TEXT, platform TEXT NOT NULL, category TEXT NOT NULL,
          tags TEXT NOT NULL, summary TEXT NOT NULL, ai_summary TEXT, thumbnail_url TEXT,
          favicon_url TEXT, notes TEXT, is_favorite INTEGER DEFAULT 0, is_archived INTEGER DEFAULT 0,
          read_status TEXT DEFAULT 'unread', reading_time_minutes INTEGER DEFAULT 3, ai_score INTEGER DEFAULT 85,
          feed_id TEXT, feed_title TEXT, is_rss_feed_item INTEGER DEFAULT 0, reader_snapshot TEXT, reader_version TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
        );
        INSERT INTO links_tenant_migration
          SELECT id, workspace_id, url, title, description, author, platform, category, tags, summary,
            ai_summary, thumbnail_url, favicon_url, notes, is_favorite, is_archived, read_status,
            reading_time_minutes, ai_score, feed_id, feed_title, is_rss_feed_item, reader_snapshot, reader_version,
            created_at, updated_at
          FROM links;
        DROP TABLE links;
        ALTER TABLE links_tenant_migration RENAME TO links;
        DELETE FROM links_fts;
        INSERT INTO links_fts(id, title, url, category, tags, notes, summary)
          SELECT id, title, url, category, tags, notes, summary FROM links;
        CREATE TRIGGER links_ai AFTER INSERT ON links BEGIN
          INSERT INTO links_fts(id, title, url, category, tags, notes, summary)
          VALUES (new.id, new.title, new.url, new.category, new.tags, new.notes, new.summary);
        END;
        CREATE TRIGGER links_ad AFTER DELETE ON links BEGIN DELETE FROM links_fts WHERE id = old.id; END;
        CREATE TRIGGER links_au AFTER UPDATE ON links BEGIN
          DELETE FROM links_fts WHERE id = old.id;
          INSERT INTO links_fts(id, title, url, category, tags, notes, summary)
          VALUES (new.id, new.title, new.url, new.category, new.tags, new.notes, new.summary);
        END;
        COMMIT;
      `);
    } catch (error) {
      if (this.db.inTransaction) this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.db.pragma('foreign_keys = ON');
    }

    // Safe FTS5 table migration & self-healing verification
    try {
      this.db.prepare('SELECT id, rank FROM links_fts WHERE links_fts MATCH ? LIMIT 1').all('test');
    } catch {
      console.warn('[DB] Migrating/rebuilding links_fts virtual table for optimal BM25 search...');
      try {
        this.db.exec(`
          DROP TRIGGER IF EXISTS links_ai;
          DROP TRIGGER IF EXISTS links_ad;
          DROP TRIGGER IF EXISTS links_au;
          DROP TABLE IF EXISTS links_fts;

          CREATE VIRTUAL TABLE links_fts USING fts5(
            id UNINDEXED,
            title,
            url,
            category,
            tags,
            notes,
            summary
          );

          CREATE TRIGGER links_ai AFTER INSERT ON links BEGIN
            INSERT INTO links_fts(id, title, url, category, tags, notes, summary)
            VALUES (new.id, new.title, new.url, new.category, new.tags, new.notes, new.summary);
          END;

          CREATE TRIGGER links_ad AFTER DELETE ON links BEGIN
            DELETE FROM links_fts WHERE id = old.id;
          END;

          CREATE TRIGGER links_au AFTER UPDATE ON links BEGIN
            DELETE FROM links_fts WHERE id = old.id;
            INSERT INTO links_fts(id, title, url, category, tags, notes, summary)
            VALUES (new.id, new.title, new.url, new.category, new.tags, new.notes, new.summary);
          END;

          INSERT INTO links_fts(id, title, url, category, tags, notes, summary)
          SELECT id, title, url, category, tags, notes, summary FROM links;
        `);
        console.log('[DB] links_fts virtual table rebuilt and synchronized successfully.');
      } catch (rebuildErr) {
        console.error('[DB] Failed to rebuild links_fts table:', rebuildErr);
      }
    }
  }

  private hashSecret(secret: string): string {
    return createHash('sha256').update(secret, 'utf8').digest('hex');
  }

  private mapSessionRow(row: any): SessionRecord {
    return {
      id: row.id,
      userId: row.user_id,
      workspaceId: row.workspace_id,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at || undefined,
      revokedAt: row.revoked_at || undefined,
    };
  }

  private mapServiceTokenRow(row: any): ServiceTokenRecord {
    let scopes: string[] = [];
    try {
      scopes = typeof row.scopes === 'string' ? JSON.parse(row.scopes) : row.scopes || [];
    } catch {
      scopes = [];
    }
    return {
      id: row.id,
      userId: row.user_id,
      workspaceId: row.workspace_id,
      tokenPrefix: row.token_prefix,
      name: row.name,
      scopes,
      expiresAt: row.expires_at || undefined,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at || undefined,
      revokedAt: row.revoked_at || undefined,
    };
  }

  // Row mapper
  private mapRowToLink(row: any): LinkItem {
    let tags: string[] = [];
    let summary: any = { tldr: '' };
    let aiSummary: any = undefined;
    let readerSnapshot: any = undefined;

    try {
      tags = typeof row.tags === 'string' ? JSON.parse(row.tags) : row.tags || [];
    } catch {
      tags = [];
    }

    try {
      summary = typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary || { tldr: '' };
    } catch {
      summary = { tldr: row.title || '' };
    }

    try {
      if (row.ai_summary) {
        aiSummary = typeof row.ai_summary === 'string' ? JSON.parse(row.ai_summary) : row.ai_summary;
      }
    } catch {
      aiSummary = undefined;
    }

    try {
      if (row.reader_snapshot) {
        readerSnapshot = typeof row.reader_snapshot === 'string' ? JSON.parse(row.reader_snapshot) : row.reader_snapshot;
      }
    } catch {
      readerSnapshot = undefined;
    }

    return {
      id: row.id,
      url: row.url,
      title: row.title,
      description: row.description || undefined,
      author: row.author || undefined,
      platform: row.platform as PlatformType,
      category: row.category,
      tags,
      summary,
      aiSummary,
      thumbnailUrl: row.thumbnail_url || undefined,
      faviconUrl: row.favicon_url || undefined,
      notes: row.notes || undefined,
      isFavorite: Boolean(row.is_favorite),
      isArchived: Boolean(row.is_archived),
      readStatus: (row.read_status || 'unread') as ReadStatus,
      readingTimeMinutes: row.reading_time_minutes !== null ? Number(row.reading_time_minutes) : 3,
      aiScore: row.ai_score !== null ? Number(row.ai_score) : 85,
      feedId: row.feed_id || undefined,
      feedTitle: row.feed_title || undefined,
      isRssFeedItem: Boolean(row.is_rss_feed_item),
      ...(row.saved_version ? { readerVersion: row.saved_version } : {}),
      readerSnapshot,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // Map LinkItem to DB parameter object
  private mapLinkToRow(link: LinkItem, workspaceId: string = LOCAL_WORKSPACE_ID, priorVersion?: string) {
    return {
      id: link.id,
      workspace_id: workspaceId,
      url: link.url,
      title: link.title,
      description: link.description || null,
      author: link.author || null,
      platform: link.platform,
      category: link.category,
      tags: JSON.stringify(link.tags || []),
      summary: JSON.stringify(link.summary || { tldr: link.title }),
      ai_summary: link.aiSummary ? JSON.stringify(link.aiSummary) : null,
      thumbnail_url: link.thumbnailUrl || null,
      favicon_url: link.faviconUrl || null,
      notes: link.notes || null,
      is_favorite: link.isFavorite ? 1 : 0,
      is_archived: link.isArchived ? 1 : 0,
      read_status: link.readStatus || 'unread',
      reading_time_minutes: link.readingTimeMinutes ?? 3,
      ai_score: link.aiScore ?? 85,
      feed_id: link.feedId || null,
      feed_title: link.feedTitle || null,
      is_rss_feed_item: link.isRssFeedItem ? 1 : 0,
      reader_snapshot: link.readerSnapshot ? JSON.stringify(link.readerSnapshot) : null,
      // Imported IDs and timestamps can be reused. Never trust an imported cache key.
      reader_version: link.readerSnapshot ? priorVersion ?? randomBytes(9).toString('base64url') : null,
      created_at: link.createdAt || new Date().toISOString(),
      updated_at: link.updatedAt || new Date().toISOString(),
    };
  }

  // Count total links
  count(workspaceId: string = LOCAL_WORKSPACE_ID): number {
    const row = this.db.prepare('SELECT COUNT(*) as count FROM links WHERE workspace_id = ?').get(workspaceId) as { count: number };
    return row.count;
  }

  getChangeVersion(): string {
    // SQLite tracks this connection's writes and other connections' commits separately.
    const row = this.db.prepare('SELECT total_changes() AS local_changes, data_version FROM pragma_data_version')
      .get() as { local_changes: number; data_version: number };
    return `${row.local_changes}:${row.data_version}`;
  }

  // Count unread links
  getUnreadCount(workspaceId: string = LOCAL_WORKSPACE_ID): number {
    const row = this.db.prepare("SELECT COUNT(*) as count FROM links WHERE workspace_id = ? AND read_status = 'unread' AND is_archived = 0").get(workspaceId) as { count: number };
    return row.count;
  }

  // Count currently reading links
  getReadingCount(workspaceId: string = LOCAL_WORKSPACE_ID): number {
    const row = this.db.prepare("SELECT COUNT(*) as count FROM links WHERE workspace_id = ? AND read_status = 'reading' AND is_archived = 0").get(workspaceId) as { count: number };
    return row.count;
  }

  // Count reviewed / read links
  getReadCount(workspaceId: string = LOCAL_WORKSPACE_ID): number {
    const row = this.db.prepare("SELECT COUNT(*) as count FROM links WHERE workspace_id = ? AND read_status = 'read' AND is_archived = 0").get(workspaceId) as { count: number };
    return row.count;
  }

  getFeedCounts(workspaceId: string) {
    type Counts = { feedId: string; repoItemsCount: number; unreadCount: number };
    const rows = this.db.prepare<[string], Counts>(`
      SELECT feed_id AS feedId, COUNT(*) AS repoItemsCount,
             SUM(CASE WHEN read_status = 'unread' AND is_archived = 0 THEN 1 ELSE 0 END) AS unreadCount
      FROM links WHERE workspace_id = ? AND feed_id IS NOT NULL GROUP BY feed_id
    `).all(workspaceId);
    return new Map(rows.map(({ feedId, ...counts }) => [feedId, counts]));
  }

  // Get all links (ordered by created_at DESC)
  getAllLinks(workspaceId: string = LOCAL_WORKSPACE_ID): LinkItem[] {
    return Array.from(this.iterateLinks(workspaceId));
  }

  *iterateLinks(workspaceId: string): Generator<LinkItem> {
    const rows = this.db.prepare('SELECT * FROM links WHERE workspace_id = ? ORDER BY created_at DESC');
    for (const row of rows.iterate(workspaceId)) yield this.mapRowToLink(row);
  }

  // Project the article's presence in SQLite so listing bookmarks never
  // materializes or parses the saved Markdown and HTML.
  getLibraryLinks(workspaceId: string): LinkItem[] {
    const rows = this.db.prepare(`
      SELECT id, url, title, description, author, platform, category, tags,
             summary, ai_summary, thumbnail_url, favicon_url, notes,
             is_favorite, is_archived, read_status, reading_time_minutes, ai_score,
             feed_id, feed_title, is_rss_feed_item, created_at, updated_at,
             CASE WHEN reader_snapshot IS NOT NULL THEN COALESCE(reader_version, 'legacy') END AS saved_version
      FROM links WHERE workspace_id = ? ORDER BY created_at DESC
    `).all(workspaceId);
    return rows.map(row => this.mapRowToLink(row));
  }

  // Get filtered links with optional criteria
  getFilteredLinks(options: {
    readStatus?: string;
    category?: string;
    platform?: string;
    tag?: string;
    onlyFavorites?: boolean;
    includeArchived?: boolean;
    limit?: number;
  } = {}, workspaceId: string = LOCAL_WORKSPACE_ID): LinkItem[] {
    const { readStatus, category, platform, tag, onlyFavorites, includeArchived, limit = 50 } = options;
    const conditions: string[] = ['workspace_id = ?'];
    const params: any[] = [workspaceId];

    if (!includeArchived) {
      conditions.push('is_archived = 0');
    }
    if (onlyFavorites) {
      conditions.push('is_favorite = 1');
    }
    if (readStatus && readStatus !== 'all') {
      conditions.push('read_status = ?');
      params.push(readStatus);
    }
    if (category && category !== 'all') {
      conditions.push('category = ?');
      params.push(category);
    }
    if (platform && platform !== 'all') {
      conditions.push('platform = ?');
      params.push(platform);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `SELECT * FROM links ${whereClause} ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params);
    let items = rows.map((r) => this.mapRowToLink(r));

    if (tag && tag !== 'all') {
      items = items.filter((item) => (item.tags || []).includes(tag));
    }

    return items;
  }

  // Get single link by ID
  getLinkById(id: string, workspaceId: string = LOCAL_WORKSPACE_ID): LinkItem | null {
    const row = this.db.prepare(`
      SELECT *, CASE WHEN reader_snapshot IS NOT NULL THEN COALESCE(reader_version, 'legacy') END AS saved_version
      FROM links WHERE id = ? AND workspace_id = ?
    `).get(id, workspaceId);
    if (!row) return null;
    return this.mapRowToLink(row);
  }

  // Get single link by URL
  getLinkByUrl(url: string, workspaceId: string = LOCAL_WORKSPACE_ID): LinkItem | null {
    const row = this.db.prepare('SELECT * FROM links WHERE url = ? AND workspace_id = ?').get(url, workspaceId);
    if (!row) return null;
    return this.mapRowToLink(row);
  }

  private prepareLinkInsert(ignoreConflicts = false) {
    return this.db.prepare(`
      INSERT ${ignoreConflicts ? 'OR IGNORE' : ''} INTO links (
        id, workspace_id, url, title, description, author, platform, category, tags,
        summary, ai_summary, thumbnail_url, favicon_url, notes,
        is_favorite, is_archived, read_status, reading_time_minutes, ai_score,
        feed_id, feed_title, is_rss_feed_item, reader_snapshot, reader_version, created_at, updated_at
      ) VALUES (
        @id, @workspace_id, @url, @title, @description, @author, @platform, @category, @tags,
        @summary, @ai_summary, @thumbnail_url, @favicon_url, @notes,
        @is_favorite, @is_archived, @read_status, @reading_time_minutes, @ai_score,
        @feed_id, @feed_title, @is_rss_feed_item, @reader_snapshot, @reader_version, @created_at, @updated_at
      )
    `);
  }

  // Insert a single link
  insertLink(link: LinkItem, workspaceId: string = LOCAL_WORKSPACE_ID): LinkItem {
    this.prepareLinkInsert().run(this.mapLinkToRow(link, workspaceId));
    return link;
  }

  // Update a single link
  updateLink(id: string, updates: Partial<LinkItem>, workspaceId: string = LOCAL_WORKSPACE_ID, expectedUrl?: string): LinkItem | null {
    const existing = this.getLinkById(id, workspaceId);
    if (!existing) return null;

    const merged: LinkItem = {
      ...existing,
      // An older field for the same text, which would outlive a new summary.
      ...(updates.summary ? { aiSummary: undefined } : {}),
      ...updates,
      updatedAt: new Date().toISOString(),
    };

    const params = this.mapLinkToRow(merged, workspaceId,
      merged.readerSnapshot === existing.readerSnapshot ? existing.readerVersion : undefined);
    if (params.reader_version) merged.readerVersion = params.reader_version;
    else delete merged.readerVersion;
    const stmt = this.db.prepare(`
      UPDATE links SET
        workspace_id = @workspace_id,
        url = @url,
        title = @title,
        description = @description,
        author = @author,
        platform = @platform,
        category = @category,
        tags = @tags,
        summary = @summary,
        ai_summary = @ai_summary,
        thumbnail_url = @thumbnail_url,
        favicon_url = @favicon_url,
        notes = @notes,
        is_favorite = @is_favorite,
        is_archived = @is_archived,
        read_status = @read_status,
        reading_time_minutes = @reading_time_minutes,
        ai_score = @ai_score,
        feed_id = @feed_id,
        feed_title = @feed_title,
        is_rss_feed_item = @is_rss_feed_item,
        reader_snapshot = @reader_snapshot,
        reader_version = @reader_version,
        updated_at = @updated_at
      WHERE id = @id AND workspace_id = @workspace_id AND (@expected_url IS NULL OR url = @expected_url)
    `);
    const { changes } = stmt.run({ ...params, expected_url: expectedUrl ?? null });
    return changes ? merged : null;
  }

  // Delete a single link
  deleteLink(id: string, workspaceId: string = LOCAL_WORKSPACE_ID): boolean {
    const info = this.db.prepare('DELETE FROM links WHERE id = ? AND workspace_id = ?').run(id, workspaceId);
    return info.changes > 0;
  }

  // Bulk Insert
  bulkInsert(links: LinkItem[], workspaceId: string = LOCAL_WORKSPACE_ID): number {
    const insertStmt = this.prepareLinkInsert(true);

    const insertMany = this.db.transaction((items: LinkItem[]) => {
      let count = 0;
      for (const item of items) {
        const info = insertStmt.run(this.mapLinkToRow(item, workspaceId));
        count += info.changes;
      }
      return count;
    });

    return insertMany(links);
  }

  importLinks(links: LinkItem[], mode: 'merge' | 'replace', workspaceId: string): { count: number; skipped: number; total: number } {
    const incomingIds = new Set(links.map((link) => link.id));
    return this.importRecords(links, mode, workspaceId, id => incomingIds.has(id));
  }

  importRecords(
    links: Iterable<LinkItem>,
    mode: 'merge' | 'replace',
    workspaceId: string,
    hasIncomingId: (id: string) => boolean,
  ) {
    const restore = this.db.transaction(() => {
      if (mode === 'replace') {
        this.db.prepare('DELETE FROM links WHERE workspace_id = ?').run(workspaceId);
      }

      const hasUrl = this.db.prepare('SELECT 1 FROM links WHERE workspace_id = ? AND url = ?');
      const hasId = this.db.prepare('SELECT 1 FROM links WHERE id = ?');
      const insert = this.prepareLinkInsert();
      let count = 0;
      let skipped = 0;

      for (const link of links) {
        if (hasUrl.get(workspaceId, link.url)) {
          if (mode === 'replace') throw new DuplicateRestoreUrlError('Replacement links contain duplicate URLs.');
          skipped++;
          continue;
        }

        let id = link.id;
        if (hasId.get(id)) {
          do {
            id = randomUUID();
          } while (hasIncomingId(id) || hasId.get(id));
        }

        insert.run(this.mapLinkToRow({ ...link, id }, workspaceId));
        count++;
      }

      if (workspaceId === LOCAL_WORKSPACE_ID) this.markLocalLibraryBootstrapped();
      return { count, skipped, total: this.count(workspaceId) };
    });

    return restore.immediate();
  }

  // Batch mark read/status
  batchUpdate(ids: string[], updates: Partial<LinkItem>, workspaceId: string = LOCAL_WORKSPACE_ID): number {
    if (!ids || ids.length === 0) return 0;
    const now = new Date().toISOString();
    let updatedCount = 0;

    const tx = this.db.transaction(() => {
      for (const id of ids) {
        const item = this.getLinkById(id, workspaceId);
        if (item) {
          this.updateLink(id, updates, workspaceId);
          updatedCount++;
        }
      }
    });

    tx();
    return updatedCount;
  }

  // Batch delete
  batchDelete(ids: string[], workspaceId: string = LOCAL_WORKSPACE_ID): number {
    if (!ids || ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(',');
    const stmt = this.db.prepare(`DELETE FROM links WHERE workspace_id = ? AND id IN (${placeholders})`);
    const info = stmt.run(workspaceId, ...ids);
    return info.changes;
  }

  // Search FTS5 (Lexical BM25 ranking)
  searchFts(query: string, limit: number = 20, workspaceId: string = LOCAL_WORKSPACE_ID): Array<{ id: string; rank: number }> {
    if (!query || !query.trim()) return [];
    const cleanQuery = query
      .trim()
      .replace(/[^\w\s-]/g, '')
      .split(/\s+/)
      .filter(Boolean)
      .map((term) => `"${term}"*`)
      .join(' OR ');

    if (!cleanQuery) return [];

    try {
      const stmt = this.db.prepare(`
        SELECT links_fts.id, rank
        FROM links_fts
        INNER JOIN links ON links.id = links_fts.id
        WHERE links_fts MATCH ?
          AND links.workspace_id = ?
        ORDER BY rank
        LIMIT ?
      `);
      const rows = stmt.all(cleanQuery, workspaceId, limit) as Array<{ id: string; rank: number }>;
      return rows;
    } catch (err) {
      console.warn('FTS search fallback query error:', err);
      // Fallback LIKE query
      const likeQuery = `%${query.trim()}%`;
      const fallbackStmt = this.db.prepare(`
        SELECT id, -1.0 as rank
        FROM links
        WHERE workspace_id = ? AND (title LIKE ? OR url LIKE ? OR notes LIKE ? OR tags LIKE ?)
        LIMIT ?
      `);
      return fallbackStmt.all(workspaceId, likeQuery, likeQuery, likeQuery, likeQuery, limit) as Array<{ id: string; rank: number }>;
    }
  }

  // Vector Embedding Storage
  storeEmbedding(linkId: string, vector: number[], model: string, textChunk: string = '', workspaceId: string = LOCAL_WORKSPACE_ID, expectedUrl?: string): void {
    const float32 = new Float32Array(vector);
    const buffer = Buffer.from(float32.buffer, float32.byteOffset, float32.byteLength);

    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO embeddings (link_id, workspace_id, dimensions, model, vector, text_chunk, updated_at)
      SELECT id, workspace_id, @dimensions, @model, @vector, @text_chunk, @updated_at
      FROM links
      WHERE id = @link_id AND workspace_id = @workspace_id AND (@expected_url IS NULL OR url = @expected_url)
    `);
    const { changes } = stmt.run({
      link_id: linkId,
      workspace_id: workspaceId,
      expected_url: expectedUrl ?? null,
      dimensions: vector.length,
      model,
      vector: buffer,
      text_chunk: textChunk,
      updated_at: new Date().toISOString(),
    });
    if (changes === 0 && expectedUrl === undefined) {
      throw new Error(`Cannot store embedding for link outside workspace: ${workspaceId}`);
    }
  }

  // Get single vector embedding
  getEmbedding(linkId: string, workspaceId: string = LOCAL_WORKSPACE_ID): { linkId: string; dimensions: number; vector: Float32Array; model: string; textChunk?: string } | null {
    const row = this.db.prepare('SELECT * FROM embeddings WHERE link_id = ? AND workspace_id = ?').get(linkId, workspaceId) as any;
    if (!row) return null;

    const buf = row.vector as Buffer;
    const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const float32 = new Float32Array(arrayBuffer);

    return {
      linkId: row.link_id,
      dimensions: row.dimensions,
      vector: float32,
      model: row.model,
      textChunk: row.text_chunk || undefined,
    };
  }

  // Get one model's embeddings for a semantic vector scan. The model is
  // required: vectors from different models must never be scored together.
  getAllEmbeddings(workspaceId: string, model: string): Array<{ linkId: string; vector: Float32Array; model: string }> {
    const rows = this.db.prepare('SELECT link_id, vector, model FROM embeddings WHERE workspace_id = ? AND model = ?').all(workspaceId, model) as any[];
    return rows.map((r) => {
      const buf = r.vector as Buffer;
      const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      return {
        linkId: r.link_id,
        vector: new Float32Array(arrayBuffer),
        model: r.model,
      };
    });
  }

  // Get link IDs with no embedding, or (when model is given) none from that model.
  // Exception: when the active model is the term-hash fallback, a stored
  // neural vector is kept. A missing key should not cost a full paid
  // re-index when it returns, and full-text search already covers keywords.
  getUnindexedLinkIds(workspaceId: string = LOCAL_WORKSPACE_ID, model?: string): string[] {
    const rows = this.db.prepare(`
      SELECT l.id
      FROM links l
      LEFT JOIN embeddings e ON l.id = e.link_id
      WHERE l.workspace_id = @workspace_id
        AND (e.link_id IS NULL OR (
          @model IS NOT NULL AND e.model <> @model AND @model <> @term_hash
        ))
      ORDER BY l.created_at DESC
    `).all({ workspace_id: workspaceId, model: model ?? null, term_hash: TERM_HASH_EMBEDDING_MODEL }) as Array<{ id: string }>;

    return rows.map((r) => r.id);
  }

  getStats(workspaceId: string = LOCAL_WORKSPACE_ID): SystemStats {
    type StatsRow = {
      platform: string;
      category: string;
      tags: string | null;
      read_status: string | null;
      is_favorite: number;
      is_archived: number;
    };
    // Preserve the list's order for tied counts without reading article bodies.
    const rows = this.db.prepare<[string], StatsRow>(`
      SELECT platform, category, tags, read_status, is_favorite, is_archived
      FROM links WHERE workspace_id = ? ORDER BY created_at DESC
    `).iterate(workspaceId);

    const platformCounts: Record<string, number> = Object.create(null);
    const categoriesBreakdown: Record<string, number> = Object.create(null);
    const tagCounts: Record<string, number> = Object.create(null);
    let totalLinks = 0;
    let unreadCount = 0;
    let favoritesCount = 0;
    let archivedCount = 0;
    for (const row of rows) {
      totalLinks++;
      if (!row.read_status || row.read_status === 'unread') unreadCount++;
      if (row.is_favorite) favoritesCount++;
      if (row.is_archived) archivedCount++;
      platformCounts[row.platform] = (platformCounts[row.platform] ?? 0) + 1;
      categoriesBreakdown[row.category] = (categoriesBreakdown[row.category] ?? 0) + 1;
      for (const tag of parseStatsTags(row.tags)) tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
    }

    return {
      totalLinks, unreadCount, favoritesCount, archivedCount,
      platformCounts, platformBreakdown: platformCounts, categoriesBreakdown,
      topCategories: Object.entries(categoriesBreakdown)
        .map(([category, count]) => ({ category, count }))
        .sort((a, b) => b.count - a.count),
      topTags: Object.entries(tagCounts)
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 15),
    };
  }

  private markLocalLibraryBootstrapped(): void {
    this.db.prepare('INSERT OR IGNORE INTO local_library_bootstrap (id) VALUES (1)').run();
  }

  private readLegacyLocalLinks(): LinkItem[] | undefined {
    const filename = path.join(path.dirname(this.dbPath), 'repository.json');
    let raw: string;
    try {
      raw = fs.readFileSync(filename, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error('Could not read repository.json for local library migration.', { cause: error });
    }

    try {
      const links: unknown = JSON.parse(raw);
      if (!Array.isArray(links) || links.some((link) =>
        !link || typeof link.id !== 'string' || !link.id || typeof link.url !== 'string' || !link.url
        || typeof link.title !== 'string' || typeof link.platform !== 'string' || typeof link.category !== 'string'
      )) {
        throw new Error('Expected an array of legacy bookmarks.');
      }
      return links;
    } catch (error) {
      throw new Error('Invalid repository.json for local library migration.', { cause: error });
    }
  }

  migrateIfNeeded(seedLinks: LinkItem[] = []): void {
    const bootstrap = this.db.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM local_library_bootstrap WHERE id = 1').get()) return;

      const hasLocalLinks = this.db.prepare('SELECT 1 FROM links WHERE workspace_id = ? LIMIT 1');
      if (hasLocalLinks.get(LOCAL_WORKSPACE_ID)) {
        this.markLocalLibraryBootstrapped();
        return;
      }

      // An empty legacy backup represents an empty library.
      const links = this.readLegacyLocalLinks() ?? seedLinks;
      this.importLinks(links, 'merge', LOCAL_WORKSPACE_ID);
    });
    bootstrap.immediate();
  }

  // Export entire DB to JSON for backups or sync
  exportToJson(workspaceId: string = LOCAL_WORKSPACE_ID): LinkItem[] {
    return this.getAllLinks(workspaceId);
  }

  /** Ensure an application-resolved workspace exists before writing tenant rows. */
  ensureWorkspace(workspaceId: string, name: string = workspaceId): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO workspaces (id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at
    `).run(workspaceId, name, now, now);
  }

  upsertUser(input: { id: string; issuer: string; subject: string; email?: string; name?: string }): UserRecord {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO users (id, issuer, subject, email, name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(issuer, subject) DO UPDATE SET
        email = excluded.email,
        name = excluded.name,
        updated_at = excluded.updated_at
    `).run(input.id, input.issuer, input.subject, input.email || null, input.name || null, now, now);
    const row = this.db.prepare('SELECT * FROM users WHERE issuer = ? AND subject = ?').get(input.issuer, input.subject) as any;
    return {
      id: row.id,
      issuer: row.issuer,
      subject: row.subject,
      email: row.email || undefined,
      name: row.name || undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  upsertWorkspaceMembership(userId: string, workspaceId: string, role: WorkspaceRole): WorkspaceMembershipRecord {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = excluded.role
    `).run(workspaceId, userId, role, now);
    const row = this.db.prepare('SELECT * FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?').get(workspaceId, userId) as any;
    return { workspaceId: row.workspace_id, userId: row.user_id, role: row.role, createdAt: row.created_at };
  }

  getWorkspaceMembership(userId: string, workspaceId: string): WorkspaceMembershipRecord | null {
    const row = this.db.prepare('SELECT * FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?').get(workspaceId, userId) as any;
    return row ? { workspaceId: row.workspace_id, userId: row.user_id, role: row.role, createdAt: row.created_at } : null;
  }

  /** Resolve an OIDC identity and create its personal workspace atomically. */
  upsertOidcUser(input: { issuer: string; subject: string; email?: string; name?: string }): {
    user: UserRecord;
    membership: WorkspaceMembershipRecord;
  } {
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT * FROM users WHERE issuer = ? AND subject = ?').get(input.issuer, input.subject) as any;
    const userId = existing?.id || `usr_${createHash('sha256').update(`${input.issuer}\0${input.subject}`).digest('hex').slice(0, 32)}`;
    const workspaceId = `ws_${createHash('sha256').update(userId).digest('hex').slice(0, 32)}`;
    const displayName = input.name?.trim() || input.email?.trim() || 'Personal workspace';
    const tx = this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO users (id, issuer, subject, email, name, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(issuer, subject) DO UPDATE SET
          email = excluded.email, name = excluded.name, updated_at = excluded.updated_at
      `).run(userId, input.issuer, input.subject, input.email || null, input.name || null, now, now);
      this.db.prepare(`
        INSERT OR IGNORE INTO workspaces (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)
      `).run(workspaceId, `${displayName}'s workspace`, now, now);
      this.db.prepare(`
        INSERT OR IGNORE INTO workspace_memberships (workspace_id, user_id, role, created_at)
        VALUES (?, ?, 'owner', ?)
      `).run(workspaceId, userId, now);
    });
    tx();
    const userRow = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as any;
    return {
      user: {
        id: userRow.id,
        issuer: userRow.issuer,
        subject: userRow.subject,
        email: userRow.email || undefined,
        name: userRow.name || undefined,
        createdAt: userRow.created_at,
        updatedAt: userRow.updated_at,
      },
      membership: { workspaceId, userId, role: 'owner', createdAt: now },
    };
  }

  getMembership(userId: string, workspaceId: string): WorkspaceMembershipRecord | null {
    const row = this.db.prepare(`
      SELECT workspace_id, user_id, role, created_at
      FROM workspace_memberships WHERE user_id = ? AND workspace_id = ?
    `).get(userId, workspaceId) as any;
    return row ? { workspaceId: row.workspace_id, userId: row.user_id, role: row.role, createdAt: row.created_at } : null;
  }

  countPasswordUsers(): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM password_credentials c JOIN users u ON u.id = c.user_id WHERE u.issuer = ?
    `).get(PASSWORD_ISSUER) as { count: number };
    return row.count;
  }

  /**
   * Create a password user with a personal workspace. The first-user check and
   * insert share one transaction so two concurrent sign-ups cannot both win.
   */
  createPasswordUser(input: { email: string; name?: string; passwordHash: string; firstUserOnly: boolean }): PasswordSignupResult {
    const tx = this.db.transaction((): PasswordSignupResult => {
      if (input.firstUserOnly && this.countPasswordUsers() > 0) return { ok: false, reason: 'signup-closed' };
      const existing = this.db.prepare('SELECT id FROM users WHERE issuer = ? AND subject = ?').get(PASSWORD_ISSUER, input.email);
      if (existing) return { ok: false, reason: 'email-taken' };
      const identity = this.upsertOidcUser({ issuer: PASSWORD_ISSUER, subject: input.email, email: input.email, name: input.name });
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO password_credentials (user_id, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?)
      `).run(identity.user.id, input.passwordHash, now, now);
      return { ok: true, ...identity };
    });
    return tx.immediate();
  }

  /** Look up the stored hash and owned workspace for a normalized email. */
  getPasswordCredential(email: string): { userId: string; workspaceId: string; passwordHash: string } | null {
    const row = this.db.prepare(`
      SELECT u.id AS user_id, c.password_hash, m.workspace_id
      FROM users u
      JOIN password_credentials c ON c.user_id = u.id
      JOIN workspace_memberships m ON m.user_id = u.id AND m.role = 'owner'
      WHERE u.issuer = ? AND u.subject = ?
      ORDER BY m.created_at ASC
      LIMIT 1
    `).get(PASSWORD_ISSUER, email) as any;
    return row ? { userId: row.user_id, workspaceId: row.workspace_id, passwordHash: row.password_hash } : null;
  }

  createOidcTransaction(input: { state: string; nonce: string; codeVerifier: string; redirectAfter?: string; expiresAt: string }): void {
    const stateHash = this.hashSecret(input.state);
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM oidc_transactions WHERE expires_at <= ?').run(now);
      // Bound unauthenticated login fan-out so repeated /auth/login requests
      // cannot grow the transaction table without limit.
      this.db.prepare(`
        DELETE FROM oidc_transactions WHERE state_hash IN (
          SELECT state_hash FROM oidc_transactions ORDER BY created_at ASC LIMIT 1
        ) AND (SELECT COUNT(*) FROM oidc_transactions) >= 1000
      `).run();
      this.db.prepare(`
        INSERT INTO oidc_transactions (state_hash, nonce, code_verifier, redirect_after, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(stateHash, input.nonce, input.codeVerifier, input.redirectAfter || '/', input.expiresAt, now);
    });
    tx();
  }

  consumeOidcTransaction(state: string): OidcTransactionRecord | null {
    if (!state) return null;
    const stateHash = this.hashSecret(state);
    const tx = this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM oidc_transactions WHERE state_hash = ? AND expires_at > ?').get(stateHash, new Date().toISOString()) as any;
      this.db.prepare('DELETE FROM oidc_transactions WHERE state_hash = ?').run(stateHash);
      return row;
    });
    const row = tx();
    return row ? {
      stateHash: row.state_hash,
      nonce: row.nonce,
      codeVerifier: row.code_verifier,
      redirectAfter: row.redirect_after,
      expiresAt: row.expires_at,
    } : null;
  }

  /**
   * Persist a server-side session. Callers pass the opaque cookie value; only
   * its SHA-256 digest is stored so a database disclosure cannot replay it.
   */
  createSession(input: {
    sessionId?: string;
    userId: string;
    workspaceId: string;
    expiresAt: string;
  }): { sessionId: string; record: SessionRecord } {
    const sessionId = input.sessionId || randomBytes(32).toString('base64url');
    if (sessionId.length < 32) throw new Error('Session ID must contain at least 32 characters');
    const now = new Date().toISOString();
    const id = this.hashSecret(sessionId);
    this.db.prepare(`
      INSERT INTO sessions (id, user_id, workspace_id, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, input.userId, input.workspaceId, input.expiresAt, now);
    return {
      sessionId,
      record: {
        id,
        userId: input.userId,
        workspaceId: input.workspaceId,
        expiresAt: input.expiresAt,
        createdAt: now,
      },
    };
  }

  /** Resolve a session only while it is active and unexpired. */
  getSession(sessionId: string, workspaceId?: string): SessionRecord | null {
    if (!sessionId) return null;
    const query = workspaceId
      ? 'SELECT * FROM sessions WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL AND expires_at > ?'
      : 'SELECT * FROM sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ?';
    const row = workspaceId
      ? this.db.prepare(query).get(this.hashSecret(sessionId), workspaceId, new Date().toISOString())
      : this.db.prepare(query).get(this.hashSecret(sessionId), new Date().toISOString());
    return row ? this.mapSessionRow(row) : null;
  }

  touchSession(sessionId: string, workspaceId?: string): boolean {
    if (!sessionId) return false;
    const now = new Date().toISOString();
    const query = workspaceId
      ? 'UPDATE sessions SET last_used_at = ? WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL AND expires_at > ?'
      : 'UPDATE sessions SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL AND expires_at > ?';
    const info = workspaceId
      ? this.db.prepare(query).run(now, this.hashSecret(sessionId), workspaceId, now)
      : this.db.prepare(query).run(now, this.hashSecret(sessionId), now);
    return info.changes > 0;
  }

  revokeSession(sessionId: string, workspaceId?: string): boolean {
    if (!sessionId) return false;
    const query = workspaceId
      ? 'UPDATE sessions SET revoked_at = ? WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL'
      : 'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL';
    const now = new Date().toISOString();
    const info = workspaceId
      ? this.db.prepare(query).run(now, this.hashSecret(sessionId), workspaceId)
      : this.db.prepare(query).run(now, this.hashSecret(sessionId));
    return info.changes > 0;
  }

  /**
   * Create a revocable workspace-scoped bearer token. The raw value is
   * returned once and is never included in any subsequent record/list call.
   */
  createServiceToken(input: {
    id?: string;
    token?: string;
    userId: string;
    workspaceId: string;
    name: string;
    scopes: string[];
    expiresAt?: string;
  }): CreatedServiceToken {
    const token = input.token || `olst_${randomBytes(32).toString('base64url')}`;
    if (token.length < 32) throw new Error('Service token must contain at least 32 characters');
    if (!input.name.trim()) throw new Error('Service token name is required');
    const id = input.id || `svc_${randomUUID()}`;
    const now = new Date().toISOString();
    const expiresAt = input.expiresAt || new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
    const tokenPrefix = token.slice(0, 12);
    this.db.prepare(`
      INSERT INTO service_tokens
        (id, user_id, workspace_id, token_hash, token_prefix, name, scopes, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.userId, input.workspaceId, this.hashSecret(token), tokenPrefix, input.name.trim(), JSON.stringify([...new Set(input.scopes)]), expiresAt, now);
    return {
      token,
      id,
      userId: input.userId,
      workspaceId: input.workspaceId,
      tokenPrefix,
      name: input.name.trim(),
      scopes: [...new Set(input.scopes)],
      expiresAt,
      createdAt: now,
    };
  }

  /** Resolve an active token and optionally require one explicit scope. */
  getServiceToken(token: string, requiredScope?: string, workspaceId?: string): ServiceTokenRecord | null {
    if (!token) return null;
    const query = workspaceId
      ? 'SELECT * FROM service_tokens WHERE token_hash = ? AND workspace_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)'
      : 'SELECT * FROM service_tokens WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)';
    const row = workspaceId
      ? this.db.prepare(query).get(this.hashSecret(token), workspaceId, new Date().toISOString())
      : this.db.prepare(query).get(this.hashSecret(token), new Date().toISOString());
    if (!row) return null;
    const record = this.mapServiceTokenRow(row);
    if (requiredScope && !record.scopes.includes(requiredScope)) return null;
    this.db.prepare('UPDATE service_tokens SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), record.id);
    return { ...record, lastUsedAt: new Date().toISOString() };
  }

  listServiceTokens(userId: string, workspaceId: string): ServiceTokenRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM service_tokens WHERE user_id = ? AND workspace_id = ? ORDER BY created_at DESC
    `).all(userId, workspaceId) as any[];
    return rows.map((row) => this.mapServiceTokenRow(row));
  }

  revokeServiceToken(id: string, userId: string, workspaceId: string): boolean {
    const info = this.db.prepare(`
      UPDATE service_tokens SET revoked_at = ?
      WHERE id = ? AND user_id = ? AND workspace_id = ? AND revoked_at IS NULL
    `).run(new Date().toISOString(), id, userId, workspaceId);
    return info.changes > 0;
  }

  getAppSetting(key: string): string | null {
    const row = this.db.prepare<[string], { value: string }>('SELECT value FROM app_settings WHERE key = ?').get(key);
    return row?.value ?? null;
  }

  setAppSetting(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, value, new Date().toISOString());
  }

  recordAiUsage(input: Omit<AiUsageRecord, 'createdAt'> & { createdAt?: string }): AiUsageRecord {
    const record: AiUsageRecord = { ...input, createdAt: input.createdAt || new Date().toISOString() };
    this.db.prepare(`
      INSERT INTO ai_usage
        (id, actor_id, workspace_id, operation, model, source, request_id, input_tokens, output_tokens, weighted_units, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(record.id, record.actorId, record.workspaceId, record.operation, record.model, record.source, record.requestId || null, record.inputTokens, record.outputTokens, record.weightedUnits, record.status, record.createdAt);
    return record;
  }

  tryReserveAiUsage(
    input: Omit<AiUsageRecord, 'createdAt' | 'status'>,
    quotaUnits: number,
    replaceId?: string,
  ): AiUsageRecord | null {
    const tx = this.db.transaction(() => {
      const now = new Date();
      const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
      // Transfer the request hold to the provider under the same writer lock.
      this.db.prepare(`
        UPDATE ai_usage SET weighted_units = 0, status = 'released'
        WHERE workspace_id = ? AND status = 'reserved'
          AND (id = ? OR COALESCE(renewed_at, created_at) <= ?)
      `).run(input.workspaceId, replaceId ?? null, reservationCutoff(now));
      const { used, reserved } = this.getAiUsageBalance(input.workspaceId, since, now);
      if (used + reserved + input.weightedUnits > quotaUnits) return null;
      return this.recordAiUsage({ ...input, status: 'reserved', createdAt: now.toISOString() });
    });
    return tx.immediate();
  }

  renewAiUsageReservation(workspaceId: string, id: string): boolean {
    const now = new Date();
    return this.db.prepare(`
      UPDATE ai_usage SET renewed_at = ?
      WHERE workspace_id = ? AND id = ? AND status = 'reserved'
        AND COALESCE(renewed_at, created_at) > ?
    `).run(now.toISOString(), workspaceId, id, reservationCutoff(now)).changes === 1;
  }

  recordAiUsageReplacingReservation(
    reservationId: string | undefined,
    input: Omit<AiUsageRecord, 'createdAt'> & { createdAt?: string },
  ): AiUsageRecord {
    const tx = this.db.transaction(() => {
      if (reservationId) {
        this.db.prepare("UPDATE ai_usage SET weighted_units = 0, status = 'released' WHERE id = ? AND status = 'reserved'").run(reservationId);
      }
      return this.recordAiUsage(input);
    });
    return tx();
  }

  releaseAiUsageReservation(reservationId: string): void {
    this.db.prepare("UPDATE ai_usage SET weighted_units = 0, status = 'released' WHERE id = ? AND status = 'reserved'").run(reservationId);
  }

  getAiUsage(workspaceId: string, since?: string): AiUsageRecord[] {
    const rows = since
      ? this.db.prepare('SELECT * FROM ai_usage WHERE workspace_id = ? AND created_at >= ? ORDER BY created_at DESC').all(workspaceId, since)
      : this.db.prepare('SELECT * FROM ai_usage WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId);
    return (rows as any[]).map((row) => ({
      id: row.id,
      actorId: row.actor_id,
      workspaceId: row.workspace_id,
      operation: row.operation,
      model: row.model,
      source: row.source,
      requestId: row.request_id || undefined,
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      weightedUnits: Number(row.weighted_units),
      status: row.status,
      createdAt: row.created_at,
    }));
  }

  getAiAttemptStats(workspaceId: string, since: string, until: string) {
    const filter = `FROM ai_usage WHERE workspace_id = ? AND created_at >= ? AND created_at < ?
      AND status IN ('completed', 'failed', 'failed_billed')`;
    type Group = Pick<AiUsageRecord, 'model' | 'operation' | 'status'> & { attempts: number };
    type Recent = Pick<AiUsageRecord, 'id' | 'model' | 'operation' | 'status' | 'createdAt' | 'inputTokens' | 'outputTokens'>;
    // Keep the totals and the latest rows on one SQLite read snapshot.
    return this.db.transaction(() => {
      const groups = this.db.prepare<[string, string, string], Group>(`
        SELECT model, operation, status, COUNT(*) AS attempts
        ${filter} GROUP BY model, operation, status
      `).all(workspaceId, since, until);
      const recent = this.db.prepare<[string, string, string], Recent>(`
        SELECT id, model, operation, status, created_at AS createdAt,
          input_tokens AS inputTokens, output_tokens AS outputTokens
        ${filter} ORDER BY created_at DESC, rowid DESC LIMIT 30
      `).all(workspaceId, since, until);
      return { groups, recent };
    })();
  }

  getAiUsageBalance(workspaceId: string, since: string, now = new Date()) {
    // A pending call crossing midnight will be charged when it completes.
    return this.db.prepare<[string, string, string, string], { used: number; reserved: number }>(`
      SELECT
        (SELECT COALESCE(SUM(weighted_units), 0) FROM ai_usage
         WHERE workspace_id = ? AND status IN ('completed', 'failed_billed') AND created_at >= ?) AS used,
        (SELECT COALESCE(SUM(weighted_units), 0) FROM ai_usage
         WHERE workspace_id = ? AND status = 'reserved'
           AND COALESCE(renewed_at, created_at) > ?) AS reserved
    `).get(workspaceId, since, workspaceId, reservationCutoff(now))!;
  }

  getAiUsageTotal(workspaceId: string, since: string): number {
    return this.getAiUsageBalance(workspaceId, since).used;
  }

  getAiUsageCommittedTotal(workspaceId: string, since: string): number {
    const { used, reserved } = this.getAiUsageBalance(workspaceId, since);
    return used + reserved;
  }

  /** Close an isolated/test database connection. */
  close(): void {
    if (this.db.open) this.db.close();
  }
}

// Global Singleton Instance
export const omniDb = new OmniLinkDB();
