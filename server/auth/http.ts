import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { asyncHandler, asyncRoutes, type Routes } from '../asyncRoutes';
import type { AccountStore } from '../storage/accounts';
import type { RuntimeConfig } from '../runtimeConfig';
import { readResponseJson } from '../outboundUrlPolicy';
import {
  LOCAL_REQUEST_CONTEXT,
  canAccessPolicy,
  normalizeRoutePath,
  type EndpointPolicy,
  type RequestContext,
} from '../securityBoundary';
import {
  createOidcVerifier,
  discoverOidcProvider,
  discoverOidcProviderFromUrl,
  type OidcProviderMetadata,
  type OidcVerifier,
} from './oidc';
import { generateOidcNonce, generateOAuthState, generatePkcePair, verifyOAuthState } from './pkce';
import { SERVICE_TOKEN_SCOPES, type ServiceTokenScope } from './credentials';
import type { OidcAuthEnvironment, PasswordAuthEnvironment } from './config';
import {
  AttemptLimiter,
  PASSWORD_MAX_LENGTH,
  PasswordPolicyError,
  assertAcceptablePassword,
  hashPassword,
  normalizeDisplayName,
  normalizeEmail,
  verifyPassword,
} from './password';

const SESSION_COOKIE = '__Host-omnilink_session';
const OIDC_STATE_COOKIE = '__Host-omnilink_oidc_state';
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const OIDC_TRANSACTION_TTL_MS = 10 * 60 * 1000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const PASSWORD_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const PUBLIC_AUTH_PATHS = new Set(['/auth/login', '/auth/callback', '/auth/providers', '/auth/password/login', '/auth/password/signup']);

/** What the sign-in page needs to know before a session exists. */
export type AuthProviderInfo =
  | { provider: 'local' }
  | { provider: 'oidc' }
  | { provider: 'password'; signupOpen: boolean; needsSetup: boolean };

export interface AuthStack {
  middleware: RequestHandler[];
  router: Router;
}

/** Build the mode-aware security boundary. Multi-user initialization performs discovery before listen(). */
export async function createAuthStack(runtime: RuntimeConfig, accounts: AccountStore): Promise<AuthStack> {
  const router = express.Router();
  const routes = asyncRoutes(router);
  if (runtime.mode === 'local') {
    router.get('/auth/providers', (_req, res) => res.json({ provider: 'local' } satisfies AuthProviderInfo));
    router.get(['/auth/session', '/api/auth/session'], (_req, res) => {
      res.json({ authenticated: true, context: LOCAL_REQUEST_CONTEXT });
    });
    router.post('/auth/logout', (_req, res) => res.status(204).end());
    return {
      middleware: [
        (req, _res, next) => { req.securityContext = LOCAL_REQUEST_CONTEXT; next(); },
        authorizeRequest,
      ],
      router,
    };
  }

  if (!runtime.auth || !runtime.appOrigin) throw new Error('Multi-user authentication configuration is unavailable.');
  if (runtime.auth.provider === 'password') {
    registerPasswordRoutes(routes, runtime.auth, runtime.appOrigin, accounts);
  } else {
    await registerOidcRoutes(routes, runtime.auth, runtime.appOrigin, accounts);
  }
  registerSessionRoutes(routes, accounts);
  registerTokenRoutes(routes, accounts);

  return {
    middleware: [
      createCorsMiddleware(runtime.appOrigin),
      createContextResolver(accounts),
      createCsrfMiddleware(runtime.appOrigin),
      authorizeRequest,
    ],
    router,
  };
}

