/**
 * The only place the server builds AI provider clients. Every generation and
 * embedding call in the app goes through `createAiRuntime`, so timeouts,
 * retries and schema handling are decided once here. Keep it that way:
 * tests/outboundInventory.test.ts fails if a provider client is created in
 * any other file.
 */
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { APICallError, InvalidResponseDataError, NoObjectGeneratedError, NoOutputGeneratedError, Output, embed, embedMany, generateText } from 'ai';
import type { EmbeddingModel, LanguageModel } from 'ai';
import { z } from 'zod';
import type { AiConfig, EmbeddingConfig, ModelRef, ProviderId } from './config';

export const PROVIDER_TIMEOUT_MS = 30_000;

/** Provider-neutral thinking hint. Each provider maps it to its own setting. */
export type ReasoningLevel = 'minimal' | 'low' | 'medium' | 'high';

export interface GenerateRequest<T> {
  model: ModelRef;
  prompt: string;
  system?: string;
  /** With a schema the reply is parsed and validated; without one it is plain text. */
  schema?: z.ZodType<T>;
  reasoning?: ReasoningLevel;
  /** Per-call limit; defaults to PROVIDER_TIMEOUT_MS. */
  timeoutMs?: number;
}

export interface GenerateResult<T> {
  text: string;
  data: T | null;
}

/**
 * One call to one model. No retries and no fallback: the orchestrator owns
 * those, so each attempt is admitted and recorded against the AI quota.
 */
export interface AiGenerator {
  generate<T>(request: GenerateRequest<T>): Promise<GenerateResult<T>>;
}

export interface AiEmbedder {
  /** Label stored with each vector; vectors are only compared within one profile. */
  readonly profile: string;
  /** Model name recorded against the AI quota. */
  readonly model: string;
  embed(text: string): Promise<number[]>;
  /**
   * Embed several texts in one provider call, in order. Callers keep batches
   * within EMBEDDING_BATCH, so one call here is one call to meter.
   */
  embedMany(texts: string[]): Promise<number[][]>;
}

/**
 * Batch size for indexing. Google accepts 100 texts a call and OpenAI 2,048
 * texts or 300,000 tokens; this stays well inside both, and small enough to
 * finish within the timeout.
 */
export const EMBEDDING_BATCH = { links: 50, characters: 40_000 } as const;

export interface AiRuntime {
  config: AiConfig;
  generator: AiGenerator;
  embedder: AiEmbedder | null;
}

export type ProviderClient = {
  languageModel(modelId: string): LanguageModel;
  embeddingModel?(modelId: string): EmbeddingModel;
};

// OpenAI-compatible servers (Ollama, OpenRouter) differ in JSON schema
// support, and this adapter does not add the schema to the prompt itself.
const OPENAI_COMPATIBLE: ReadonlySet<ProviderId> = new Set(['ollama', 'openrouter']);

export type ClientFactory = (provider: ProviderId, config: AiConfig) => ProviderClient;

/** `fetchImpl` lets tests capture the real request each provider package builds. */
export function buildClient(provider: ProviderId, config: AiConfig, fetchImpl?: typeof globalThis.fetch): ProviderClient {
  const creds = config.credentials[provider] ?? {};
  const transport = fetchImpl ? { fetch: fetchImpl } : {};
  switch (provider) {
    case 'google': {
      const client = createGoogleGenerativeAI({ apiKey: creds.apiKey, ...transport });
      return { languageModel: (id) => client(id), embeddingModel: (id) => client.embeddingModel(id) };
    }
    case 'openai': {
      const client = createOpenAI({ apiKey: creds.apiKey, ...transport });
      return { languageModel: (id) => client(id), embeddingModel: (id) => client.embeddingModel(id) };
    }
    case 'anthropic': {
      const client = createAnthropic({ apiKey: creds.apiKey, ...transport });
      return { languageModel: (id) => client(id) };
    }
    case 'ollama':
    case 'openrouter': {
      if (!creds.baseURL) throw new Error(`${provider} has no base URL.`);
      const client = createOpenAICompatible({
        name: provider,
        baseURL: creds.baseURL,
        apiKey: creds.apiKey,
        supportsStructuredOutputs: false,
        ...transport,
      });
      return { languageModel: (id) => client(id), embeddingModel: (id) => client.embeddingModel(id) };
    }
  }
}

