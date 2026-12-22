/**
 * Turns AI provider settings into a configuration. Settings come from the
 * environment; settings.ts fills in choices saved from the settings screen.
 *
 * Generation is configured by role, not by vendor model name:
 *   fast       tagging, quick metadata, batch RSS summaries
 *   standard   link extraction and summaries
 *   reasoning  Ask and topic clusters
 * Embeddings are a separate setting because some providers (Anthropic) have
 * no embedding model, and the hosted app pairs Claude with OpenAI embeddings.
 *
 * With no provider and no key, nothing is configured and every AI feature
 * uses its non-AI fallback. GEMINI_API_KEY on its own still means Google, so
 * installs from before this change keep working unchanged.
 */

export const PROVIDER_IDS = ['google', 'openai', 'anthropic', 'ollama', 'openrouter'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
export type AiRole = 'fast' | 'standard' | 'reasoning';
export const AI_ROLES: readonly AiRole[] = ['fast', 'standard', 'reasoning'];

export interface ModelRef {
  provider: ProviderId;
  model: string;
}

export interface EmbeddingConfig extends ModelRef {
  /** Stored with every vector; search only compares vectors with the same profile. */
  profile: string;
  /** Requested output size, for models that accept one. */
  dimensions?: number;
}

export interface ProviderCredentials {
  apiKey?: string;
  baseURL?: string;
}

export interface AiConfig {
  /** The provider that roles without an explicit `provider:` prefix use. */
  provider: ProviderId;
  /** Ordered fallback chain per role; the first entry is the primary model. */
  roles: Record<AiRole, ModelRef[]>;
  embedding: EmbeddingConfig | null;
  credentials: Partial<Record<ProviderId, ProviderCredentials>>;
}

export class AiConfigError extends Error {}

/** The vector label existing databases already use for Gemini rows. */
export const GEMINI_EMBEDDING_PROFILE = 'gemini-embedding-001';

const OLLAMA_DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

// Checked against Google's model and deprecation pages on 2026-12-22:
// https://ai.google.dev/gemini-api/docs/deprecations
// Live timing the same day: Helium took 4-73 s for tiny requests and
// gemini-3.8-flash was overloaded, so the Flash-Lite models back everything.
// Fallbacks name fixed models; an alias such as gemini-flash-latest could
// resolve to the same overloaded model the chain is falling back from.
const GEMINI_31_LITE = 'gemini-3.1-flash-lite'; // earliest shutdown 2027-05-07
const GEMINI_35_LITE = 'gemini-3.5-flash-lite';
const GEMINI_HELIUM = 'gemini-helium';

type Presets = { roles: Record<AiRole, string[]>; embedding?: { model: string; dimensions?: number } };

const PRESETS: Partial<Record<ProviderId, Presets>> = {
  google: {
    roles: {
      fast: [GEMINI_31_LITE, GEMINI_35_LITE],
      standard: [GEMINI_35_LITE, GEMINI_31_LITE],
      reasoning: [GEMINI_HELIUM, GEMINI_35_LITE, GEMINI_31_LITE],
    },
    embedding: { model: 'gemini-embedding-001', dimensions: 768 },
  },
  // Checked against https://developers.openai.com/api/docs/deprecations on
  // 2026-12-23. gpt-5.4-nano, used before, shuts down on 2027-04-01.
  openai: {
    roles: {
      fast: ['gpt-6-luna', 'gpt-6.1-terra'],
      standard: ['gpt-6-luna', 'gpt-6.1-terra'],
      reasoning: ['gpt-6.2-sol', 'gpt-6.1-terra'],
    },
    embedding: { model: 'text-embedding-3-small' },
  },
  anthropic: {
    roles: {
      fast: ['claude-haiku-5-5'],
      standard: ['claude-haiku-5-5', 'claude-sonnet-5-6'],
      reasoning: ['claude-sonnet-5-6', 'claude-haiku-5-5'],
    },
  },
  // Ollama and OpenRouter serve whatever models the operator chooses, so
  // there is no preset: OMNILINK_AI_MODEL (or a per-role variable) is required.
};

export const ROLE_ENV: Record<AiRole, string> = {
  fast: 'OMNILINK_AI_MODEL_FAST',
  standard: 'OMNILINK_AI_MODEL_STANDARD',
  reasoning: 'OMNILINK_AI_MODEL_REASONING',
};

function isProviderId(value: string): value is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(value);
}