export function createContextResolver(accounts: AccountStore): RequestHandler {
  return asyncHandler(async (req, res, next) => {
    if (isPublicRequestPath(req.path)) return next();
    const authorization = req.get('authorization');
    if (authorization) {
      const match = /^Bearer ([^\s]+)$/.exec(authorization);
      if (!match) return unauthorized(res);
      const requiredScope = req.endpointPolicy as ServiceTokenScope | undefined;
      const token = await accounts.getServiceToken(match[1], requiredScope);
      if (!token) return unauthorized(res);
      req.securityContext = {
        actor: { id: token.id, kind: 'service' },
        workspace: { id: token.workspaceId, role: 'owner' },
        authMethod: 'service-token',
        mode: 'multi-user',
      };
      req.serviceTokenScopes = token.scopes as ServiceTokenScope[];
      return next();
    }

    const sessionId = parseCookies(req.get('cookie'))[SESSION_COOKIE];
    const session = sessionId ? await accounts.getSession(sessionId) : null;
    if (!session) return unauthorized(res);
    const membership = await accounts.getMembership(session.userId, session.workspaceId);
    if (!membership) return unauthorized(res);
    // False when the session was revoked after it was read above.
    if (!await accounts.touchSession(sessionId, session.workspaceId)) return unauthorized(res);
    req.securityContext = {
      actor: { id: session.userId, kind: 'user' },
      workspace: { id: session.workspaceId, role: membership.role },
      authMethod: 'session',
      mode: 'multi-user',
    };
    next();
  });
}

function authorizeRequest(req: Request, res: Response, next: NextFunction): void {
  if (isPublicRequestPath(req.path)) return next();
  if (!req.securityContext || !req.endpointPolicy) {
    res.status(500).json({ error: 'Security boundary is not initialized.' });
    return;
  }
  // An account can change in another tab. This header is a precondition only.
  // The authenticated context always determines which workspace is accessible.
  const expected = req.get('X-OmniLink-Workspace');
  if (expected && expected !== req.securityContext?.workspace.id) {
    res.status(409).json({ error: 'The signed-in workspace changed. Reload before continuing.', code: 'WORKSPACE_CHANGED' });
    return;
  }
  if (!canAccessPolicy(req.securityContext, req.endpointPolicy)) {
    res.status(403).json({ error: 'Insufficient workspace role.' });
    return;
  }
  next();
}

function isPublicRequestPath(pathname: string): boolean {
  const path = normalizeRoutePath(pathname);
  if (PUBLIC_AUTH_PATHS.has(path) || path === '/health' || path === '/api/health') return true;
  // The SPA shell and static assets must load before AuthGate has a session.
  return path !== '/api' && !path.startsWith('/api/') && path !== '/auth' && !path.startsWith('/auth/');
}

export function createCsrfMiddleware(appOrigin: string): RequestHandler {
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method) || req.securityContext?.authMethod !== 'session') return next();
    const source = req.get('origin') || refererOrigin(req.get('referer'));
    if (source !== appOrigin) {
      res.status(403).json({ error: 'Cross-site request rejected.' });
      return;
    }
    next();
  };
}

