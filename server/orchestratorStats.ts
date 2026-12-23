import type { AiUsageStore } from './storage/aiUsage';
import type { ModelOrchestratorStats, OrchestrationExecutionTelemetry } from '../src/types';

/** Monthly workspace attempts survive restarts and never fall back to shared logs. */
export async function getPersistedOrchestratorStats(
  usage: AiUsageStore,
  workspaceId: string,
  catalog: ModelOrchestratorStats,
  now = new Date(),
): Promise<ModelOrchestratorStats> {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  const { groups, recent } = await usage.getAttemptStats(workspaceId, monthStart, nextMonth);
  const modelBreakdown: Record<string, number> = Object.create(null);
  const taskBreakdown: Record<string, number> = Object.create(null);
  const failures: Record<string, number> = Object.create(null);
  let successCount = 0;
  let failureCount = 0;
  for (const { model, operation, status, attempts } of groups) {
    modelBreakdown[model] = (modelBreakdown[model] || 0) + attempts;
    taskBreakdown[operation] = (taskBreakdown[operation] || 0) + attempts;
    if (status === 'completed') successCount += attempts;
    else {
      failureCount += attempts;
      failures[model] = (failures[model] || 0) + attempts;
    }
  }
  return {
    telemetrySource: 'persisted-attempts',
    totalRequests: successCount + failureCount,
    successCount,
    failureCount,
    // The ledger does not store timing, cost, or fallback-chain metadata.
    // Do not mix in another workspace's in-memory measurements.
    fallbackCount: 0,
    avgLatencyMs: 0,
    totalEstimatedCostUsd: 0,
    modelBreakdown,
    taskBreakdown,
    activeModels: catalog.activeModels.map((model) => ({
      id: model.id,
      name: model.name,
      role: model.role,
      whenUsed: model.whenUsed,
      tier: model.tier,
      costPer1kTokens: model.costPer1kTokens,
      status: !modelBreakdown[model.id] ? 'standby' : failures[model.id] > 3 ? 'degraded' : 'healthy',
      usageCount: modelBreakdown[model.id] || 0,
      avgLatencyMs: 0,
      estimatedCostUsd: 0,
    })),
    recentLogs: recent.map((record) => ({
      id: record.id,
      timestamp: record.createdAt,
      taskType: record.operation as OrchestrationExecutionTelemetry['taskType'],
      requestedModel: record.model as OrchestrationExecutionTelemetry['requestedModel'],
      executedModel: record.model as OrchestrationExecutionTelemetry['executedModel'],
      latencyMs: 0,
      fallbackUsed: false,
      fallbackHops: 0,
      success: record.status === 'completed',
      tokenEstimate: record.inputTokens + record.outputTokens,
      targetUrlOrPrompt: '[redacted]',
      error: record.status === 'completed' ? undefined : 'Provider attempt failed.',
    })),
  };
}
