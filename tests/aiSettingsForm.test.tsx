// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiSettingsForm } from '../src/components/AiSettingsForm';
import { ApiHttpError, ApiService } from '../src/services/api';
import type { AiSettingsResponse, AiSettingsView } from '../src/types';

const none = { fast: '', standard: '', reasoning: '' };
const gemini: AiSettingsView = {
  editable: true, revision: 'r1', warning: null, provider: 'google', models: none, embedding: 'google:gemini-embedding-001', locked: { models: {} }, error: null,
  active: { roles: { fast: ['g-lite'], standard: ['g-lite'], reasoning: ['g-big'] }, embedding: 'gemini-embedding-001' },
  providers: [
    { id: 'google', ready: true, keyVariable: 'GEMINI_API_KEY', defaults: { fast: 'g-lite', standard: 'g-lite', reasoning: 'g-big' }, embedding: 'google:gemini-embedding-001' },
    { id: 'openai', ready: false, keyVariable: 'OPENAI_API_KEY', defaults: { fast: 'o', standard: 'o', reasoning: 'o' }, embedding: 'openai:text-embedding-3-small' },
    { id: 'anthropic', ready: true, keyVariable: 'ANTHROPIC_API_KEY', defaults: { fast: 'c-small', standard: 'c-small', reasoning: 'c-big' }, embedding: null },
    { id: 'ollama', ready: true, keyVariable: null, defaults: null, embedding: null },
  ],
};

describe('AI settings form', () => {
  let root: Root;
  let container: HTMLDivElement;
  const onSaved = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    onSaved.mockClear();
    vi.spyOn(ApiService, 'getEmbeddingsStatus').mockResolvedValue({ total: 1840, indexed: 1840, unindexed: 0, percentage: 100, model: 'gemini-embedding-001' });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(view: AiSettingsResponse = gemini) {
    vi.spyOn(ApiService, 'getAiSettings').mockResolvedValue(view);
    await act(async () => root.render(<AiSettingsForm onSaved={onSaved} />));
  }
  const byLabel = <T extends HTMLElement>(text: string) => {
    const label = [...container.querySelectorAll('label')].find((item) => item.textContent === text)!;
    return container.querySelector<T>(`[id="${label.htmlFor}"]`)!;
  };
  const button = (text: string) => [...container.querySelectorAll('button')].find((item) => item.textContent === text);
  async function change(element: HTMLInputElement | HTMLSelectElement, value: string) {
    const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value);
      element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
  }

  it('switches provider without giving up the current search index', async () => {
    await render();
    const save = vi.spyOn(ApiService, 'saveAiSettings').mockResolvedValue({ ...gemini, provider: 'anthropic' });
    expect(button('Save changes')!.disabled).toBe(true);
    await change(byLabel('Provider'), 'anthropic');
    expect(byLabel<HTMLInputElement>('Ask and topic clusters').placeholder).toBe('c-big (default)');
    expect(container.textContent).not.toContain('re-indexes');
    await act(async () => button('Save changes')!.click());
    expect(save).toHaveBeenCalledWith({ provider: 'anthropic', models: none, embedding: 'google:gemini-embedding-001' }, 'r1');
    expect(container.textContent).toContain('Saved');
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('says which key to set, and only offers providers that have one', async () => {
    await render();
    expect(byLabel('Provider').querySelector<HTMLOptionElement>('[value=openai]')!.disabled).toBe(true);
    expect(container.textContent).toContain('OPENAI_API_KEY');
  });

  it('requires models for a provider without defaults', async () => {
    await render();
    await change(byLabel('Provider'), 'ollama');
    expect(button('Save changes')!.disabled).toBe(true);
    for (const label of ['Tags and RSS summaries', 'Link summaries', 'Ask and topic clusters']) {
      await change(byLabel<HTMLInputElement>(label), 'llama3.2:3b');
    }
    expect(button('Save changes')!.disabled).toBe(false);
  });

  it('warns how many links a new search model re-indexes', async () => {
    await render();
    await change(byLabel('Search by meaning'), 'other');
    expect(button('Save changes')!.disabled).toBe(true);
    await change(container.querySelector<HTMLInputElement>('[aria-label="Embedding model"]')!, 'ollama:nomic-embed-text');
    expect(container.textContent).toContain('all 1,840 links');
    expect(button('Save changes')!.disabled).toBe(false);
  });

  it('keeps the edits and shows the reason when saving fails', async () => {
    await render();
    vi.spyOn(ApiService, 'saveAiSettings').mockRejectedValue(new Error('anthropic is configured but its API key is not set.'));
    await change(byLabel('Provider'), 'anthropic');
    await act(async () => button('Save changes')!.click());
    expect(container.textContent).toContain('API key is not set');
    expect(byLabel<HTMLSelectElement>('Provider').value).toBe('anthropic');
  });

  it('shows the current settings when another tab saved first', async () => {
    await render();
    vi.spyOn(ApiService, 'saveAiSettings').mockRejectedValue(new ApiHttpError(409, 'These settings were changed somewhere else.'));
    await change(byLabel('Provider'), 'ollama');
    for (const label of ['Tags and RSS summaries', 'Link summaries', 'Ask and topic clusters']) await change(byLabel<HTMLInputElement>(label), 'm');
    vi.mocked(ApiService.getAiSettings).mockResolvedValue({ ...gemini, provider: 'anthropic', revision: 'r2' });
    await act(async () => button('Save changes')!.click());
    expect(byLabel<HTMLSelectElement>('Provider').value).toBe('anthropic');
    expect(container.textContent).toContain('changed somewhere else');
    expect(button('Save changes')!.disabled).toBe(true);
  });

  it('disables fields fixed on the server and names the variable', async () => {
    await render({ ...gemini, locked: { provider: 'OMNILINK_AI_PROVIDER', models: { fast: 'OMNILINK_AI_MODEL_FAST' } } });
    expect(byLabel<HTMLSelectElement>('Provider').disabled).toBe(true);
    expect(byLabel<HTMLInputElement>('Tags and RSS summaries').disabled).toBe(true);
    expect(byLabel<HTMLInputElement>('Link summaries').disabled).toBe(false);
    expect(container.textContent).toContain('Fixed by OMNILINK_AI_PROVIDER');
  });

  it('shows indexing progress, and a way to continue after it stops', async () => {
    const status = { total: 10, indexed: 4, unindexed: 6, percentage: 40, model: 'm' };
    vi.mocked(ApiService.getEmbeddingsStatus).mockResolvedValue({ ...status, indexing: false });
    const start = vi.spyOn(ApiService, 'startIndexing').mockImplementation(async () => {
      vi.mocked(ApiService.getEmbeddingsStatus).mockResolvedValue({ ...status, indexed: 5, indexing: true });
    });
    await render();
    expect(container.textContent).toContain('4 of 10');
    await act(async () => button('Index the rest')!.click());
    expect(start).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Indexing links for search: 5 of 10');
    expect(button('Index the rest')).toBeUndefined();
  });

  it('offers no controls when an administrator manages the settings', async () => {
    await render({ editable: false });
    expect(container.querySelector('select, input, button')).toBeNull();
    expect(ApiService.getEmbeddingsStatus).not.toHaveBeenCalled();
  });
});
