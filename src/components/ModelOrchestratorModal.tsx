import React, { useState, useEffect, useRef } from 'react';
import { RefreshCw, X, Zap } from 'lucide-react';
import {
  ModelOrchestratorStats,
  ModelRouteDecision,
  ModelTaskType,
} from '../types';
import { ApiService } from '../services/api';
import { AiSettingsForm } from './AiSettingsForm';

interface ModelOrchestratorModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** 'page' renders inline in the Settings page instead of as a pop-up. */
  variant?: 'modal' | 'page';
}

export const ModelOrchestratorModal: React.FC<ModelOrchestratorModalProps> = ({
  isOpen,
  onClose,
  variant = 'modal',
}) => {
  const [stats, setStats] = useState<ModelOrchestratorStats | null>(null);
  const [aiUsage, setAiUsage] = useState<Awaited<ReturnType<typeof ApiService.getAiUsage>> | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<'models' | 'logs' | 'simulator'>('models');
  
  // Simulator controls are development-only. They are intentionally not
  // enabled from localStorage, which would expose production tooling to users.
  const devMode = import.meta.env.DEV;

  // Simulator Test State (Only active in Dev Mode)
  const [testUrl, setTestUrl] = useState('https://github.com/astral-sh/uv');
  const [testTask, setTestTask] = useState<ModelTaskType>('standard_extraction');
  const [testSnippet, setTestSnippet] = useState('High-performance Python package and project manager written in Rust.');
  const [simulatedDecision, setSimulatedDecision] = useState<ModelRouteDecision | null>(null);
  const [simulating, setSimulating] = useState(false);

  const pending = useRef<AbortController | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const fetchStats = async () => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const deadline = window.setTimeout(() => controller.abort(), 10_000);
    setLoading(true);
    try {
      await Promise.all([
        ApiService.getOrchestratorStats(controller.signal).then(data => {
          if (pending.current !== controller) return;
          setStats(data);
          setUnavailable(false);
        }, () => {
          if (pending.current === controller) setUnavailable(true);
        }),
        ApiService.getAiUsage(controller.signal).then(data => {
          if (pending.current === controller) setAiUsage(data);
        }, () => {
          // Older servers may only support the activity endpoint.
          if (pending.current === controller) setAiUsage(null);
        }),
      ]);
    } finally {
      window.clearTimeout(deadline);
      if (pending.current === controller) {
        pending.current = null;
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    void fetchStats();
    const refreshTimer = window.setInterval(() => {
      if (!document.hidden) void fetchStats();
    }, 5_000);
    return () => {
      window.clearInterval(refreshTimer);
      pending.current?.abort();
      pending.current = null;
    };
  }, [isOpen]);

  const persistedAttempts = stats?.telemetrySource === 'persisted-attempts';

  const runSimulator = async () => {
    setSimulating(true);
    try {
      const decision = await ApiService.previewRoute({
        taskType: testTask,
        url: testUrl,
        promptText: testSnippet,
        contentLength: testSnippet.length,
      });
      setSimulatedDecision(decision);
    } catch (err) {
      console.error('Simulator error:', err);
    } finally {
      setSimulating(false);
    }
  };

  if (!isOpen) return null;
  const isPage = variant === 'page';

  const activityLabel = persistedAttempts ? 'Attempts this month' : 'Recent calls';
  const tabs = [
    { id: 'models', label: 'Models' },
    { id: 'logs', label: 'Activity' },
    { id: 'simulator', label: 'Simulator' },
  ] as const;

  // Only for models with a known price; others show no estimate at all.
  const formatCost = (cost: number) => {
    if (cost < 0.0001) return '< $0.0001';
    return `$${cost.toFixed(4)}`;
  };

  return (
    <div className={isPage ? 'h-full' : 'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-xs'}>
      <div
        id="model-orchestrator-modal"
        role={isPage ? 'region' : 'dialog'}
        aria-modal={isPage ? undefined : true}
        aria-labelledby="model-orchestrator-modal-title"
        className={isPage ? 'h-full flex flex-col overflow-hidden text-slate-900 dark:text-ink' : 'border rounded-2xl w-full max-w-4xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden bg-white dark:bg-surface text-slate-900 dark:text-ink'}
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--card-border)',
        }}
      >
        <div className="flex items-center gap-2 px-4 sm:px-6 py-3 border-b border-ink/10">
          <h2 id="model-orchestrator-modal-title" className="flex-1 text-lg font-semibold tracking-tight text-ink">
            AI models
          </h2>
          <button
            id="orchestrator-refresh-btn"
            onClick={fetchStats}
            disabled={loading}
            className="flex items-center gap-2 min-h-10 px-2 rounded-lg text-sm font-medium text-accent hover:bg-accent/10"
          >
            <RefreshCw aria-hidden="true" className={loading ? 'size-4 motion-safe:animate-spin' : 'size-4'} />
            Refresh
          </button>
          {!isPage && (
            <button
              id="orchestrator-close-btn"
              aria-label="Close AI models"
              onClick={onClose}
              className="grid size-10 place-items-center rounded-lg hover:bg-raised"
            >
              <X className="size-4" />
            </button>
          )}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-6 pb-5 text-sm text-ink">
          {aiUsage && (
            <div className="py-4 border-b border-ink/10 tabular-nums">
              <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
                <span className="font-medium">AI quota</span>
                <span>
                  {aiUsage.used.toLocaleString()} used {aiUsage.limit === null ? '· Unlimited' : 'of ' + aiUsage.limit.toLocaleString()}
                </span>
              </div>
              {aiUsage.limit !== null && (
                <div className="flex flex-wrap gap-x-3 mt-1 text-[var(--ink-muted)]">
                  {aiUsage.remaining !== null && <span>{Math.max(0, aiUsage.remaining).toLocaleString()} units remaining</span>}
                  {!!aiUsage.reserved && <span>{aiUsage.reserved.toLocaleString()} reserved</span>}
                  {aiUsage.resetAt && <span>Resets {new Date(aiUsage.resetAt).toLocaleDateString()}</span>}
                </div>
              )}
            </div>
          )}
          {unavailable ? (
            <p role="status" className="mt-4 text-amber-800 dark:text-amber-300">
              {stats ? 'Couldn’t refresh AI activity. Showing the last successful update.' : 'Couldn’t load AI activity. Select Refresh to try again.'}
            </p>
          ) : !stats && <p role="status" className="mt-4">Loading AI activity…</p>}

          {stats && (
            <div className="py-4">
              {stats.totalRequests === 0 ? (
                <p className="text-[var(--ink-muted)]">
                  {persistedAttempts ? 'No AI attempts recorded this month.' : 'No AI calls recorded since the server started.'}
                </p>
              ) : (
                <dl className="flex flex-wrap gap-x-8 gap-y-3 tabular-nums">
                  <div><dt className="text-[var(--ink-muted)]">{activityLabel}</dt><dd className="font-semibold">{stats.totalRequests.toLocaleString()}</dd></div>
                  <div><dt className="text-[var(--ink-muted)]">Succeeded</dt><dd className="font-semibold">{stats.successCount.toLocaleString()}</dd></div>
                  <div><dt className="text-[var(--ink-muted)]">Failed</dt><dd className="font-semibold">{stats.failureCount.toLocaleString()}</dd></div>
                  {/* Monthly workspace records contain counts only. */}
                  {!persistedAttempts && (
                    <>
                      <div><dt className="text-[var(--ink-muted)]">Average time</dt><dd className="font-semibold">{stats.avgLatencyMs} ms</dd></div>
                      {stats.totalEstimatedCostUsd > 0 && (
                        <div><dt className="text-[var(--ink-muted)]">Estimated cost</dt><dd className="font-semibold">{formatCost(stats.totalEstimatedCostUsd)}</dd></div>
                      )}
                    </>
                  )}
                </dl>
              )}
            </div>
          )}

          <div className="flex flex-wrap gap-x-5 border-b border-ink/10 mb-1">
            {tabs.map(tab => (tab.id !== 'simulator' || devMode) && (
              <button
                key={tab.id}
                id={'orchestrator-tab-' + tab.id}
                onClick={() => setActiveTab(tab.id)}
                aria-pressed={activeTab === tab.id}
                className="min-h-11 font-medium border-b-2 border-transparent text-[var(--ink-muted)] hover:text-accent aria-pressed:border-accent aria-pressed:text-accent"
              >
                {tab.label}
              </button>
            ))}
          </div>

          {activeTab === 'models' && <AiSettingsForm onSaved={() => void fetchStats()} />}

          {activeTab === 'models' && stats && (
            <ul aria-label="Current models" className="divide-y divide-ink/10">
              {stats.activeModels.map(model => (
                <li key={model.id} className="py-4">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <h3 className="font-semibold">{model.name}</h3>
                    {model.usageCount > 0 && (
                      <span className="tabular-nums text-accent">
                        {model.usageCount.toLocaleString()} {persistedAttempts ? 'attempt' : 'call'}{model.usageCount === 1 ? '' : 's'}
                        {!persistedAttempts && <> · {model.avgLatencyMs} ms avg</>}
                        {!persistedAttempts && model.estimatedCostUsd > 0 && <> · {formatCost(model.estimatedCostUsd)} est.</>}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 leading-relaxed text-[var(--ink-muted)]">{model.role}</p>
                </li>
              ))}
              {!stats.activeModels.length && <li className="py-4 text-[var(--ink-muted)]">No AI models in use.</li>}
            </ul>
          )}

          {activeTab === 'logs' && stats && (
            <ol className="divide-y divide-ink/10">
              {stats.recentLogs.map(log => (
                <li key={log.id} className="py-3 space-y-1 [overflow-wrap:anywhere]">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <span className="font-medium first-letter:uppercase">{log.taskType.replaceAll('_', ' ')}</span>
                    <span className={log.success ? 'text-accent' : 'text-rose-700 dark:text-rose-300'}>
                      {log.success ? 'Succeeded' : 'Failed'}
                    </span>
                  </div>
                  <div className="flex flex-wrap justify-between gap-x-3 text-[var(--ink-muted)]">
                    <span>{log.executedModel}{log.thinkingLevel && ' · ' + log.thinkingLevel}</span>
                    <time dateTime={log.timestamp}>{new Date(log.timestamp).toLocaleString()}</time>
                  </div>
                  {!persistedAttempts && (
                    <p className="tabular-nums text-[var(--ink-muted)]">
                      {log.latencyMs} ms{!!log.estimatedCostUsd && ' · ' + formatCost(log.estimatedCostUsd) + ' est.'}
                    </p>
                  )}
                </li>
              ))}
              {!stats.recentLogs.length && <li className="py-4 text-[var(--ink-muted)]">Recent AI activity will appear here.</li>}
            </ol>
          )}

          {/* TAB 3: Route Simulator (Gated behind DEV_MODE) */}
          {devMode && activeTab === 'simulator' && (
            <div className="space-y-5">
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs text-amber-700 dark:text-amber-400">
                <strong>Developer Tool:</strong> This simulator allows you to test the heuristic complexity scoring algorithm against mock inputs.
              </div>

              <div className="bg-black/[0.02] dark:bg-white/[0.02] border border-black/10 dark:border-white/10 rounded-xl p-5 space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Task Type
                    </label>
                    <select
                      value={testTask}
                      onChange={(e) => setTestTask(e.target.value as ModelTaskType)}
                      className="w-full bg-white dark:bg-surface border border-black/10 dark:border-white/10 text-slate-900 dark:text-ink rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-accent"
                    >
                      <option value="quick_metadata">Quick Metadata / Title Preview</option>
                      <option value="auto_tagging">Smart Auto-Tagging & Suggestions</option>
                      <option value="standard_extraction">Standard Link Ingestion & Summary</option>
                      <option value="deep_reasoning">Repository Clustering & Ask Repo</option>
                      <option value="rss_ingestion">RSS Feed Item Ingestion</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Sample URL
                    </label>
                    <input
                      type="text"
                      value={testUrl}
                      onChange={(e) => setTestUrl(e.target.value)}
                      placeholder="https://..."
                      className="w-full bg-white dark:bg-surface border border-black/10 dark:border-white/10 text-slate-900 dark:text-ink rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-accent"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Content Excerpt / Prompt Context
                  </label>
                  <textarea
                    rows={2}
                    value={testSnippet}
                    onChange={(e) => setTestSnippet(e.target.value)}
                    placeholder="Enter context, code snippets, or user prompt..."
                    className="w-full bg-white dark:bg-surface border border-black/10 dark:border-white/10 text-slate-900 dark:text-ink rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-accent"
                  />
                </div>

                <button
                  id="orchestrator-eval-btn"
                  onClick={runSimulator}
                  disabled={simulating}
                  className="w-full py-2 bg-accent hover:bg-accent-hover text-on-accent rounded-xl text-xs font-semibold shadow-xs transition-colors flex items-center justify-center gap-2"
                >
                  {simulating ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Zap className="w-3.5 h-3.5" />}
                  Evaluate Model Selection
                </button>
              </div>

              {simulatedDecision && (
                <div className="bg-black/[0.03] dark:bg-white/[0.03] border border-accent/30 rounded-xl p-5 space-y-4">
                  <div className="flex items-center justify-between border-b border-black/10 dark:border-white/10 pb-3">
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-slate-500 dark:text-slate-400">Selected Model:</span>
                      <span className="px-2.5 py-0.5 bg-accent/10 border border-accent/20 text-accent rounded-md text-xs font-semibold">
                        {simulatedDecision.selectedModel}
                      </span>
                      {simulatedDecision.thinkingLevel && (
                        <span className="px-2 py-0.5 bg-amber-500/10 border border-amber-500/20 text-amber-600 dark:text-amber-400 rounded text-xs font-semibold">
                          Thinking: {simulatedDecision.thinkingLevel}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-slate-500 dark:text-slate-400">Complexity Score:</span>
                      <span className="px-2 py-0.5 bg-black/10 dark:bg-white/10 text-slate-800 dark:text-slate-200 text-xs font-medium rounded">
                        {simulatedDecision.complexityScore} / 100 ({simulatedDecision.complexityTier})
                      </span>
                    </div>
                  </div>

                  <div>
                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 block mb-1">
                      Routing Rationale:
                    </span>
                    <p className="text-xs text-slate-600 dark:text-slate-400 bg-white dark:bg-surface p-3 rounded-lg border border-black/10 dark:border-white/10 leading-relaxed">
                      {simulatedDecision.reason}
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {!isPage && (
          <div className="flex justify-end px-6 py-3 border-t border-ink/10">
            <button id="orchestrator-done-btn" onClick={onClose} className="px-4 py-2 bg-raised hover:bg-raised-hover rounded-lg font-medium">
              Done
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
