import { APICallError } from 'ai';
import type { z } from 'zod';
import {
  ModelRouteDecision,
  ModelTaskType,
  ModelThinkingLevel,
  OrchestrationExecutionTelemetry,
  ModelOrchestratorStats,
  PlatformType,
} from '../src/types';
import { AiQuotaExceededError, beginAiProviderAttempt, cancelAiProviderAttempt, recordAiProviderAttempt } from './aiUsage';
import { RETIRED_GEMINI_MODEL, isLegacyModel, roleForPreferredModel, type AiConfig, type AiRole, type ModelRef, type PreferredModel } from './ai/config';
import { UnusableOutputError, describeProviderError, wasProbablyBilled, type AiRuntime, type ReasoningLevel } from './ai/providers';

const THINKING_TO_REASONING: Partial<Record<ModelThinkingLevel, ReasoningLevel>> = {
  HIGH: 'high',
  LOW: 'low',
  MINIMAL: 'minimal',
};

const ROLE_CARDS: Record<AiRole, { role: string; whenUsed: string; tier: ModelOrchestratorStats['activeModels'][number]['tier'] }> = {
  fast: {
    role: 'Quick metadata, tagging and batch RSS summaries',
    whenUsed: 'URL previews, tag suggestions and background RSS feed summaries.',
    tier: 'Fast Lite',
  },
  standard: {
    role: 'Link extraction and summaries',
    whenUsed: 'Single-link extraction, TL;DR summaries, key takeaways and MCP answers.',
    tier: 'Balanced Flash',
  },
  reasoning: {
    role: 'Ask and topic clusters',
    whenUsed: 'Ask Repo answers and grouping the library into topic clusters.',
    tier: 'Deep Reasoning Pro',
  },
};

/**
 * Whether a failed call is worth retrying once on the same model before
 * falling back. Only rate limits and overload qualify, as before provider
 * support. A timeout is not retried: the provider has usually finished and
 * billed the call, and the same prompt is likely to time out again.
 */
export function isTransientProviderError(err: unknown): boolean {
  if (!APICallError.isInstance(err)) return false;
  // 529 is Anthropic's "overloaded".
  return err.statusCode === 429 || err.statusCode === 503 || err.statusCode === 529;
}

/**
 * USD per 1M tokens on 2026-12-23, from https://ai.google.dev/gemini-api/docs/pricing,
 * https://platform.claude.com/docs/en/about-claude/pricing and
 * https://developers.openai.com/api/docs/pricing.
 */
function modelPrice(model: string, now: Date): { input: number; output: number } | null {
  switch (model) {
    case 'gemini-helium':
      return { input: 1.5, output: 7.5 };
    case 'gemini-3.8-flash':
      // Introductory price until the end of 2026.
      return now < new Date('2027-01-01T00:00:00Z') ? { input: 0.75, output: 3.75 } : { input: 1.5, output: 7.5 };
    case 'gemini-3.5-flash-lite':
      return { input: 0.3, output: 2.5 };
    case 'gemini-3.1-flash-lite':
      return { input: 0.25, output: 1.5 };
    case 'gemini-3.1-pro-preview':
      return { input: 2, output: 12 };
    case 'claude-haiku-5-5':
      return { input: 0.1, output: 0.5 };
    case 'claude-sonnet-5-6':
      return { input: 2, output: 10 };
    case 'gpt-6-luna':
      return { input: 0.1, output: 0.5 };
    case 'gpt-6.1-terra':
      return { input: 1, output: 5 };
    case 'gpt-6.2-sol':
      return { input: 2, output: 10 };
    default:
      return null;
  }
}

/**
 * Rough cost of one call from its text length, about 4 characters per token.
 * Thinking tokens are billed as output but not visible here, so calls with
 * high thinking cost more than this. Undefined for models without a listed price.
 */
export function estimateCostUsd(model: string, inputChars: number, outputChars: number, now = new Date()): number | undefined {
  const price = modelPrice(model, now);
  if (!price) return undefined;
  return (Math.ceil(inputChars / 4) * price.input + Math.ceil(outputChars / 4) * price.output) / 1_000_000;
}

/**
 * Reply size charged when a call may have been billed but no reply arrived.
 * Conservative estimates, in characters (about 4 per token).
 */
const UNSEEN_REPLY_CHARACTERS: Record<AiRole, number> = { fast: 2_000, standard: 8_000, reasoning: 32_000 };

