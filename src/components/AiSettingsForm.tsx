import React, { useCallback, useEffect, useId, useState } from 'react';
import { ApiHttpError, ApiService } from '../services/api';
import type {
  AiProviderId, AiRole, AiSettingsChoice, AiSettingsView, AiTestResult, EmbeddingsStatusResponse,
} from '../types';

const PROVIDER_NAMES: Record<AiProviderId, string> = {
  google: 'Google Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
  ollama: 'Ollama',
  openrouter: 'OpenRouter',
};

const JOBS: { role: AiRole; label: string }[] = [
  { role: 'fast', label: 'Tags and RSS summaries' },
  { role: 'standard', label: 'Link summaries' },
  { role: 'reasoning', label: 'Ask and topic clusters' },
];

const NO_MODELS: AiSettingsChoice['models'] = { fast: '', standard: '', reasoning: '' };
const OTHER = 'other';
const POLL_MS = 4_000;

const field = 'w-full min-h-11 rounded-lg border border-[var(--input-border)] bg-surface px-3 py-2 text-base text-ink disabled:opacity-60 focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent';
const hint = 'mt-1 text-[var(--ink-muted)]';
const secondary = 'min-h-11 px-4 rounded-lg font-medium border border-[var(--card-border)] hover:bg-raised disabled:opacity-50';

function choiceOf({ provider, models, embedding }: AiSettingsChoice): AiSettingsChoice {
  return { provider, models: { ...models }, embedding };
}

/** Links are only re-indexed for a real change of model, so keep the current one where possible. */
function choiceForProvider(view: AiSettingsView, provider: AiSettingsChoice['provider']): AiSettingsChoice {
  if (provider === view.provider) return choiceOf(view);
  const ownEmbedding = view.providers.find((item) => item.id === provider)?.embedding;
  const embedding = view.locked.embedding || view.embedding !== 'none' ? view.embedding : ownEmbedding ?? 'none';
  return { provider, models: { ...NO_MODELS }, embedding };
}

function embeddingName(value: string): string {
  const [provider, ...rest] = value.split(':');
  const name = PROVIDER_NAMES[provider as AiProviderId];
  return name && rest.length ? `${rest.join(':')} (${name})` : value;
}

