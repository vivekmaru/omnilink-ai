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
 */
export interface AiUsageStore {
  /**
   * Atomic: hold units for a call if the workspace's month has room, counting
   * finished calls and other live holds. Null when it does not. `replaceId` is
   * released first either way; it may already be released, by this call or
   * another one, and is then ignored. Without the lock, simultaneous calls each see the same
   * free units and together pass the limit.
   */
  tryReserve(input: NewUsage, quotaUnits: number, replaceId?: string): Promise<AiUsageRecord | null>;
  /** Extend a hold that is still live. False when it was released or has expired. */
  renew(workspaceId: string, reservationId: string): Promise<boolean>;
  /** Atomic: record a finished call and release its hold. */
  record(input: Omit<AiUsageRecord, 'createdAt'>, reservationId?: string): Promise<void>;
  release(reservationId: string): Promise<void>;
  /** Units used since a time, and units held by live calls. */
  getBalance(workspaceId: string, since: string): Promise<{ used: number; reserved: number }>;
  /** Totals and the latest calls, read as of the same moment. */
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
