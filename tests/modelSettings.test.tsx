// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelOrchestratorModal } from '../src/components/ModelOrchestratorModal';
import { ApiService } from '../src/services/api';
import type { ModelOrchestratorStats } from '../src/types';

const idle: ModelOrchestratorStats = {
  totalRequests: 0, successCount: 0, failureCount: 0, fallbackCount: 0,
  avgLatencyMs: 480, totalEstimatedCostUsd: 0, taskBreakdown: {}, modelBreakdown: {},
  activeModels: [{
    id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite', role: 'Tagging',
    whenUsed: 'Suggesting tags', tier: 'Fast Lite', status: 'healthy',
    usageCount: 0, avgLatencyMs: 320, estimatedCostUsd: 0,
  }],
  recentLogs: [],
};

describe('AI models settings', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    vi.spyOn(ApiService, 'getAiUsage').mockResolvedValue({ used: 0, limit: null, remaining: null });
    // The settings form has its own tests; keep it to one line here.
    vi.spyOn(ApiService, 'getAiSettings').mockResolvedValue({ editable: false } as any);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render() {
    await act(async () => root.render(<ModelOrchestratorModal isOpen variant="page" onClose={vi.fn()} />));
  }

  async function click(id: string) {
    await act(async () => container.querySelector<HTMLButtonElement>('#orchestrator-' + id)!.click());
  }

  it('shows the catalog without reporting server defaults as measurements or connection status', async () => {
    vi.spyOn(ApiService, 'getOrchestratorStats').mockResolvedValue(idle);
    await render();
    expect(container.textContent).toContain('No AI calls recorded');
    expect(container.textContent).toContain('Gemini 3.1 Flash Lite');
    expect(container.textContent).not.toMatch(/320|480|100%|Connected|Active|\$/);
  });

  it('shows counts alone for workspace attempts, including individual logs', async () => {
    const model = idle.activeModels[0];
    vi.spyOn(ApiService, 'getOrchestratorStats').mockResolvedValue({
      ...idle, telemetrySource: 'persisted-attempts', totalRequests: 1, successCount: 1,
      avgLatencyMs: 0, activeModels: [{ ...model, usageCount: 1, avgLatencyMs: 0 }],
      recentLogs: [{
        id: 'one', timestamp: '2026-04-01T10:00:00Z', taskType: 'auto_tagging',
        requestedModel: model.id, executedModel: model.id, latencyMs: 0,
        fallbackUsed: false, fallbackHops: 0, success: true,
      }],
    });
    await render();
    expect(container.textContent).toContain('Attempts this month');
    expect(container.textContent).toContain('1 attempt');
    expect(container.textContent).not.toMatch(/0 ms|\$/);
    await click('tab-logs');
    expect(container.textContent).toContain('auto tagging');
    expect(container.textContent).not.toMatch(/0 ms|\$/);
  });

  it('distinguishes an initial failure from a failed refresh and retains the last readings', async () => {
    vi.spyOn(ApiService, 'getOrchestratorStats')
      .mockRejectedValueOnce(new Error())
      .mockResolvedValueOnce({ ...idle, totalRequests: 1, successCount: 1, avgLatencyMs: 123 })
      .mockRejectedValueOnce(new Error());
    await render();
    expect(container.textContent).toContain('Couldn’t load');
    expect(container.textContent).not.toContain('No AI calls');
    await click('refresh-btn');
    expect(container.textContent).toContain('123 ms');
    expect(container.textContent).not.toContain('320');
    await click('refresh-btn');
    expect(container.textContent).toContain('last successful update');
    expect(container.textContent).toContain('123 ms');
  });
});
