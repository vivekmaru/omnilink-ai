/**
 * AI choices saved from the settings screen, combined with the environment.
 *
 * API keys and server URLs are never stored here: they stay in environment
 * variables. An explicit environment variable always wins over a saved
 * choice, and the screen shows that field as locked.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AI_ROLES,
  PROVIDER_IDS,
  ROLE_ENV,
  defaultProvider,
  hasCredentials,
  keyVariable,
  parseModelRef,
  providerPreset,
  resolveAiConfig,
  type AiConfig,
  type AiRole,
  type ProviderId,
} from './config';

// Model IDs as providers write them: "llama3.2:3b", "anthropic/claude-haiku-5-5".
const ModelName = z.string().trim().max(200).regex(/^[A-Za-z0-9._:/@+-]*$/, 'Model names cannot contain spaces.');

export const AiSettingsSchema = z.strictObject({
  provider: z.enum([...PROVIDER_IDS, 'none']),
  /** Empty means the provider's default for that role. */
  models: z.strictObject({ fast: ModelName, standard: ModelName, reasoning: ModelName }),
  /** "provider:model" or "none". Empty only when a server variable fixed it at the time. */
  embedding: ModelName,
});
export type AiSettings = z.infer<typeof AiSettingsSchema>;

/** Parse the stored row; anything unreadable counts as "nothing saved". */
export function parseStoredSettings(value: string | null): AiSettings | null {
  if (!value) return null;
  try {
    const parsed = AiSettingsSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function isSet(env: NodeJS.ProcessEnv, name: string): boolean {
  return Boolean(env[name]?.trim());
}

/** The variable that fixes a field, when the operator has set one. */
export function lockedBy(env: NodeJS.ProcessEnv): { provider?: string; models: Partial<Record<AiRole, string>>; embedding?: string } {
  const models: Partial<Record<AiRole, string>> = {};
  for (const role of AI_ROLES) {
    if (isSet(env, ROLE_ENV[role])) models[role] = ROLE_ENV[role];
    else if (isSet(env, 'OMNILINK_AI_MODEL')) models[role] = 'OMNILINK_AI_MODEL';
  }
  return {
    ...(isSet(env, 'OMNILINK_AI_PROVIDER') ? { provider: 'OMNILINK_AI_PROVIDER' } : {}),
    models,
    ...(isSet(env, 'OMNILINK_EMBEDDING_MODEL') ? { embedding: 'OMNILINK_EMBEDDING_MODEL' } : {}),
  };
}

/**
 * Fill the variables the operator left unset from the saved choices, so one
 * resolver handles both.
 *
 * | Environment                   | Saved     | Result                              |
 * | ----------------------------- | --------- | ----------------------------------- |
 * | OMNILINK_AI_PROVIDER=openai   | anthropic | openai, without the saved models    |
 * | GEMINI_API_KEY only           | anthropic | anthropic (a key is only a default) |
 * | GEMINI_API_KEY only           | nothing   | google                              |
 * | OMNILINK_AI_MODEL=x           | any       | x for every role                    |
 * | no key for the saved embedding | any      | text AI works, search uses keywords |
 */
export function withSavedSettings(env: NodeJS.ProcessEnv, saved: AiSettings | null): NodeJS.ProcessEnv {
  if (!saved) return env;
  const locked = lockedBy(env);
  const merged: NodeJS.ProcessEnv = { ...env };
  if (!locked.provider) merged.OMNILINK_AI_PROVIDER = saved.provider;
  if (!locked.embedding && saved.embedding) {
    // A lost embedding key should not take text AI down with it. "none" also
    // keeps the existing vectors, so nothing is re-indexed when it returns.
    merged.OMNILINK_EMBEDDING_MODEL = missingEmbeddingKey(env, saved) ? 'none' : saved.embedding;
  }
  // Saved models belong to the provider they were chosen for.
  if (merged.OMNILINK_AI_PROVIDER?.trim().toLowerCase() === saved.provider) {
    for (const role of AI_ROLES) {
      if (!locked.models[role] && saved.models[role]) merged[ROLE_ENV[role]] = saved.models[role];
    }
  }
  return merged;
}

/** The variable the saved embedding model needs but this process does not have. */
export function missingEmbeddingKey(env: NodeJS.ProcessEnv, saved: AiSettings | null): string | null {
  if (!saved?.embedding || saved.embedding === 'none') return null;
  const { provider } = parseModelRef(saved.embedding, 'google');
  return hasCredentials(provider, env) ? null : keyVariable(provider);
}

/**
 * Do not store values that came from server variables: they would stay in
 * force as a "choice" after the operator removes the variable.
 */
export function withoutLockedValues(choice: AiSettings, previous: AiSettings | null, env: NodeJS.ProcessEnv): AiSettings {
  const locked = lockedBy(env);
  const kept = previous?.provider === choice.provider ? previous.models : null;
  const models = { ...choice.models };
  for (const role of AI_ROLES) if (locked.models[role]) models[role] = kept?.[role] ?? '';
  return { ...choice, models, embedding: locked.embedding ? previous?.embedding ?? '' : choice.embedding };
}

export interface ProviderOption {
  id: ProviderId;
  /** The key is present in the environment, or none is needed. Not a connection check. */
  ready: boolean;
  /** Variable to set when the provider is not ready. */
  keyVariable: string | null;
  /** Default model per role; null when the provider has none and one is required. */
  defaults: Record<AiRole, string> | null;
  /** Default embedding as "provider:model"; null when the provider has none. */
  embedding: string | null;
}

export interface AiSettingsView {
  editable: true;
  /** Identifies the stored choice, so a save from an outdated page is refused. */
  revision: string;
  provider: ProviderId | 'none';
  models: Record<AiRole, string>;
  embedding: string;
  locked: ReturnType<typeof lockedBy>;
  providers: ProviderOption[];
  /** The models in use, in fallback order; null when AI is off. */
  active: { roles: Record<AiRole, string[]>; embedding: string | null } | null;
  /** Why AI is off despite a provider being chosen. */
  error: string | null;
  /** Why search by meaning is off although a model was saved. */
  warning: string | null;
}

export function describeAiSettings(
  env: NodeJS.ProcessEnv,
  saved: AiSettings | null,
): AiSettingsView {
  const merged = withSavedSettings(env, saved);
  let config: AiConfig | null = null;
  let error: string | null = null;
  try {
    config = resolveAiConfig(merged);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const wanted = merged.OMNILINK_AI_PROVIDER?.trim().toLowerCase();
  const provider = config?.provider
    ?? (PROVIDER_IDS as readonly string[]).find((id) => id === wanted) as ProviderId | undefined
    ?? 'none';
  const models = {} as Record<AiRole, string>;
  for (const role of AI_ROLES) models[role] = (merged[ROLE_ENV[role]] ?? merged.OMNILINK_AI_MODEL ?? '').trim();

  const missingKey = lockedBy(env).embedding ? null : missingEmbeddingKey(env, saved);

  return {
    editable: true,
    revision: createHash('sha256').update(JSON.stringify(saved)).digest('hex').slice(0, 16),
    provider,
    models,
    embedding: config
      ? config.embedding ? `${config.embedding.provider}:${config.embedding.model}` : 'none'
      : merged.OMNILINK_EMBEDDING_MODEL?.trim() || 'none',
    locked: lockedBy(env),
    providers: PROVIDER_IDS.map((id) => {
      const preset = providerPreset(id);
      return {
        id,
        ready: hasCredentials(id, env),
        keyVariable: keyVariable(id),
        defaults: preset ? { fast: preset.roles.fast[0], standard: preset.roles.standard[0], reasoning: preset.roles.reasoning[0] } : null,
        embedding: preset?.embedding ? `${id}:${preset.embedding.model}` : null,
      };
    }),
    active: config
      ? {
          roles: {
            fast: config.roles.fast.map((ref) => ref.model),
            standard: config.roles.standard.map((ref) => ref.model),
            reasoning: config.roles.reasoning.map((ref) => ref.model),
          },
          embedding: config.embedding?.profile ?? null,
        }
      : null,
    error,
    warning: missingKey && config
      ? `Search by meaning is off because ${missingKey} is not set on the server. Your search index is kept.`
      : null,
  };
}

/** The embedding label a set of choices would index with; null for keyword vectors. */
export function embeddingLabel(env: NodeJS.ProcessEnv, saved: AiSettings | null): string | null {
  try {
    return resolveAiConfig(withSavedSettings(env, saved))?.embedding?.profile ?? null;
  } catch {
    return null;
  }
}

/** Store the embedding with its provider, so changing provider later cannot change what it means. */
export function normalizeSettings(input: AiSettings, env: NodeJS.ProcessEnv): AiSettings {
  if (!input.embedding) return input;
  if (input.embedding.toLowerCase() === 'none') return { ...input, embedding: 'none' };
  const fallback = input.provider !== 'none' ? input.provider : defaultProvider(env) ?? 'google';
  const ref = parseModelRef(input.embedding, fallback);
  return { ...input, embedding: `${ref.provider}:${ref.model}` };
}

