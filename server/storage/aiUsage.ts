import type { AiUsageRecord, OmniLinkDB } from '../db';

type NewUsage = Omit<AiUsageRecord, 'createdAt' | 'status'>;

/**
 * The ledger of AI calls and the quota holds for calls in progress. Every
 * method is async so the hosted app can keep it in Postgres; self-hosted
 * installs use SQLite.
 *
 * Methods marked "atomic" must stay correct when several server processes call
 * them at once for one workspace. SQLite allows one writer at a time, but
 * Postgres does not, so an implementation there needs a lock per workspace.
 *
 * What an implementation must keep:
 * - A hold expires five minutes after it was made or last renewed. Callers renew
 *   every minute. With several servers, use the database's clock.
 * - Used units are those of `completed` and `failed_billed` calls in the current
 *   UTC month. `failed` calls have units too, but do not count. A live hold
 *   counts even if it was made last month. Units can be fractions.
 * - `id` is unique. `requestId` is not: it can come from the client.
 * - Every call must finish or fail within a few seconds, because a paid reply
 *   waits for `record`.
 */
export interface AiUsageStore {
  /**
   * Atomic: hold units for a call if the workspace's month has room, counting
   * finished calls and other live holds. Null when it does not. `replaceId` is
   * released first, also when the answer is null. It may already be released,
   * and is then ignored. Used and held units are read together after taking the
   * lock. Without it, simultaneous calls each see the same free units and
   * together pass the limit.
   */
  tryReserve(input: NewUsage, quotaUnits: number, replaceId?: string): Promise<AiUsageRecord | null>;
  /** Extend a hold that is still live. False when it was released or has expired. */
  renew(workspaceId: string, reservationId: string): Promise<boolean>;
  /** Atomic: record a finished call and release its hold. A hold that is already gone does not stop the record. */
  record(input: Omit<AiUsageRecord, 'createdAt'>, reservationId?: string): Promise<void>;
  /** Does nothing to a hold that is already released, or to a finished call. */
  release(reservationId: string): Promise<void>;
  /** Units used since a time, and units held by live calls, read as of the same moment. */
  getBalance(workspaceId: string, since: string): Promise<{ used: number; reserved: number }>;
  /** Totals and the latest finished calls, without holds, read as of the same moment. */
  getAttemptStats(workspaceId: string, since: string, until: string): Promise<ReturnType<OmniLinkDB['getAiAttemptStats']>>;
}

/** AI usage in the SQLite file. */
export class SqliteAiUsageStore implements AiUsageStore {
  constructor(private readonly db: OmniLinkDB) {}

  async tryReserve(input: NewUsage, quotaUnits: number, replaceId?: string) { return this.db.tryReserveAiUsage(input, quotaUnits, replaceId); }
  async renew(workspaceId: string, reservationId: string) { return this.db.renewAiUsageReservation(workspaceId, reservationId); }
  async record(input: Omit<AiUsageRecord, 'createdAt'>, reservationId?: string) { this.db.recordAiUsageReplacingReservation(reservationId, input); }
  async release(reservationId: string) { this.db.releaseAiUsageReservation(reservationId); }
  async getBalance(workspaceId: string, since: string) { return this.db.getAiUsageBalance(workspaceId, since); }
  async getAttemptStats(workspaceId: string, since: string, until: string) { return this.db.getAiAttemptStats(workspaceId, since, until); }
}
