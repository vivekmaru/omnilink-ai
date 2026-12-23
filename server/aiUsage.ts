import { roleForPreferredModel } from './ai/config';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { asyncHandler } from './asyncRoutes';
import type { AiAttemptStatus } from './db';
import type { AiUsageStore } from './storage/aiUsage';
import type { RuntimeConfig } from './runtimeConfig';
import { normalizeRoutePath, type RequestContext } from './securityBoundary';

export interface AiUsagePermit {
  actorId: string;
  workspaceId: string;
  operation: string;
  model: string;
  source: string;
  requestId: string;
  unlimited: boolean;
  usage: AiUsageStore;
  quotaMonthlyUnits?: number;
  /** The hold made for the request as a whole, before any provider call. */
  reservationId?: string;
  reservationReleased?: boolean;
  /** A paid call of this request is missing from the quota, so unattended work should stop. */
  usageUnrecorded?: boolean;
  renewals?: Map<string, NodeJS.Timeout>;
}

export class AiQuotaExceededError extends Error {
  readonly status = 429;
  readonly code = 'AI_QUOTA_EXCEEDED';

  constructor() {
    super('AI usage quota exhausted.');
    this.name = 'AiQuotaExceededError';
  }
}

const permits = new AsyncLocalStorage<AiUsagePermit>();

// Each attempt may outlive its HTTP response or finish before a sibling.
function keepReservationAlive(permit: AiUsagePermit, id: string): void {
  if (permit.renewals?.has(id)) return;
  const timer = setInterval(() => {
    permit.usage.renew(permit.workspaceId, id).then((live) => {
      if (!live) stopRenewal(permit, id);
    }, () => {
      // A short storage outage can clear before the five-minute lease ends.
      console.warn('[AI usage] Reservation renewal failed. Retrying in one minute.');
    });
  }, 60_000);
  timer.unref();
  permit.renewals ??= new Map();
  permit.renewals.set(id, timer);
}

function stopRenewal(permit: AiUsagePermit, id: string): void {
  clearInterval(permit.renewals?.get(id));
  permit.renewals?.delete(id);
}

/** The request's own hold, unless it was already released. */
function requestHold(permit: AiUsagePermit): string | undefined {
  return permit.reservationReleased ? undefined : permit.reservationId;
}

function markRequestHoldReleased(permit: AiUsagePermit): void {
  if (permit.reservationId) stopRenewal(permit, permit.reservationId);
  permit.reservationReleased = true;
}

export function createAiAdmissionMiddleware(runtime: RuntimeConfig, usage: AiUsageStore): RequestHandler {
  return asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const path = normalizeRoutePath(req.path);
    if (!isAiOperation(req, path)) return next();
    // The client left while its session was being looked up. The events that
    // release a reservation have already passed, so do not make one.
    if (res.destroyed) return;
    const context = req.securityContext;
    if (!context) {
      res.status(500).json({ error: 'AI usage context is unavailable.' });
      return;
    }
    if (context.authMethod === 'service-token' && !req.serviceTokenScopes?.includes('ai:execute')) {
      res.status(403).json({ error: 'Service token lacks required scope: ai:execute.' });
      return;
    }
    const permit = buildPermit(context, req, operationFor(path), runtime, usage);
    if (!permit.unlimited) {
      const estimated = estimateWeightedUnits(JSON.stringify(req.body || {}).length, permit.model);
      if (runtime.quotaMonthlyUnits === null) {
        res.status(429).json({ error: 'AI usage quota exhausted.' });
        return;
      }
      const reservationId = `reserve_${randomUUID()}`;
      const reserved = await usage.tryReserve({
        id: reservationId,
        actorId: permit.actorId,
        workspaceId: permit.workspaceId,
        operation: permit.operation,
        model: permit.model,
        source: permit.source,
        requestId: permit.requestId,
        inputTokens: 0,
        outputTokens: 0,
        weightedUnits: estimated,
      }, runtime.quotaMonthlyUnits);
      if (!reserved) {
        res.status(429).json({ error: 'AI usage quota exhausted.' });
        return;
      }
      permit.reservationId = reservationId;
      if (res.destroyed) return releaseReservation(permit);
      keepReservationAlive(permit, reservationId);
      res.once('finish', () => { void releaseReservation(permit); });
      res.once('close', () => { void releaseReservation(permit); });
    }
    permits.run(permit, next);
  });
}