/**
 * Decide whether a failed attempt was probably billed by the provider, and
 * how much reply to charge for it. Returns null when the provider rejected
 * the request or it never arrived, which costs nothing.
 *
 * | Error                                  | Billed? | Charged reply            |
 * | -------------------------------------- | ------- | ------------------------ |
 * | Reply in the wrong format              | yes     | its actual length        |
 * | Timeout or abort while waiting         | likely  | role estimate            |
 * | Empty or unreadable reply              | likely  | role estimate            |
 * | Provider status (4xx, 429, 5xx)        | no      | none                     |
 * | Connection failure (no status)         | no      | none                     |
 */
export function billedOutputCharacters(err: unknown, role: AiRole): number | null {
  if (err instanceof UnusableOutputError) return err.outputCharacters;
  return wasProbablyBilled(err) ? UNSEEN_REPLY_CHARACTERS[role] : null;
}

/**
 * Per-attempt limit by role. High thinking on reasoning models can take
 * longer than 30 s (seen live: Ask on gemini-3.7-flash timed out at 30 s).
 */
export const ROLE_TIMEOUT_MS: Record<AiRole, number> = { fast: 30_000, standard: 30_000, reasoning: 60_000 };

/**
 * Overall budget for one request across retries and fallbacks. Each attempt
 * gets the smaller of its role limit and the time left, so a request ends
 * within this budget; an attempt is not started with under 5 s left.
 */
export const ORCHESTRATION_DEADLINE_MS = 90_000;
const MIN_ATTEMPT_MS = 5_000;

/**
 * Shorter limits for models whose response time varies widely. They apply
 * only while another model is left to try, so the user gets a quick fallback
 * answer instead of a long wait.
 */
const MODEL_TIMEOUT_MS: Readonly<Record<string, number>> = { 'gemini-helium': 30_000 };

/** The time limit for one attempt, before the overall budget is applied. */
export function attemptTimeoutMs(model: string, role: AiRole, hasFallback: boolean): number {
  const limit = ROLE_TIMEOUT_MS[role];
  return hasFallback ? Math.min(limit, MODEL_TIMEOUT_MS[model] ?? limit) : limit;
}

// =========================================================================
// OmniLink multi-tier model routing across AI providers
// =========================================================================

export interface RouteRequestOptions {
  taskType: ModelTaskType;
  url?: string;
  platform?: PlatformType;
  promptText?: string;
  contentLength?: number;
  itemCount?: number;
  hasCodeSnippets?: boolean;
  isBatchOperation?: boolean;
  /** A legacy Gemini model ID from the web UI. Other values are ignored. */
  preferredModel?: PreferredModel | string;
  /** Route to this role regardless of task scoring. */
  role?: AiRole;
  forceThinking?: boolean;
}

export interface OrchestrationResult<T = any> {
  data: T | null;
  rawText: string | null;
  executedModel: string;
  requestedModel: string;
  fallbackUsed: boolean;
  fallbackHops: number;
  latencyMs: number;
  thinkingLevel?: string;
  error?: string;
}

export class ModelOrchestrator {
  private static telemetryLogs: OrchestrationExecutionTelemetry[] = [];
  private static readonly MAX_LOGS = 100;
  private static modelStats: Record<string, { requests: number; errors: number; totalLatencyMs: number; fallbacks: number }> = {};

  /**
   * Pick the role, thinking level and fallback chain for a task. The task
   * scoring below predates provider support and still decides between the
   * fast and standard tiers; the configured models for that role do the work.
   */
  static routeRequest(options: RouteRequestOptions, config: AiConfig | null = null): ModelRouteDecision {
    return this.plan(options, config).decision;
  }

  private static plan(options: RouteRequestOptions, config: AiConfig | null): { decision: ModelRouteDecision; chain: ModelRef[] } {
    const { preferredModel, role: forcedRole, ...rest } = options;
    const scored = this.classify(rest);
    // A legacy Gemini ID means "this exact Gemini model" on Google installs.
    // On other providers, or once retired, the task picks its role instead.
    const requestedRole = roleForPreferredModel(preferredModel);
    const pinnedModel = isLegacyModel(preferredModel) && preferredModel !== RETIRED_GEMINI_MODEL
      && requestedRole && config?.roles[requestedRole][0]?.provider === 'google' ? preferredModel : undefined;
    const preferredRole = pinnedModel ? requestedRole : undefined;
    const role: AiRole = forcedRole
      ?? preferredRole
      ?? (options.taskType === 'deep_reasoning' ? 'reasoning' : scored.complexityTier === 'Low (Lite)' ? 'fast' : 'standard');

    let chain: ModelRef[] = config?.roles[role] ?? [];
    if (pinnedModel && config?.roles[role][0]?.provider === 'google') {
      chain = [{ provider: 'google', model: pinnedModel }, ...chain.filter((ref) => ref.model !== pinnedModel)];
    }

    const decision: ModelRouteDecision = {
      ...scored,
      role,
      selectedModel: chain[0]?.model ?? 'unconfigured',
      fallbackChain: chain.map((ref) => ref.model),
      ...(preferredRole ? { reason: 'User manual override or explicit model preference requested.', isCustomOverride: true } : {}),
    };
    return { decision, chain };
  }