/**
 * A one-line description of a provider error that is safe to log. AI SDK
 * errors carry the request body and the model's raw reply, which contain
 * bookmark text and prompts, so never log the error object itself.
 */
export function describeProviderError(err: unknown): string {
  // Addresses are dropped because OLLAMA_BASE_URL may contain a password.
  const text = (message: string) => message.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]').slice(0, 300);
  if (APICallError.isInstance(err)) {
    return `${err.name} (status ${err.statusCode ?? 'none'}): ${text(err.message)}`;
  }
  if (err instanceof Error) return `${err.name}: ${text(err.message)}`;
  return 'Unknown provider error';
}

/**
 * The provider replied, but the reply did not match the schema. The call was
 * still made and billed, so the orchestrator charges it as completed before
 * falling back. `outputCharacters` is the reply length; the text itself is
 * not kept so it cannot reach a log.
 */
export class UnusableOutputError extends Error {
  readonly outputCharacters: number;

  constructor(outputCharacters: number) {
    super('The model replied, but not in the expected format.');
    this.name = 'UnusableOutputError';
    this.outputCharacters = outputCharacters;
  }
}

export function isTimeout(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/** A provider failure in plain words for the settings screen, without provider text. */
export function explainProviderError(err: unknown): string {
  if (err instanceof UnusableOutputError) return err.message;
  if (APICallError.isInstance(err)) {
    const status = err.statusCode;
    if (status === undefined) return 'Couldn’t connect to the provider.';
    if (status === 401 || status === 403) return `The provider rejected the key (${status}).`;
    if (status === 404) return 'The provider doesn’t have this model (404).';
    if (status === 429) return 'The provider’s rate limit or credit is used up (429).';
    if (status >= 500) return `The provider is overloaded or down (${status}).`;
    return `The provider refused the request (${status}). The server log has the reason.`;
  }
  if (isTimeout(err)) return 'No answer within the time limit.';
  return 'The call failed. The server log has the reason.';
}

/**
 * Whether a call that ended without a usable result was probably still
 * processed and billed: it timed out or was aborted while the provider
 * worked, or its reply was empty or unreadable. An error status (4xx, 5xx) or
 * a connection failure means the request was rejected or never arrived.
 */
export function wasProbablyBilled(err: unknown): boolean {
  // The SDK reports a successful status with an unreadable body as a call error.
  if (APICallError.isInstance(err)) return err.statusCode !== undefined && err.statusCode < 300;
  return isTimeout(err) || NoOutputGeneratedError.isInstance(err) || InvalidResponseDataError.isInstance(err);
}

/** Strip a Markdown code fence that some models wrap around JSON. */
export function stripJsonFence(text: string): string {
  return text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
}

/**
 * Schemas mark optional fields `.nullable()` because OpenAI's strict mode
 * requires every field. Callers expect a missing field, not null.
 */
export function dropNulls<T>(value: T): T {
  if (Array.isArray(value)) return value.map(dropNulls) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== null) out[key] = dropNulls(entry);
    }
    return out as T;
  }
  return value;
}

/**
 * The SDK asks for lists as `{ "elements": [...] }`. Models in JSON mode
 * sometimes return a bare list or pick their own key, so accept those too.
 */
function unwrapList(value: unknown): unknown {
  if (Array.isArray(value) || !value || typeof value !== 'object') return value;
  const lists = Object.values(value).filter(Array.isArray);
  return 'elements' in value && Array.isArray(value.elements) ? value.elements : lists.length === 1 ? lists[0] : value;
}

/** Parse model text against a schema; null when it is not valid JSON or does not match. */
export function parseStructured<T>(text: string | undefined, schema: z.ZodType<T>): T | null {
  if (!text) return null;
  try {
    let value: unknown = JSON.parse(stripJsonFence(text));
    if (schema instanceof z.ZodArray) value = unwrapList(value);
    const parsed = schema.safeParse(value);
    return parsed.success ? dropNulls(parsed.data) : null;
  } catch {
    return null;
  }
}