export function currentAiUsagePermit(): AiUsagePermit | undefined {
  return permits.getStore();
}

export async function runWithAiUsagePermit<T>(permit: AiUsagePermit, operation: () => Promise<T>): Promise<T> {
  const hold = requestHold(permit);
  if (hold) keepReservationAlive(permit, hold);
  try {
    return await permits.run(permit, operation);
  } finally {
    await releaseReservation(permit);
  }
}

/** Reserve an individual provider attempt immediately before the API call. */
export async function beginAiProviderAttempt(input: { model: string; inputCharacters: number }): Promise<string | undefined> {
  const permit = permits.getStore();
  if (!permit || permit.unlimited) return undefined;
  if (!permit.quotaMonthlyUnits || permit.quotaMonthlyUnits <= 0) throw new AiQuotaExceededError();

  const reservationId = `reserve_${randomUUID()}`;
  const inputTokens = estimateTokens(input.inputCharacters);
  // Every call names the request's hold, even if its release has started, and
  // whichever reaches storage first releases it. A call that did not would have
  // the request's own hold counted against it. Releasing twice is harmless.
  const reserved = await permit.usage.tryReserve({
    id: reservationId,
    actorId: permit.actorId,
    workspaceId: permit.workspaceId,
    operation: permit.operation,
    model: input.model,
    source: permit.source,
    requestId: `${permit.requestId}:attempt-reservation`,
    inputTokens,
    outputTokens: 0,
    weightedUnits: weightedTokens(Math.max(1, inputTokens), input.model),
  }, permit.quotaMonthlyUnits, permit.reservationId);
  markRequestHoldReleased(permit);
  if (!reserved) throw new AiQuotaExceededError();
  keepReservationAlive(permit, reservationId);
  return reservationId;
}

/**
 * Charge a finished call. It never throws: the provider has already been paid,
 * so a storage failure must not discard the reply or repeat the call. It marks
 * the permit instead.
 */
export async function recordAiProviderAttempt(input: {
  model: string;
  inputCharacters: number;
  outputCharacters?: number;
  status: AiAttemptStatus;
  attempt: number;
  reservationId?: string;
}): Promise<void> {
  const permit = permits.getStore();
  if (!permit || permit.unlimited) return;
  const inputTokens = estimateTokens(input.inputCharacters);
  const outputTokens = estimateTokens(input.outputCharacters || 0);
  const reservationId = input.reservationId || requestHold(permit);
  if (reservationId) stopRenewal(permit, reservationId);
  const weightedUnits = weightedTokens(inputTokens + outputTokens, input.model);
  const recorded = await permit.usage.record({
    id: `usage_${randomUUID()}`,
    actorId: permit.actorId,
    workspaceId: permit.workspaceId,
    operation: permit.operation,
    model: input.model,
    source: permit.source,
    requestId: `${permit.requestId}:attempt:${input.attempt}`,
    inputTokens,
    outputTokens,
    weightedUnits,
    status: input.status,
  }, reservationId).then(() => true, (error: unknown) => {
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
    console.error(`[AI usage] A finished AI call could not be recorded, so it is missing from the quota (workspace ${permit.workspaceId}, ${input.model}, ${weightedUnits} units, ${input.status}): ${reason}`);
    return false;
  });
  if (recorded) {
    markRequestHoldReleased(permit);
    return;
  }
  permit.usageUnrecorded = true;
  // A call that cost nothing must not leave its hold in the way of a retry.
  if (input.status === 'failed' && input.reservationId) await permit.usage.release(input.reservationId).catch(() => {});
}

/** Give up a hold from `beginAiProviderAttempt` when no call was made with it. */
export async function cancelAiProviderAttempt(reservationId: string | undefined): Promise<void> {
  const permit = permits.getStore();
  if (!permit || !reservationId) return;
  stopRenewal(permit, reservationId);
  await permit.usage.release(reservationId).catch(() => {
    console.warn('[AI usage] A quota hold could not be released. It expires within five minutes.');
  });
}