function createCorsMiddleware(appOrigin: string): RequestHandler {
  return (req, res, next) => {
    const origin = req.get('origin');
    if (origin === appOrigin) {
      res.setHeader('Access-Control-Allow-Origin', appOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-OmniLink-Workspace');
      res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      if (origin && origin !== appOrigin) res.status(403).end();
      else res.status(204).end();
      return;
    }
    next();
  };
}

async function registerOidcRoutes(routes: Routes, config: OidcAuthEnvironment, appOrigin: string, accounts: AccountStore): Promise<void> {
  const metadata: OidcProviderMetadata = config.issuer
    ? await discoverOidcProvider(config.issuer)
    : await discoverOidcProviderFromUrl(config.discoveryUrl!);
  const verifier: OidcVerifier = createOidcVerifier({
    issuer: metadata.issuer,
    audience: config.audience,
    clientId: config.clientId,
    jwksUri: config.jwksUri || metadata.jwksUri,
    authorizationEndpoint: metadata.authorizationEndpoint,
    tokenEndpoint: metadata.tokenEndpoint,
    redirectUri: config.redirectUri,
  });
  const redirectUri = config.redirectUri;
  if (!redirectUri) throw new Error('Multi-user mode requires OMNILINK_OIDC_REDIRECT_URI.');

  routes.get('/auth/providers', (_req, res) => res.json({ provider: 'oidc' } satisfies AuthProviderInfo));
  routes.get('/auth/login', async (req, res) => {
    const state = generateOAuthState();
    const nonce = generateOidcNonce();
    const pkce = generatePkcePair();
    await accounts.createOidcTransaction({
      state,
      nonce,
      codeVerifier: pkce.codeVerifier,
      expiresAt: new Date(Date.now() + OIDC_TRANSACTION_TTL_MS).toISOString(),
    });
    const target = new URL(metadata.authorizationEndpoint);
    target.searchParams.set('client_id', config.clientId);
    target.searchParams.set('redirect_uri', redirectUri);
    target.searchParams.set('response_type', 'code');
    target.searchParams.set('scope', 'openid profile email');
    target.searchParams.set('state', state);
    target.searchParams.set('nonce', nonce);
    target.searchParams.set('code_challenge', pkce.codeChallenge);
    target.searchParams.set('code_challenge_method', pkce.codeChallengeMethod);
    res.setHeader('Set-Cookie', opaqueCookie(OIDC_STATE_COOKIE, signState(state, config.sessionSecret), OIDC_TRANSACTION_TTL_MS));
    res.redirect(302, target.toString());
  });

  routes.get('/auth/callback', async (req, res, next) => {
    try {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!code || !state || code.length > 4096 || state.length > 512 || req.query.error) return unauthorized(res);
      const browserState = verifySignedState(parseCookies(req.get('cookie'))[OIDC_STATE_COOKIE], config.sessionSecret);
      if (!browserState || !verifyOAuthState(browserState, state)) return unauthorized(res);
      const transaction = await accounts.consumeOidcTransaction(state);
      if (!transaction) return unauthorized(res);
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: config.clientId,
        code_verifier: transaction.codeVerifier,
      });
      const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
      if (config.tokenEndpointAuthMethod === 'client_secret_post') body.set('client_secret', config.clientSecret!);
      if (config.tokenEndpointAuthMethod === 'client_secret_basic') {
        headers.Authorization = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`, 'utf8').toString('base64')}`;
      }
      const tokenResponse = await fetch(metadata.tokenEndpoint, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!tokenResponse.ok) return unauthorized(res);
      let tokenPayload: { id_token?: string };
      try {
        tokenPayload = await readResponseJson<{ id_token?: string }>(tokenResponse, 256 * 1024);
      } catch {
        return unauthorized(res);
      }
      if (!tokenPayload.id_token) return unauthorized(res);
      const claims = await verifier.verifyIdToken(tokenPayload.id_token, { expectedNonce: transaction.nonce });
      const identity = await accounts.upsertOidcUser({
        issuer: claims.iss,
        subject: claims.sub,
        email: claims.email,
        name: claims.name || claims.preferred_username,
      });
      const created = await accounts.createSession({
        userId: identity.user.id,
        workspaceId: identity.membership.workspaceId,
        expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
      });
      res.setHeader('Set-Cookie', [
        sessionCookie(created.sessionId, SESSION_TTL_MS),
        opaqueCookie(OIDC_STATE_COOKIE, '', 0),
      ]);
      res.redirect(302, appOrigin);
    } catch (error) {
      next(error);
    }
  });

}

/**
 * Built-in email + password provider. Successful sign-up or sign-in issues the
 * same opaque server-side session cookie as the OIDC callback.
 */