function read(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/**
 * Parse `provider:model` or a bare `model`. Only a known provider name counts
 * as a prefix, because Ollama tags (`llama3.2:3b`) and OpenRouter IDs
 * (`anthropic/claude-haiku-5.5`) contain their own separators.
 */
export function parseModelRef(value: string, defaultProvider: ProviderId): ModelRef {
  const colon = value.indexOf(':');
  if (colon > 0) {
    const prefix = value.slice(0, colon);
    if (isProviderId(prefix)) {
      const model = value.slice(colon + 1).trim();
      if (!model) throw new AiConfigError(`Model name missing in "${value}".`);
      return { provider: prefix, model };
    }
  }
  return { provider: defaultProvider, model: value };
}

export function geminiApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return read(env, 'GEMINI_API_KEY') ?? read(env, 'GOOGLE_API_KEY');
}

function credentialsFor(provider: ProviderId, env: NodeJS.ProcessEnv): ProviderCredentials | undefined {
  switch (provider) {
    case 'google': {
      const apiKey = geminiApiKey(env);
      return apiKey ? { apiKey } : undefined;
    }
    case 'openai': {
      const apiKey = read(env, 'OPENAI_API_KEY');
      return apiKey ? { apiKey } : undefined;
    }
    case 'anthropic': {
      const apiKey = read(env, 'ANTHROPIC_API_KEY');
      return apiKey ? { apiKey } : undefined;
    }
    case 'openrouter': {
      const apiKey = read(env, 'OPENROUTER_API_KEY');
      return apiKey ? { apiKey, baseURL: OPENROUTER_BASE_URL } : undefined;
    }
    case 'ollama':
      // Ollama needs no key. The URL is operator configuration, never user input.
      return { baseURL: read(env, 'OLLAMA_BASE_URL') ?? OLLAMA_DEFAULT_BASE_URL };
  }
}

const KEY_VARIABLE: Record<ProviderId, string | null> = {
  google: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  ollama: null,
};

/** The variable that holds a provider's key; null when it needs none. */
export function keyVariable(provider: ProviderId): string | null {
  return KEY_VARIABLE[provider];
}

export function hasCredentials(provider: ProviderId, env: NodeJS.ProcessEnv): boolean {
  return credentialsFor(provider, env) !== undefined;
}

export function providerPreset(provider: ProviderId): Presets | undefined {
  return PRESETS[provider];
}

/** The provider used when none is chosen: only a Gemini key selects one. */
export function defaultProvider(env: NodeJS.ProcessEnv): ProviderId | null {
  return geminiApiKey(env) ? 'google' : null;
}

