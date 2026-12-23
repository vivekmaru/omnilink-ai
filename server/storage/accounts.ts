import type {
  CreatedServiceToken,
  OidcTransactionRecord,
  OmniLinkDB,
  PasswordSignupResult,
  ServiceTokenRecord,
  SessionRecord,
  UserRecord,
  WorkspaceMembershipRecord,
} from '../db';

export interface OidcIdentity {
  issuer: string;
  subject: string;
  email?: string;
  name?: string;
}

/**
 * Users, workspaces, sessions and service tokens. Every method is async so the
 * hosted app can keep them in Postgres; self-hosted installs use SQLite.
 *
 * Methods marked "atomic" must stay correct when several server processes call
 * them at once. SQLite allows one writer at a time, but Postgres does not, so
 * an implementation there needs a lock or a single statement.
 */
export interface AccountStore {
  /** Atomic: create the user and their personal workspace, or update the user. */
  upsertOidcUser(input: OidcIdentity): Promise<{ user: UserRecord; membership: WorkspaceMembershipRecord }>;
  getMembership(userId: string, workspaceId: string): Promise<WorkspaceMembershipRecord | null>;

  /** For display only. `createPasswordUser` decides whether a sign-up is allowed. */
  countPasswordUsers(): Promise<number>;
  /**
   * Atomic: with `firstUserOnly`, only one of several simultaneous sign-ups may
   * succeed. A second sign-up for the same email gets `email-taken` and never
   * replaces the first one's password.
   */
  createPasswordUser(input: { email: string; name?: string; passwordHash: string; firstUserOnly: boolean }): Promise<PasswordSignupResult>;
  getPasswordCredential(email: string): Promise<{ userId: string; workspaceId: string; passwordHash: string } | null>;

  /**
   * Also deletes expired states and keeps at most about 1,000, because anyone
   * can start a login.
   */
  createOidcTransaction(input: { state: string; nonce: string; codeVerifier: string; redirectAfter?: string; expiresAt: string }): Promise<void>;
  /** Atomic: each login state can be used once. */
  consumeOidcTransaction(state: string): Promise<OidcTransactionRecord | null>;

  createSession(input: { userId: string; workspaceId: string; expiresAt: string }): Promise<{ sessionId: string; record: SessionRecord }>;
  /** The session, only while it is active and unexpired. */
  getSession(sessionId: string): Promise<SessionRecord | null>;
  /** Atomic: record a use. False when the session was revoked or has expired. */
  touchSession(sessionId: string, workspaceId: string): Promise<boolean>;
  revokeSession(sessionId: string, workspaceId?: string): Promise<boolean>;

  createServiceToken(input: { userId: string; workspaceId: string; name: string; scopes: string[]; expiresAt?: string }): Promise<CreatedServiceToken>;
  /** The token, only while it is active, unexpired and allowed to use `requiredScope`. */
  getServiceToken(token: string, requiredScope?: string, workspaceId?: string): Promise<ServiceTokenRecord | null>;
  listServiceTokens(userId: string, workspaceId: string): Promise<ServiceTokenRecord[]>;
  revokeServiceToken(id: string, userId: string, workspaceId: string): Promise<boolean>;
}

/** Accounts in the SQLite file. */
export class SqliteAccountStore implements AccountStore {
  constructor(private readonly db: OmniLinkDB) {}

  async upsertOidcUser(input: OidcIdentity) { return this.db.upsertOidcUser(input); }
  async getMembership(userId: string, workspaceId: string) { return this.db.getMembership(userId, workspaceId); }

  async countPasswordUsers() { return this.db.countPasswordUsers(); }
  async createPasswordUser(input: Parameters<AccountStore['createPasswordUser']>[0]) { return this.db.createPasswordUser(input); }
  async getPasswordCredential(email: string) { return this.db.getPasswordCredential(email); }

  async createOidcTransaction(input: Parameters<AccountStore['createOidcTransaction']>[0]) { this.db.createOidcTransaction(input); }
  async consumeOidcTransaction(state: string) { return this.db.consumeOidcTransaction(state); }

  async createSession(input: Parameters<AccountStore['createSession']>[0]) { return this.db.createSession(input); }
  async getSession(sessionId: string) { return this.db.getSession(sessionId); }
  async touchSession(sessionId: string, workspaceId: string) { return this.db.touchSession(sessionId, workspaceId); }
  async revokeSession(sessionId: string, workspaceId?: string) { return this.db.revokeSession(sessionId, workspaceId); }

  async createServiceToken(input: Parameters<AccountStore['createServiceToken']>[0]) { return this.db.createServiceToken(input); }
  async getServiceToken(token: string, requiredScope?: string, workspaceId?: string) { return this.db.getServiceToken(token, requiredScope, workspaceId); }
  async listServiceTokens(userId: string, workspaceId: string) { return this.db.listServiceTokens(userId, workspaceId); }
  async revokeServiceToken(id: string, userId: string, workspaceId: string) { return this.db.revokeServiceToken(id, userId, workspaceId); }
}