export function registerPasswordRoutes(routes: Routes, config: PasswordAuthEnvironment, appOrigin: string, accounts: AccountStore): void {
  // Failures are counted per client address and per account so neither a
  // single client nor a distributed guesser can retry one email indefinitely.
  const clientFailures = new AttemptLimiter(30, PASSWORD_ATTEMPT_WINDOW_MS);
  const accountFailures = new AttemptLimiter(10, PASSWORD_ATTEMPT_WINDOW_MS);
  const signupAttempts = new AttemptLimiter(10, PASSWORD_ATTEMPT_WINDOW_MS);
  // Verified against when the email is unknown so response time does not
  // reveal which accounts exist.
  const decoyHash = hashPassword(`decoy-${Date.now()}-${Math.random()}`);

  const signupOpen = async () => config.signup === 'open' || (config.signup === 'first-user' && await accounts.countPasswordUsers() === 0);

  routes.get('/auth/providers', async (_req, res) => {
    const needsSetup = await accounts.countPasswordUsers() === 0;
    res.json({ provider: 'password', signupOpen: await signupOpen(), needsSetup } satisfies AuthProviderInfo);
  });

  routes.post('/auth/password/login', async (req, res, next) => {
    try {
      // Public endpoints skip the session CSRF check, so enforce origin here
      // to stop a foreign page from logging the browser into another account.
      if (!isSameOrigin(req, appOrigin)) return forbiddenOrigin(res);
      const email = normalizeEmail(req.body?.email);
      const password = req.body?.password;
      const clientKey = clientAddress(req);
      if (clientFailures.isBlocked(clientKey) || (email && accountFailures.isBlocked(email))) return tooManyAttempts(res);
      // Reserve the attempt before the expensive scrypt check so concurrent
      // requests cannot all pass isBlocked() and queue unbounded hashing work.
      clientFailures.record(clientKey);
      if (!email || typeof password !== 'string' || password.length === 0 || password.length > PASSWORD_MAX_LENGTH) {
        return invalidCredentials(res);
      }
      accountFailures.record(email);
      const credential = await accounts.getPasswordCredential(email);
      const valid = await verifyPassword(password, credential?.passwordHash ?? await decoyHash);
      if (!credential || !valid) return invalidCredentials(res);
      clientFailures.release(clientKey);
      accountFailures.reset(email);
      await startSession(res, accounts, credential.userId, credential.workspaceId);
      res.json({ authenticated: true });
    } catch (error) {
      next(error);
    }
  });

  routes.post('/auth/password/signup', async (req, res, next) => {
    try {
      if (!isSameOrigin(req, appOrigin)) return forbiddenOrigin(res);
      const clientKey = clientAddress(req);
      if (signupAttempts.isBlocked(clientKey)) return tooManyAttempts(res);
      signupAttempts.record(clientKey);
      if (!await signupOpen()) {
        res.status(403).json({ error: 'Sign-up is closed on this server.' });
        return;
      }
      const email = normalizeEmail(req.body?.email);
      if (!email) {
        res.status(400).json({ error: 'Enter a valid email address.' });
        return;
      }
      const password = req.body?.password;
      try {
        assertAcceptablePassword(password, email);
      } catch (error) {
        if (error instanceof PasswordPolicyError) {
          res.status(400).json({ error: error.message });
          return;
        }
        throw error;
      }
      const passwordHash = await hashPassword(password);
      const result = await accounts.createPasswordUser({
        email,
        name: normalizeDisplayName(req.body?.name),
        passwordHash,
        firstUserOnly: config.signup === 'first-user',
      });
      if ('reason' in result) {
        // The first-user race is reported like any closed sign-up.
        if (result.reason === 'signup-closed') res.status(403).json({ error: 'Sign-up is closed on this server.' });
        else res.status(409).json({ error: 'An account with this email already exists.' });
        return;
      }
      await startSession(res, accounts, result.user.id, result.membership.workspaceId);
      res.status(201).json({ authenticated: true });
    } catch (error) {
      next(error);
    }
  });
}

async function startSession(res: Response, accounts: AccountStore, userId: string, workspaceId: string): Promise<void> {
  const created = await accounts.createSession({ userId, workspaceId, expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString() });
  res.setHeader('Set-Cookie', sessionCookie(created.sessionId, SESSION_TTL_MS));
}

function isSameOrigin(req: Request, appOrigin: string): boolean {
  return (req.get('origin') || refererOrigin(req.get('referer'))) === appOrigin;
}