  /** Complexity scoring by task, platform and content size. */
  private static classify(options: Omit<RouteRequestOptions, 'preferredModel' | 'role'>): Omit<ModelRouteDecision, 'role' | 'selectedModel' | 'fallbackChain'> {
    const {
      taskType,
      url = '',
      platform,
      promptText = '',
      contentLength = promptText.length,
      itemCount = 1,
      hasCodeSnippets = false,
      isBatchOperation = false,
      forceThinking = false,
    } = options;

    // 1. Calculate Content & Structural Complexity Score (0 - 100)
    let score = 20;

    // Platform weight
    if (platform === 'paper' || url.includes('arxiv.org') || url.includes('biorxiv.org')) {
      score += 40;
    } else if (platform === 'github' || url.includes('github.com')) {
      score += 30;
    } else if (platform === 'reddit_post' || platform === 'reddit_comment') {
      score += 25;
    } else if (platform === 'youtube' || platform === 'article') {
      score += 20;
    } else if (platform === 'instagram_short' || platform === 'twitter_x') {
      score += 10;
    }

    // Length weight
    if (contentLength > 10000 || itemCount > 10) {
      score += 35;
    } else if (contentLength > 3000 || itemCount > 4) {
      score += 20;
    } else if (contentLength < 400 && itemCount === 1) {
      score -= 10;
    }

    // Code snippets or mathematical content
    if (hasCodeSnippets || promptText.includes('```') || promptText.includes('function') || promptText.includes('class ')) {
      score += 20;
    }

    score = Math.max(5, Math.min(100, score));

    // 2. Select Model and Configuration based on Matrix
    switch (taskType) {
      case 'quick_metadata':
      case 'auto_tagging':
        return {
          taskType,
          reason: 'Ultra-fast sub-second execution, lowest latency, and high cost-efficiency for quick metadata & real-time auto-tagging.',
          complexityScore: Math.min(score, 40),
          complexityTier: 'Low (Lite)',
          thinkingLevel: 'MINIMAL',
        };

      case 'rss_ingestion':
        if (isBatchOperation || score < 45) {
          return {
            taskType,
            reason: 'High-throughput batch RSS feed parsing with ultra-fast latency.',
            complexityScore: score,
            complexityTier: 'Low (Lite)',
            thinkingLevel: 'MINIMAL',
          };
        }
        return {
          taskType,
          reason: 'Deep RSS article extraction requiring structured key takeaways and code formatting.',
          complexityScore: score,
          complexityTier: 'Medium (Standard)',
        };

      case 'deep_reasoning':
        return {
          taskType,
          reason: 'Multi-hop repository clustering and cross-citation conversational reasoning with ThinkingLevel.HIGH.',
          complexityScore: Math.max(score, 80),
          complexityTier: 'High (Deep Reasoning)',
          thinkingLevel: 'HIGH',
        };

      case 'standard_extraction':
      default:
        if (score < 30 && !hasCodeSnippets) {
          return {
            taskType,
            reason: 'Lightweight short content routed to Flash-Lite for instant response.',
            complexityScore: score,
            complexityTier: 'Low (Lite)',
            thinkingLevel: 'MINIMAL',
          };
        }

        return {
          taskType,
          reason: 'Superior balance of speed, extraction accuracy, and structured JSON formatting for link summaries.',
          complexityScore: score,
          complexityTier: 'Medium (Standard)',
          thinkingLevel: forceThinking ? 'HIGH' : undefined,
        };
    }
  }