function outputFor<T>(schema: z.ZodType<T>) {
  // Output.object needs an object at the top level; clusters are a list.
  if (schema instanceof z.ZodArray) return Output.array({ element: schema.element as z.ZodType });
  return Output.object({ schema: schema as z.ZodType<Record<string, unknown>> });
}

/**
 * Level to send when the caller gives none. Helium's own default is high,
 * which is too slow and costly for plain summaries; medium matches the
 * default of the Flash models it replaced.
 */
const DEFAULT_REASONING: Readonly<Record<string, ReasoningLevel>> = { 'gemini-helium': 'medium' };

class SdkGenerator implements AiGenerator {
  private clients = new Map<ProviderId, ProviderClient>();

  constructor(private readonly config: AiConfig, private readonly clientFor: ClientFactory) {}

  private client(provider: ProviderId): ProviderClient {
    let client = this.clients.get(provider);
    if (!client) {
      client = this.clientFor(provider, this.config);
      this.clients.set(provider, client);
    }
    return client;
  }

  async generate<T>({ model, prompt, system, schema, reasoning, timeoutMs }: GenerateRequest<T>): Promise<GenerateResult<T>> {
    const compatible = OPENAI_COMPATIBLE.has(model.provider);
    const level = reasoning ?? (model.provider === 'google' ? DEFAULT_REASONING[model.model] : undefined);
    let instructions = system;
    if (schema && compatible) {
      // JSON mode only guarantees JSON, not this shape, so describe the shape.
      // Lists are requested as { "elements": [...] }, the shape the SDK parses.
      const replyShape = schema instanceof z.ZodArray ? z.object({ elements: schema }) : schema;
      const shape = `Reply with only a JSON object matching this JSON Schema:\n${JSON.stringify(z.toJSONSchema(replyShape))}`;
      instructions = instructions ? `${instructions}\n\n${shape}` : shape;
    }

    try {
      const result = await generateText({
        model: this.client(model.provider).languageModel(model.model),
        prompt,
        ...(instructions ? { system: instructions } : {}),
        ...(schema ? { output: outputFor(schema) } : {}),
        // Compatible servers vary in reasoning support; send nothing rather than risk a 400.
        ...(level && !compatible ? { reasoning: level } : {}),
        maxRetries: 0,
        timeout: timeoutMs ?? PROVIDER_TIMEOUT_MS,
      });
      if (!schema) return { text: result.text, data: null };
      const data = dropNulls(result.output as T);
      return { text: result.text, data };
    } catch (err) {
      // Small models often return fenced or slightly off JSON. Try once more
      // locally before counting the attempt as failed.
      if (schema && NoObjectGeneratedError.isInstance(err)) {
        const data = parseStructured(err.text, schema);
        if (data !== null) return { text: err.text ?? '', data };
        throw new UnusableOutputError(err.text?.length ?? 0);
      }
      throw err;
    }
  }
}

class SdkEmbedder implements AiEmbedder {
  readonly profile: string;
  readonly model: string;
  private readonly embeddingModel: EmbeddingModel;

  constructor(private readonly embedding: EmbeddingConfig, client: ProviderClient) {
    if (!client.embeddingModel) throw new Error(`${embedding.provider} has no embedding models.`);
    this.profile = embedding.profile;
    this.model = embedding.model;
    this.embeddingModel = client.embeddingModel(embedding.model);
  }

  async embed(text: string): Promise<number[]> {
    const { embedding } = await embed({
      model: this.embeddingModel,
      value: text,
      ...(this.embedding.dimensions ? { dimensions: this.embedding.dimensions } : {}),
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    return embedding;
  }

  async embedMany(texts: string[]): Promise<number[][]> {
    const { embeddings } = await embedMany({
      model: this.embeddingModel,
      values: texts,
      ...(this.embedding.dimensions ? { dimensions: this.embedding.dimensions } : {}),
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    return embeddings;
  }
}

/** `clientFor` is replaced in tests with mock models; production uses the real SDK clients. */
export function createAiRuntime(config: AiConfig, clientFor: ClientFactory = buildClient): AiRuntime {
  const generator = new SdkGenerator(config, clientFor);
  const embedder = config.embedding
    ? new SdkEmbedder(config.embedding, clientFor(config.embedding.provider, config))
    : null;
  return { config, generator, embedder };
}