function clientAddress(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function forbiddenOrigin(res: Response): void {
  res.status(403).json({ error: 'Cross-site request rejected.' });
}

function invalidCredentials(res: Response): void {
  res.status(401).json({ error: 'Incorrect email or password.' });
}

function tooManyAttempts(res: Response): void {
  res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
}

function registerSessionRoutes(routes: Routes, accounts: AccountStore): void {
  const sessionResponse = (req: Request, res: Response) => res.json({ authenticated: true, context: req.securityContext });
  routes.get('/auth/session', sessionResponse);
  routes.get('/api/auth/session', sessionResponse);
  routes.post('/auth/logout', async (req, res) => {
    const sessionId = parseCookies(req.get('cookie'))[SESSION_COOKIE];
    if (sessionId) await accounts.revokeSession(sessionId, req.securityContext?.workspace.id);
    res.setHeader('Set-Cookie', sessionCookie('', 0));
    res.status(204).end();
  });
}

function registerTokenRoutes(routes: Routes, accounts: AccountStore): void {
  routes.get('/api/auth/tokens', async (req, res) => {
    if (!requireInteractiveOwner(req, res)) return;
    const context = req.securityContext!;
    res.json({ tokens: await accounts.listServiceTokens(context.actor.id, context.workspace.id) });
  });
  routes.post('/api/auth/tokens', async (req, res) => {
    if (!requireInteractiveOwner(req, res)) return;
    const context = req.securityContext!;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const scopes = Array.isArray(req.body?.scopes) ? req.body.scopes : [];
    if (!name || scopes.length === 0 || scopes.some((scope: unknown) => !SERVICE_TOKEN_SCOPES.includes(scope as ServiceTokenScope))) {
      res.status(400).json({ error: 'A name and valid explicit scopes are required.' });
      return;
    }
    const expiresAt = typeof req.body?.expiresAt === 'string' ? req.body.expiresAt : undefined;
    if (expiresAt && (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now())) {
      res.status(400).json({ error: 'expiresAt must be a future ISO timestamp.' });
      return;
    }
    const created = await accounts.createServiceToken({ userId: context.actor.id, workspaceId: context.workspace.id, name, scopes, expiresAt });
    res.status(201).json({ token: created.token, serviceToken: { ...created, token: undefined } });
  });
  routes.delete('/api/auth/tokens/:id', async (req, res) => {
    if (!requireInteractiveOwner(req, res)) return;
    const context = req.securityContext!;
    const revoked = await accounts.revokeServiceToken(req.params.id, context.actor.id, context.workspace.id);
    if (!revoked) res.status(404).json({ error: 'Service token not found.' });
    else res.status(204).end();
  });
}

function requireInteractiveOwner(req: Request, res: Response): boolean {
  if (req.securityContext?.authMethod !== 'session' || req.securityContext.workspace.role !== 'owner') {
    res.status(403).json({ error: 'Interactive workspace owner session required.' });
    return false;
  }
  return true;
}

export function sessionCookie(value: string, maxAgeMs: number): string {
  return opaqueCookie(SESSION_COOKIE, value, maxAgeMs);
}

function opaqueCookie(name: string, value: string, maxAgeMs: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`;
}

function signState(state: string, secret: string): string {
  const signature = createHmac('sha256', secret).update(state, 'utf8').digest('base64url');
  return `${state}.${signature}`;
}

function verifySignedState(value: string | undefined, secret: string): string | null {
  if (!value) return null;
  const separator = value.lastIndexOf('.');
  if (separator < 1) return null;
  const state = value.slice(0, separator);
  const signature = value.slice(separator + 1);
  const expected = createHmac('sha256', secret).update(state, 'utf8').digest('base64url');
  const actualBytes = Buffer.from(signature, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes) ? state : null;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const pair of (header || '').split(';')) {
    const separator = pair.indexOf('=');
    if (separator < 1) continue;
    const key = pair.slice(0, separator).trim();
    try { result[key] = decodeURIComponent(pair.slice(separator + 1).trim()); } catch { /* reject malformed value by omission */ }
  }
  return result;
}

function refererOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try { return new URL(value).origin; } catch { return null; }
}

function unauthorized(res: Response): void {
  res.status(401).json({ error: 'Authentication required.' });
}

export function policyToServiceScope(policy: EndpointPolicy): ServiceTokenScope | null {
  return policy === 'health:read' ? null : policy;
}