  /**
   * Run a prompt through the configured provider with routing, one retry on
   * transient errors, and fallback down the role's model chain. Each attempt
   * is admitted and recorded against the workspace AI quota.
   */
  static async executeStructuredPrompt<T = any>(
    ai: AiRuntime | null,
    options: RouteRequestOptions,
    prompt: string,
    schema?: z.ZodType<T>,
    systemInstruction?: string
  ): Promise<OrchestrationResult<T>> {
    const startTime = Date.now();
    const { decision, chain } = this.plan(options, ai?.config ?? null);
    const telemetryId = `orch-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

    if (!ai || chain.length === 0) {
      const duration = Date.now() - startTime;
      this.recordTelemetry({
        id: telemetryId,
        timestamp: new Date().toISOString(),
        taskType: options.taskType,
        requestedModel: decision.selectedModel,
        executedModel: decision.selectedModel,
        latencyMs: duration,
        fallbackUsed: false,
        fallbackHops: 0,
        success: false,
        error: 'No AI provider is configured.',
        targetUrlOrPrompt: '[redacted]',
      });

      return {
        data: null,
        rawText: null,
        executedModel: decision.selectedModel,
        requestedModel: decision.selectedModel,
        fallbackUsed: false,
        fallbackHops: 0,
        latencyMs: duration,
        error: 'No AI provider configured',
      };
    }

    // Thinking applies to the primary model only, as before provider support.
    const reasoning = decision.thinkingLevel ? THINKING_TO_REASONING[decision.thinkingLevel] : undefined;
    // Time limit and unseen-reply charge follow the thinking level. A pinned
    // model can put Ask on the standard role while it still thinks at high.
    const limitRole: AiRole = decision.thinkingLevel === 'HIGH' ? 'reasoning' : decision.role;
    let lastError: string | null = null;
    let fallbackHops = 0;
    // The time budget can end the chain early, so track what actually ran.
    let attemptedModel = chain[0].model;

    for (let i = 0; i < chain.length; i++) {
      if (ORCHESTRATION_DEADLINE_MS - (Date.now() - startTime) < MIN_ATTEMPT_MS) {
        lastError = lastError ?? 'Deadline reached before trying every model.';
        break;
      }
      const current = chain[i];
      const currentModel = current.model;
      const isFallback = i > 0;
      if (isFallback) {
        fallbackHops++;
      }

      // Max 2 attempts per model
      for (let attempt = 0; attempt < 2; attempt++) {
        let providerCompleted = false;
        const remainingMs = () => ORCHESTRATION_DEADLINE_MS - (Date.now() - startTime);
        if (remainingMs() < MIN_ATTEMPT_MS) break;
        // Outside the try: a storage failure here is not a failed AI call, so it
        // must not be charged or sent on to the next model.
        const attemptReservationId = await beginAiProviderAttempt({ model: currentModel, inputCharacters: prompt.length });
        const callBudgetMs = remainingMs();
        if (callBudgetMs < MIN_ATTEMPT_MS) {
          // Making the hold used up the time that was left.
          await cancelAiProviderAttempt(attemptReservationId);
          lastError = lastError ?? 'Deadline reached before trying every model.';
          break;
        }
        try {
          attemptedModel = currentModel;
          const result = await ai.generator.generate<T>({
            model: current,
            prompt,
            system: systemInstruction,
            schema,
            reasoning: i === 0 ? reasoning : undefined,
            timeoutMs: Math.min(attemptTimeoutMs(currentModel, limitRole, i < chain.length - 1), callBudgetMs),
          });
          const rawText = result.text || null;
          providerCompleted = true;
          await recordAiProviderAttempt({
            model: currentModel,
            inputCharacters: prompt.length,
            outputCharacters: rawText?.length || 0,
            status: 'completed',
            attempt: i * 2 + attempt + 1,
            reservationId: attemptReservationId,
          });

          const latencyMs = Date.now() - startTime;
          const estimatedCost = estimateCostUsd(currentModel, prompt.length, rawText?.length || 0);

          this.recordTelemetry({
            id: telemetryId,
            timestamp: new Date().toISOString(),
            taskType: options.taskType,
            requestedModel: decision.selectedModel,
            executedModel: currentModel,
            latencyMs,
            fallbackUsed: isFallback,
            fallbackHops,
            thinkingLevel: decision.thinkingLevel,
            success: true,
            estimatedCostUsd: estimatedCost,
            targetUrlOrPrompt: '[redacted]',
          });

          return {
            data: result.data,
            rawText,
            executedModel: currentModel,
            requestedModel: decision.selectedModel,
            fallbackUsed: isFallback,
            fallbackHops,
            latencyMs,
            thinkingLevel: decision.thinkingLevel,
          };
        } catch (err: any) {
          if (err instanceof AiQuotaExceededError) throw err;
          if (!providerCompleted) {
            const billed = billedOutputCharacters(err, limitRole);
            await recordAiProviderAttempt({
              model: currentModel,
              inputCharacters: prompt.length,
              ...(billed !== null ? { outputCharacters: billed } : {}),
              status: billed !== null ? 'failed_billed' : 'failed',
              attempt: i * 2 + attempt + 1,
              reservationId: attemptReservationId,
            });
          }
          // Never log the error object: it carries the prompt and raw reply.
          const errMsg = describeProviderError(err);
          lastError = errMsg;

          console.warn(
            `[Model Orchestrator] ${current.provider}:${currentModel} (attempt ${attempt + 1}/2) for ${options.taskType}:`,
            errMsg
          );

          if (attempt === 0 && isTransientProviderError(err)) {
            // Short jittered pause before one retry on the same model
            await new Promise((resolve) => setTimeout(resolve, 500 + Math.random() * 400));
            continue;
          }

          // Step down to next model in fallback chain
          break;
        }
      }
    }

    const totalLatency = Date.now() - startTime;
    this.recordTelemetry({
      id: telemetryId,
      timestamp: new Date().toISOString(),
      taskType: options.taskType,
      requestedModel: decision.selectedModel,
      executedModel: attemptedModel,
      latencyMs: totalLatency,
      fallbackUsed: true,
      fallbackHops,
      thinkingLevel: decision.thinkingLevel,
      success: false,
      estimatedCostUsd: 0,
      error: lastError || 'All models in fallback chain failed.',
      targetUrlOrPrompt: '[redacted]',
    });

    return {
      data: null,
      rawText: null,
      executedModel: attemptedModel,
      requestedModel: decision.selectedModel,
      fallbackUsed: true,
      fallbackHops,
      latencyMs: totalLatency,
      error: lastError || 'Orchestration execution failed across all tiers.',
    };
  }

  /**
   * Record telemetry entry & update aggregate stats
   */
  private static recordTelemetry(entry: OrchestrationExecutionTelemetry) {
    this.telemetryLogs.unshift(entry);
    if (this.telemetryLogs.length > this.MAX_LOGS) {
      this.telemetryLogs.pop();
    }

    const stat = (this.modelStats[entry.executedModel] ??= { requests: 0, errors: 0, totalLatencyMs: 0, fallbacks: 0 });
    {
      stat.requests++;
      stat.totalLatencyMs += entry.latencyMs;
      if (!entry.success) stat.errors++;
      if (entry.fallbackUsed) stat.fallbacks++;
    }
  }

  /**
   * Fetch current system metrics, active tiers, and recent execution trace logs
   */
  static getStats(config: AiConfig | null = null): ModelOrchestratorStats {
    let totalReqs = 0;
    let totalLatency = 0;
    let totalFails = 0;
    let totalFallbacks = 0;
    let totalCostUsd = 0;
    const modelBreakdown: Record<string, number> = {};
    const taskBreakdown: Record<string, number> = {};
    const modelCostBreakdown: Record<string, number> = {};

    for (const log of this.telemetryLogs) {
      totalReqs++;
      totalLatency += log.latencyMs;
      if (!log.success) totalFails++;
      if (log.fallbackUsed) totalFallbacks++;

      const cost = log.estimatedCostUsd || 0;
      totalCostUsd += cost;
      modelCostBreakdown[log.executedModel] = (modelCostBreakdown[log.executedModel] || 0) + cost;

      modelBreakdown[log.executedModel] = (modelBreakdown[log.executedModel] || 0) + 1;
      taskBreakdown[log.taskType] = (taskBreakdown[log.taskType] || 0) + 1;
    }

    const activeModels: ModelOrchestratorStats['activeModels'] = [];
    const seen = new Set<string>();
    for (const role of ['fast', 'standard', 'reasoning'] as const) {
      const primary = config?.roles[role][0];
      if (!primary || seen.has(primary.model)) continue;
      seen.add(primary.model);
      const stat = this.modelStats[primary.model];
      activeModels.push({
        id: primary.model,
        name: `${primary.model} (${primary.provider})`,
        role: ROLE_CARDS[role].role,
        whenUsed: ROLE_CARDS[role].whenUsed,
        tier: ROLE_CARDS[role].tier,
        status: (stat?.errors || 0) > 3 ? 'degraded' : 'healthy',
        usageCount: modelBreakdown[primary.model] || 0,
        estimatedCostUsd: modelCostBreakdown[primary.model] || 0,
        avgLatencyMs: stat && stat.requests > 0 ? Math.round(stat.totalLatencyMs / stat.requests) : 0,
      });
    }

    return {
      totalRequests: totalReqs,
      successCount: totalReqs - totalFails,
      failureCount: totalFails,
      fallbackCount: totalFallbacks,
      avgLatencyMs: totalReqs > 0 ? Math.round(totalLatency / totalReqs) : 480,
      totalEstimatedCostUsd: totalCostUsd,
      modelBreakdown,
      taskBreakdown,
      activeModels,
      recentLogs: this.telemetryLogs.slice(0, 30),
    };
  }
}