function unique(refs: ModelRef[]): ModelRef[] {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = `${ref.provider}:${ref.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function embeddingProfile(ref: ModelRef): string {
  // Keep the label existing Gemini rows carry, so upgrading needs no re-index.
  if (ref.provider === 'google' && ref.model === 'gemini-embedding-001') return GEMINI_EMBEDDING_PROFILE;
  return `${ref.provider}:${ref.model}`;
}

function resolveEmbedding(provider: ProviderId, env: NodeJS.ProcessEnv): EmbeddingConfig | null {
  const setting = read(env, 'OMNILINK_EMBEDDING_MODEL');
  if (setting?.toLowerCase() === 'none') return null;
  if (setting) {
    const ref = parseModelRef(setting, provider);
    if (ref.provider === 'anthropic') {
      throw new AiConfigError('Anthropic has no embedding models. Name another provider for search, such as openai:text-embedding-3-small.');
    }
    const preset = PRESETS[ref.provider]?.embedding;
    const dimensions = preset?.model === ref.model ? preset.dimensions : undefined;
    return { ...ref, profile: embeddingProfile(ref), ...(dimensions ? { dimensions } : {}) };
  }
  const preset = PRESETS[provider]?.embedding;
  if (!preset) return null;
  const ref = { provider, model: preset.model };
  return { ...ref, profile: embeddingProfile(ref), ...(preset.dimensions ? { dimensions: preset.dimensions } : {}) };
}

/**
 * Resolve the configuration, or null when no provider is configured.
 * Throws AiConfigError for settings that are present but unusable, so a
 * typo fails loudly at startup instead of silently disabling AI.
 */
export function resolveAiConfig(env: NodeJS.ProcessEnv = process.env): AiConfig | null {
  const providerSetting = read(env, 'OMNILINK_AI_PROVIDER')?.toLowerCase();
  let provider: ProviderId;
  if (providerSetting === 'none') return null;
  if (providerSetting) {
    if (!isProviderId(providerSetting)) {
      throw new AiConfigError(`OMNILINK_AI_PROVIDER must be one of ${PROVIDER_IDS.join(', ')} or none; got "${providerSetting}".`);
    }
    provider = providerSetting;
  } else {
    const fallback = defaultProvider(env);
    if (!fallback) return null;
    provider = fallback;
  }

  const shared = read(env, 'OMNILINK_AI_MODEL');
  const preset = PRESETS[provider];
  const roles = {} as Record<AiRole, ModelRef[]>;
  for (const role of AI_ROLES) {
    const explicit = read(env, ROLE_ENV[role]) ?? shared;
    const presetChain = (preset?.roles[role] ?? []).map((model) => ({ provider, model }));
    if (explicit) {
      // An explicit model leads; the preset chain stays behind it as fallback.
      roles[role] = unique([parseModelRef(explicit, provider), ...presetChain]);
    } else if (presetChain.length > 0) {
      roles[role] = presetChain;
    } else {
      throw new AiConfigError(`${provider} has no default models. Choose a model for each job in Settings, or set OMNILINK_AI_MODEL (or ${ROLE_ENV[role]}).`);
    }
  }

  const embedding = resolveEmbedding(provider, env);

  const credentials: AiConfig['credentials'] = {};
  const used = new Set<ProviderId>([provider, ...AI_ROLES.flatMap((role) => roles[role].map((ref) => ref.provider))]);
  if (embedding) used.add(embedding.provider);
  for (const id of used) {
    const creds = credentialsFor(id, env);
    if (!creds) throw new AiConfigError(`${id} is configured but its API key is not set. Set ${keyVariable(id)}, then restart the server and any MCP clients.`);
    credentials[id] = creds;
  }

  return { provider, roles, embedding, credentials };
}

/** Model IDs the web UI offered before provider support. Anything else is rejected. */
export const LEGACY_MODEL_ROLES = {
  'gemini-3.1-flash-lite': 'fast',
  'gemini-3.7-flash': 'standard',
  'gemini-flash-latest': 'standard',
  'gemini-3.1-pro-preview': 'reasoning',
} as const satisfies Record<string, AiRole>;
export type PreferredModel = keyof typeof LEGACY_MODEL_ROLES;

/**
 * Retired by Google, which now redirects it to gemini-3.8-flash. Older web
 * clients still send it with every Ask, so it selects nothing.
 */
export const RETIRED_GEMINI_MODEL = 'gemini-3.7-flash';

export function isLegacyModel(value: unknown): value is keyof typeof LEGACY_MODEL_ROLES {
  return typeof value === 'string' && Object.hasOwn(LEGACY_MODEL_ROLES, value);
}

/**
 * Map a client-supplied preference to a role. Requests carry this string
 * unvalidated on some routes, so anything unrecognised is ignored rather
 * than passed to a provider. Role names are not accepted from clients:
 * quota weights do not yet reflect what each role costs on every provider.
 */
export function roleForPreferredModel(value: unknown): AiRole | undefined {
  return isLegacyModel(value) ? LEGACY_MODEL_ROLES[value] : undefined;
}
