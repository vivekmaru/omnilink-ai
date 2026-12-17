import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type { LinkItem } from '../src/types';
import { maxRestoreBytes } from '../src/services/restore';
import { parseBackup } from './backup';
import type { OmniLinkDB } from './db';
import type { RequestContext } from './securityBoundary';

const idleTimeout = 10 * 60_000;
const maxActive = 4;
// Shared servers execute SQLite calls synchronously. Bound the work between
// records and roll the entire transaction back if it runs over budget.
const hostedCommitBudgetMs = 2_000;

export class RestoreError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

interface Upload {
  database: Database.Database;
  owner: RequestContext;
  total: number;
  mode: 'merge' | 'replace';
  received: number;
  bytes: number;
  expiry: NodeJS.Timeout;
}

// A private, temporary SQLite database per upload keeps reader bodies out of
// the live workspace until commit. SQLite drops it on close or process exit.
export class StagedRestores {
  private uploads = new Map<string, Upload>();

  private lookup(id: string, owner: RequestContext) {
    const upload = this.uploads.get(id);
    if (!upload || owner.workspace.id !== upload.owner.workspace.id ||
        owner.actor.kind !== upload.owner.actor.kind || owner.actor.id !== upload.owner.actor.id ||
        owner.authMethod !== upload.owner.authMethod) {
      throw new RestoreError(404, 'Restore unavailable or expired. Choose the backup again.');
    }
    return upload;
  }

  private remove(id: string) {
    const upload = this.uploads.get(id);
    if (upload) {
      this.uploads.delete(id);
      clearTimeout(upload.expiry);
      upload.database.close();
    }
  }

  cancel(id: string, owner: RequestContext) {
    this.lookup(id, owner);
    this.remove(id);
  }

  private create(id: string, owner: RequestContext, total: number, mode: Upload['mode']) {
    const hosted = owner.mode === 'multi-user';
    const workspaceFull = hosted && [...this.uploads.values()].filter(
      upload => upload.owner.workspace.id === owner.workspace.id,
    ).length >= 2;
    if (this.uploads.size >= maxActive || workspaceFull) {
      throw new RestoreError(429, 'Too many restores in progress. Try again in a few minutes.');
    }
    const database = new Database('');
    try {
      database.exec('CREATE TABLE staged (id TEXT, body TEXT); CREATE INDEX staged_ids ON staged(id)');
      const upload: Upload = {
        database, owner, total, mode, received: 0, bytes: 0,
        expiry: setTimeout(() => this.remove(id), idleTimeout).unref(),
      };
      this.uploads.set(id, upload);
      return upload;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  append(body: unknown, owner: RequestContext) {
    if (!body || typeof body !== 'object') throw new RestoreError(400, 'Expected a restore batch.');
    const { uploadId, offset, total } = body as Record<string, unknown>;
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 1 ||
        typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
        (uploadId === undefined ? offset !== 0 : typeof uploadId !== 'string')) {
      throw new RestoreError(400, 'Expected a valid restore offset and total.');
    }
    const batch = parseBackup(body, offset);
    if ('error' in batch) throw new RestoreError(400, batch.error);
    if (!batch.links.length || offset + batch.links.length > total) {
      throw new RestoreError(400, 'The batch does not fit the declared backup size.');
    }
    const id = typeof uploadId === 'string' ? uploadId : randomUUID();
    const upload = uploadId === undefined
      ? this.create(id, owner, total, batch.mode)
      : this.lookup(id, owner);
    if (offset !== upload.received || total !== upload.total || batch.mode !== upload.mode) {
      throw new RestoreError(409, 'Restore batches must arrive in order with the original total and mode.');
    }
    try {
      const insert = upload.database.prepare('INSERT INTO staged VALUES (?, ?)');
      upload.database.transaction(() => {
        for (const link of batch.links) {
          const json = JSON.stringify(link);
          upload.bytes += Buffer.byteLength(json);
          if (upload.bytes > maxRestoreBytes) throw new RestoreError(413, 'The decoded backup exceeds 256 MiB.');
          insert.run(link.id, json);
        }
      })();
      upload.received += batch.links.length;
      upload.expiry.refresh();
      return { uploadId: id, received: upload.received };
    } catch (error) {
      this.remove(id);
      throw error;
    }
  }

  commit(id: string, owner: RequestContext, library: OmniLinkDB) {
    const upload = this.lookup(id, owner);
    if (upload.received !== upload.total) throw new RestoreError(409, 'Finish uploading before restoring.');
    try {
      const hasId = upload.database.prepare('SELECT 1 FROM staged WHERE id = ? LIMIT 1');
      const rows = upload.database.prepare<[], { body: string }>('SELECT body FROM staged ORDER BY rowid');
      const deadline = owner.mode === 'multi-user' ? performance.now() + hostedCommitBudgetMs : undefined;
      function checkDeadline() {
        if (deadline !== undefined && performance.now() >= deadline) {
          throw new RestoreError(503, 'Restore exceeded the shared server time limit. No changes were saved. Try a smaller backup.');
        }
      }
      function* links(): Generator<LinkItem> {
        checkDeadline();
        for (const row of rows.iterate()) {
          yield JSON.parse(row.body);
          checkDeadline();
        }
      }
      return library.importRecords(links(), upload.mode, owner.workspace.id, candidate => !!hasId.get(candidate));
    } finally {
      this.remove(id);
    }
  }
}