export async function createServiceAiPermit(
  context: RequestContext,
  usage: AiUsageStore,
  operation: string,
  source = 'mcp',
  quotaMonthlyUnits?: number,
  estimatedUnits = 1,
): Promise<AiUsagePermit> {
  const permit: AiUsagePermit = {
    actorId: context.actor.id,
    workspaceId: context.workspace.id,
    operation,
    model: 'auto',
    source,
    requestId: randomUUID(),
    unlimited: context.mode === 'local-single-user',
    usage,
    quotaMonthlyUnits,
  };
  if (!permit.unlimited) {
    if (!quotaMonthlyUnits) throw new Error('Multi-user AI quota policy is not configured.');
    const reservationId = `reserve_${randomUUID()}`;
    const reserved = await usage.tryReserve({
      id: reservationId,
      actorId: permit.actorId,
      workspaceId: permit.workspaceId,
      operation,
      model: 'auto',
      source,
      requestId: permit.requestId,
      inputTokens: 0,
      outputTokens: 0,
      weightedUnits: estimatedUnits,
    }, quotaMonthlyUnits);
    if (!reserved) throw new AiQuotaExceededError();
    permit.reservationId = reservationId;
  }
  return permit;
}

function buildPermit(context: RequestContext, req: Request, operation: string, runtime: RuntimeConfig, usage: AiUsageStore): AiUsagePermit {
  return {
    actorId: context.actor.id,
    workspaceId: context.workspace.id,
    operation,
    // Only a recognised preference is recorded; free text from the body is not.
    model: roleForPreferredModel(req.body?.preferredModel) ? String(req.body.preferredModel) : 'auto',
    source: context.authMethod === 'service-token' ? 'api-service-token' : 'browser',
    requestId: req.get('x-request-id') || randomUUID(),
    unlimited: runtime.mode === 'local',
    usage,
    quotaMonthlyUnits: runtime.quotaMonthlyUnits ?? undefined,
  };
}

function isAiOperation(req: Request, path: string): boolean {
  // Read-only telemetry, usage, and status endpoints must remain available
  // when a workspace is exhausted; quota admission applies to work that can
  // invoke a provider or enqueue an AI job, not to inspecting its status.
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return false;
  if (req.endpointPolicy === 'ai:execute') return true;
  if (req.method === 'POST' && path.startsWith('/api/ai/') && path !== '/api/ai/route-preview') return true;
  if (req.method === 'POST' && path === '/api/share/quick') return true;
  // Saving a link without enrichment is a repository operation, not an AI
  // operation.  Do not reserve quota (or reject the save) in that mode.
  if (req.method === 'POST' && path === '/api/links') return req.body?.autoAiExtract !== false;
  if (req.method === 'PUT' && /^\/api\/links\/[^/]+$/.test(path)) return true;
  if (path.includes('/merge/')) return req.body?.autoAiExtract === true;
  if (path.includes('/rss/sync') || path.endsWith('/sync')) return true;
  if (req.method === 'POST' && path === '/api/rss/feeds') return req.body?.initialSync !== false;
  if (req.method === 'POST' && path === '/api/rss/opml/import') return req.body?.initialSync !== false;
  return false;
}

function operationFor(path: string): string {
  if (path.includes('/embeddings')) return path.includes('/reindex') ? 'embedding-indexing' : 'embedding-query';
  if (path.includes('/ask')) return 'qa';
  if (path.includes('/cluster')) return 'clustering';
  if (path.includes('/rss/')) return 'rss-processing';
  if (path.includes('/suggest-tags')) return 'auto-tagging';
  return 'extraction';
}

function estimateTokens(characters: number): number {
  return Math.max(0, Math.ceil(characters / 4));
}

function estimateWeightedUnits(characters: number, model: string): number {
  return weightedTokens(Math.max(1, estimateTokens(characters)), model);
}

function weightedTokens(tokens: number, model: string): number {
  const normalized = model.toLowerCase();
  // Helium costs about twice the Flash model that weight 1 was set for.
  const weight = normalized.includes('pro') ? 3 : normalized === 'gemini-helium' ? 2 : normalized.includes('flash-lite') ? 0.5 : 1;
  return tokens * weight;
}

async function releaseReservation(permit: AiUsagePermit): Promise<void> {
  const id = requestHold(permit);
  if (!id) return;
  markRequestHoldReleased(permit);
  await permit.usage.release(id).catch(() => {
    console.warn('[AI usage] A quota hold could not be released. It expires within five minutes.');
  });
}