export const AiSettingsForm: React.FC<{ onSaved: () => void }> = ({ onSaved }) => {
  const id = useId();
  const [view, setView] = useState<AiSettingsView | null>(null);
  const [managed, setManaged] = useState(false);
  const [draft, setDraft] = useState<AiSettingsChoice | null>(null);
  const [customEmbedding, setCustomEmbedding] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const [results, setResults] = useState<AiTestResult[] | null>(null);
  const [index, setIndex] = useState<EmbeddingsStatusResponse | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await ApiService.getAiSettings();
      if (next.editable === false) {
        setManaged(true);
        return;
      }
      setView(next);
      setDraft(choiceOf(next));
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  const loadIndex = useCallback(async () => {
    try {
      setIndex(await ApiService.getEmbeddingsStatus());
    } catch {
      setIndex(null);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const editable = view !== null;
  useEffect(() => {
    if (!editable) return;
    void loadIndex();
    const timer = window.setInterval(() => { if (!document.hidden) void loadIndex(); }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [editable, loadIndex]);

  if (loadFailed) {
    return (
      <p role="status" className="py-4">
        AI settings aren’t available right now.{' '}
        <button type="button" onClick={() => void load()} className="font-medium text-accent hover:underline">Try again</button>
      </p>
    );
  }
  if (managed) {
    return <p className="py-4 text-[var(--ink-muted)]">The provider and models are set by the server administrator.</p>;
  }
  if (!view || !draft) return <p role="status" className="py-4">Loading AI settings…</p>;

  const provider = view.providers.find((item) => item.id === draft.provider);
  const missingKeys = view.providers.filter((item) => !item.ready).map((item) => item.keyVariable).filter(Boolean);
  const changed = JSON.stringify(draft) !== JSON.stringify(choiceOf(view));
  const missingModel = provider && !provider.defaults && JOBS.some(({ role }) => !draft.models[role].trim());
  const missingEmbedding = !draft.embedding.trim();
  const incomplete = Boolean(missingModel || missingEmbedding);
  const embeddingChanged = draft.embedding !== view.embedding;
  const embeddingOptions = [...new Set([
    ...view.providers.filter((item) => item.ready && item.embedding).map((item) => item.embedding!),
    ...(view.embedding !== 'none' ? [view.embedding] : []),
  ])];

  const edit = (next: AiSettingsChoice) => {
    setDraft(next);
    setMessage(null);
    setResults(null);
  };

  const run = async (kind: 'save' | 'test', action: () => Promise<void>) => {
    setBusy(kind);
    setMessage(null);
    setResults(null);
    try {
      await action();
    } catch (err) {
      // Saved in another tab or window since this page loaded.
      if (err instanceof ApiHttpError && err.status === 409 && kind === 'save') {
        setCustomEmbedding(false);
        await load();
      }
      setMessage({ error: true, text: err instanceof Error ? err.message : 'Something went wrong. Try again.' });
    } finally {
      setBusy(null);
    }
  };

  const save = () => run('save', async () => {
    const next = await ApiService.saveAiSettings(draft, view.revision);
    setView(next);
    setDraft(choiceOf(next));
    setCustomEmbedding(false);
    setMessage({ error: false, text: 'Saved. The new settings are in use now.' });
    onSaved();
    void loadIndex();
  });

  const test = () => run('test', async () => setResults(await ApiService.testAiSettings(draft)));

  const startIndexing = async () => {
    try {
      await ApiService.startIndexing();
      await loadIndex();
    } catch (err) {
      setMessage({ error: true, text: err instanceof Error ? err.message : 'Couldn’t start indexing.' });
    }
  };

  return (
    <form
      className="py-4 space-y-5 max-w-2xl border-b border-ink/10"
      onSubmit={(event) => { event.preventDefault(); void save(); }}
    >
      {view.error && (
        <p role="alert" className="text-rose-700 dark:text-rose-300">AI is off: {view.error}</p>
      )}
      {view.warning && <p role="alert" className="text-amber-800 dark:text-amber-300">{view.warning}</p>}

      <div>
        <label htmlFor={`${id}-provider`} className="block mb-1 font-medium">Provider</label>
        <select
          id={`${id}-provider`}
          value={draft.provider}
          disabled={Boolean(view.locked.provider) || busy !== null}
          onChange={(event) => {
            setCustomEmbedding(false);
            edit(choiceForProvider(view, event.target.value as AiSettingsChoice['provider']));
          }}
          className={field}
        >
          <option value="none">None (AI off)</option>
          {view.providers.map((item) => (
            <option key={item.id} value={item.id} disabled={!item.ready}>
              {PROVIDER_NAMES[item.id]}{item.ready ? '' : ' (needs a key)'}
            </option>
          ))}
        </select>
        {view.locked.provider ? (
          <p className={hint}>Fixed by {view.locked.provider} on the server.</p>
        ) : missingKeys.length > 0 && (
          <p className={hint}>
            To use another provider, set its key on the server ({missingKeys.join(', ')}), then restart the server and any MCP clients.
          </p>
        )}
      </div>

      {draft.provider === 'none' ? (
        <p className="text-[var(--ink-muted)]">
          With AI off, tags and summaries use simple rules and search matches keywords.
        </p>
      ) : (
        <>
          <fieldset className="space-y-3">
            <legend className="mb-1 font-medium">Models</legend>
            {JOBS.map(({ role, label }) => {
              const lock = view.locked.models[role];
              const fallback = provider?.defaults?.[role];
              return (
                <div key={role} className="grid gap-x-4 gap-y-1 sm:grid-cols-[13rem_1fr] sm:items-center">
                  <label htmlFor={`${id}-${role}`}>{label}</label>
                  <input
                    id={`${id}-${role}`}
                    type="text"
                    value={draft.models[role]}
                    disabled={Boolean(lock) || busy !== null}
                    required={!fallback}
                    spellCheck={false}
                    autoCapitalize="none"
                    autoComplete="off"
                    placeholder={fallback ? `${fallback} (default)` : 'Model name'}
                    onChange={(event) => edit({ ...draft, models: { ...draft.models, [role]: event.target.value } })}
                    className={field}
                  />
                  {lock && <p className="sm:col-start-2 text-[var(--ink-muted)]">Fixed by {lock} on the server.</p>}
                </div>
              );
            })}
          </fieldset>

          <div>
            <label htmlFor={`${id}-embedding`} className="block mb-1 font-medium">Search by meaning</label>
            <select
              id={`${id}-embedding`}
              value={customEmbedding ? OTHER : draft.embedding}
              disabled={Boolean(view.locked.embedding) || busy !== null}
              onChange={(event) => {
                const other = event.target.value === OTHER;
                setCustomEmbedding(other);
                edit({ ...draft, embedding: other ? '' : event.target.value });
              }}
              className={field}
            >
              {embeddingOptions.map((value) => <option key={value} value={value}>{embeddingName(value)}</option>)}
              <option value="none">Off (match keywords only)</option>
              <option value={OTHER}>Another model…</option>
            </select>
            {customEmbedding && (
              <input
                type="text"
                aria-label="Embedding model"
                value={draft.embedding}
                disabled={busy !== null}
                spellCheck={false}
                autoCapitalize="none"
                autoComplete="off"
                placeholder="ollama:nomic-embed-text"
                onChange={(event) => edit({ ...draft, embedding: event.target.value })}
                className={`${field} mt-2`}
              />
            )}
            {view.locked.embedding ? (
              <p className={hint}>Fixed by {view.locked.embedding} on the server.</p>
            ) : embeddingChanged && draft.embedding === 'none' ? (
              <p className={hint}>Your existing search index is kept in case you turn this back on.</p>
            ) : embeddingChanged && !missingEmbedding && (
              <p className={hint}>
                Saving re-indexes {index ? `all ${index.total.toLocaleString()} links` : 'every link'} with this model, which your provider may charge for.
                Until a link is re-indexed, search finds it by keywords only.
              </p>
            )}
          </div>
        </>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={!changed || incomplete || busy !== null}
          className="min-h-11 px-4 rounded-lg font-semibold bg-accent hover:bg-accent-hover text-on-accent disabled:opacity-50"
        >
          {busy === 'save' ? 'Saving…' : 'Save changes'}
        </button>
        {draft.provider !== 'none' && (
          <>
            <button type="button" onClick={() => void test()} disabled={incomplete || busy !== null} className={secondary}>
              {busy === 'test' ? 'Testing…' : 'Test models'}
            </button>
            <span className="text-[var(--ink-muted)]">Makes one small call per model. Your provider may charge for it.</span>
          </>
        )}
      </div>

      <div aria-live="polite" className="space-y-3 empty:hidden">
        {message && <p className={message.error ? 'text-rose-700 dark:text-rose-300' : 'text-accent'}>{message.text}</p>}
        {results && (
          <ul className="space-y-1">
            {results.map((result) => (
              <li key={`${result.target}-${result.model}`} className="[overflow-wrap:anywhere]">
                <span className="font-medium">{result.model}</span>{result.target === 'embedding' && ' (search)'}:{' '}
                <span className={result.ok ? 'text-accent' : 'text-rose-700 dark:text-rose-300'}>
                  {result.ok ? 'works' : 'failed'}
                </span>
                <span className="tabular-nums"> in {result.seconds.toFixed(1)} s</span>
                {result.error && <p className="text-[var(--ink-muted)]">{result.error}</p>}
              </li>
            ))}
          </ul>
        )}
      </div>

      {view.active?.embedding && index && index.unindexed > 0 && (
        <div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="tabular-nums">
              {index.indexing ? 'Indexing links for search: ' : 'Links indexed for search: '}
              {index.indexed.toLocaleString()} of {index.total.toLocaleString()}
            </p>
            {!index.indexing && (
              <button type="button" onClick={() => void startIndexing()} className={secondary}>Index the rest</button>
            )}
          </div>
          <progress
            aria-label="Links indexed for search"
            className="mt-2 block h-1.5 w-full accent-[var(--color-accent)]"
            max={index.total}
            value={index.indexed}
          />
        </div>
      )}
    </form>
  );
};
