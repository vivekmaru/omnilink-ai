import { APICallError } from 'ai';
import { MockEmbeddingModelV4, MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AiConfigError,
  parseModelRef,
  providerPreset,
  resolveAiConfig,
  roleForPreferredModel,
  type AiConfig,
} from '../server/ai/config';
import { createAiRuntime, describeProviderError, type ProviderClient } from '../server/ai/providers';
import { AskAnswerSchema, AutoTagSchema, ClusterListSchema } from '../server/ai/schemas';
import { ModelOrchestrator, ROLE_TIMEOUT_MS, attemptTimeoutMs, estimateCostUsd, isTransientProviderError } from '../server/modelOrchestrator';

function textResult(text: string) {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 5, text: 5, reasoning: 0 },
    },
    warnings: [],
  } as any;
}

function runtimeWith(config: AiConfig, models: Record<string, MockLanguageModelV4>, embedding?: MockEmbeddingModelV4) {
  return createAiRuntime(config, (): ProviderClient => ({
    languageModel: (id) => {
      const model = models[id];
      if (!model) throw new Error(`no mock for ${id}`);
      return model;
    },
    embeddingModel: () => {
      if (!embedding) throw new Error('no mock embedding model');
      return embedding;
    },
  }));
}

describe('AI configuration', () => {
  it('configures nothing when no provider or key is set', () => {
    expect(resolveAiConfig({})).toBeNull();
    expect(resolveAiConfig({ OMNILINK_AI_PROVIDER: 'none', GEMINI_API_KEY: 'k' })).toBeNull();
  });

  it('uses current Gemini models and keeps the existing embedding label', () => {
    const config = resolveAiConfig({ GEMINI_API_KEY: 'k' })!;
    expect(config.provider).toBe('google');
    expect(config.roles.fast.map((ref) => ref.model)).toEqual(['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']);
    expect(config.roles.standard.map((ref) => ref.model)).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    expect(config.roles.reasoning.map((ref) => ref.model)).toEqual(['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    expect(config.embedding).toMatchObject({ profile: 'gemini-embedding-001', dimensions: 768 });
    // MCP has always accepted GOOGLE_API_KEY.
    expect(resolveAiConfig({ GOOGLE_API_KEY: 'k' })?.provider).toBe('google');
  });

  it('pairs Claude generation with OpenAI embeddings', () => {
    const env = {
      OMNILINK_AI_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'a',
      OMNILINK_EMBEDDING_MODEL: 'openai:text-embedding-3-small',
    };
    expect(() => resolveAiConfig(env)).toThrow(/openai is configured but its API key is not set/);
    const config = resolveAiConfig({ ...env, OPENAI_API_KEY: 'o' })!;
    expect(config.roles.fast[0]).toEqual({ provider: 'anthropic', model: 'claude-haiku-5-5' });
    expect(config.embedding).toMatchObject({ provider: 'openai', model: 'text-embedding-3-small', profile: 'openai:text-embedding-3-small' });
    // Anthropic has no embedding model of its own.
    expect(resolveAiConfig({ OMNILINK_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'a' })?.embedding).toBeNull();
  });

  it('requires a model for Ollama and keeps tags that contain a colon', () => {
    expect(() => resolveAiConfig({ OMNILINK_AI_PROVIDER: 'ollama' })).toThrow(AiConfigError);
    const config = resolveAiConfig({
      OMNILINK_AI_PROVIDER: 'ollama',
      OMNILINK_AI_MODEL: 'llama3.2:3b',
      OMNILINK_EMBEDDING_MODEL: 'nomic-embed-text',
    })!;
    expect(config.roles.reasoning).toEqual([{ provider: 'ollama', model: 'llama3.2:3b' }]);
    expect(config.credentials.ollama?.baseURL).toBe('http://127.0.0.1:11434/v1');
    expect(config.embedding?.profile).toBe('ollama:nomic-embed-text');
  });

  it('parses provider prefixes only for known providers', () => {
    expect(parseModelRef('openrouter:anthropic/claude-haiku-5.5', 'google')).toEqual({ provider: 'openrouter', model: 'anthropic/claude-haiku-5.5' });
    expect(parseModelRef('qwen3:8b', 'ollama')).toEqual({ provider: 'ollama', model: 'qwen3:8b' });
    expect(() => resolveAiConfig({ OMNILINK_AI_PROVIDER: 'mistral' })).toThrow(AiConfigError);
  });

  it('accepts only legacy Gemini IDs as a preferred model', () => {
    expect(roleForPreferredModel('gemini-3.1-flash-lite')).toBe('fast');
    expect(roleForPreferredModel('reasoning')).toBeUndefined();
    expect(roleForPreferredModel('gpt-6-sol')).toBeUndefined();
    expect(roleForPreferredModel('__proto__')).toBeUndefined();
    expect(roleForPreferredModel({})).toBeUndefined();
  });
});

describe('provider adapter', () => {
  const anthropic = resolveAiConfig({ OMNILINK_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'a' })!;

  it('validates structured output and drops null fields', async () => {
    const model = new MockLanguageModelV4({ doGenerate: textResult('{"tags":["ai"],"category":"Other","reason":null}') });
    const ai = runtimeWith(anthropic, { 'claude-haiku-5-5': model });

    const result = await ai.generator.generate({ model: { provider: 'anthropic', model: 'claude-haiku-5-5' }, prompt: 'p', schema: AutoTagSchema });

    expect(result.data).toEqual({ tags: ['ai'], category: 'Other' });
    expect(model.doGenerateCalls[0].responseFormat).toMatchObject({ type: 'json' });
  });

  it('recovers fenced JSON that the SDK could not parse', async () => {
    const model = new MockLanguageModelV4({ doGenerate: textResult('```json\n{"tags":["x"],"category":"Other","reason":"r"}\n```') });
    const ai = runtimeWith(anthropic, { 'claude-haiku-5-5': model });

    const result = await ai.generator.generate({ model: { provider: 'anthropic', model: 'claude-haiku-5-5' }, prompt: 'p', schema: AutoTagSchema });

    expect(result.data).toEqual({ tags: ['x'], category: 'Other', reason: 'r' });
  });

  it('rejects output that does not match the schema', async () => {
    const model = new MockLanguageModelV4({ doGenerate: textResult('{"category":"Other"}') });
    const ai = runtimeWith(anthropic, { 'claude-haiku-5-5': model });

    await expect(ai.generator.generate({ model: { provider: 'anthropic', model: 'claude-haiku-5-5' }, prompt: 'p', schema: AutoTagSchema }))
      .rejects.toThrow();
  });

  it('accepts a top-level list for clusters', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: textResult('{"elements":[{"id":"c1","title":"T","description":"D","themeColor":null,"tags":null,"linkIds":["a"]}]}'),
    });
    const ai = runtimeWith(anthropic, { 'claude-haiku-5-5': model });

    const result = await ai.generator.generate({ model: { provider: 'anthropic', model: 'claude-haiku-5-5' }, prompt: 'p', schema: ClusterListSchema });

    expect(result.data).toEqual([{ id: 'c1', title: 'T', description: 'D', linkIds: ['a'] }]);
  });

  it('makes exactly one call per attempt so each is metered', async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new APICallError({ message: 'overloaded', url: 'u', requestBodyValues: {}, statusCode: 503, isRetryable: true });
      },
    });
    const ai = runtimeWith(anthropic, { 'claude-haiku-5-5': model });

    await expect(ai.generator.generate({ model: { provider: 'anthropic', model: 'claude-haiku-5-5' }, prompt: 'p' })).rejects.toThrow();
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it('describes the schema to OpenAI-compatible servers and sends no reasoning setting', async () => {
    const config = resolveAiConfig({ OMNILINK_AI_PROVIDER: 'ollama', OMNILINK_AI_MODEL: 'qwen3:8b' })!;
    const model = new MockLanguageModelV4({ doGenerate: textResult('{"tags":[],"category":"Other","reason":null}') });
    const ai = runtimeWith(config, { 'qwen3:8b': model });

    await ai.generator.generate({ model: { provider: 'ollama', model: 'qwen3:8b' }, prompt: 'p', schema: AutoTagSchema, reasoning: 'high' });

    const call = model.doGenerateCalls[0];
    const system = call.prompt.find((message) => message.role === 'system');
    expect(system?.content).toContain('JSON Schema');
    expect(call.reasoning).toBeUndefined();
  });

  it('keeps Gemini embeddings at 768 dimensions', async () => {
    const google = resolveAiConfig({ GEMINI_API_KEY: 'k' })!;
    const embedding = new MockEmbeddingModelV4({ doEmbed: { embeddings: [[0.1, 0.2]], warnings: [] } as any });
    const ai = runtimeWith(google, {}, embedding);

    expect(ai.embedder?.profile).toBe('gemini-embedding-001');
    expect(await ai.embedder!.embed('hello')).toEqual([0.1, 0.2]);
    expect(embedding.doEmbedCalls[0].dimensions).toBe(768);
  });
});

describe('orchestrator routing across providers', () => {
  it('honours an exact legacy Gemini model on Google installs', () => {
    const google = resolveAiConfig({ GEMINI_API_KEY: 'k' })!;
    const decision = ModelOrchestrator.routeRequest({ taskType: 'standard_extraction', preferredModel: 'gemini-flash-latest' }, google);
    expect(decision.fallbackChain).toEqual(['gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  });

  it('ignores legacy Gemini models and unknown values on other providers', () => {
    const anthropic = resolveAiConfig({ OMNILINK_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'a' })!;
    // Older web clients always send gemini-3.7-flash; Ask must still use the reasoning role.
    const legacy = ModelOrchestrator.routeRequest({ taskType: 'deep_reasoning', preferredModel: 'gemini-3.7-flash' }, anthropic);
    expect(legacy).toMatchObject({ role: 'reasoning', selectedModel: 'claude-sonnet-5-6' });
    // Clients cannot pick a role by name.
    const role = ModelOrchestrator.routeRequest({ taskType: 'auto_tagging', preferredModel: 'reasoning' }, anthropic);
    expect(role).toMatchObject({ role: 'fast' });
    const junk = ModelOrchestrator.routeRequest({ taskType: 'auto_tagging', preferredModel: 'constructor' }, anthropic);
    expect(junk).toMatchObject({ role: 'fast', selectedModel: 'claude-haiku-5-5' });
  });

  it('retries a transient error once, then falls back to the next model', async () => {
    vi.useFakeTimers();
    try {
      const anthropic = resolveAiConfig({ OMNILINK_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'a' })!;
      const overloaded = () => {
        throw new APICallError({ message: 'overloaded', url: 'u', requestBodyValues: {}, statusCode: 529, isRetryable: true });
      };
      const sonnet = new MockLanguageModelV4({ doGenerate: async () => overloaded() });
      const haiku = new MockLanguageModelV4({ doGenerate: textResult('{"answer":"a","referencedLinkIds":[],"suggestions":[]}') });
      const ai = runtimeWith(anthropic, { 'claude-sonnet-5-6': sonnet, 'claude-haiku-5-5': haiku });
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const pending = ModelOrchestrator.executeStructuredPrompt(ai, { taskType: 'deep_reasoning' }, 'q', AskAnswerSchema);
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(sonnet.doGenerateCalls).toHaveLength(2);
      expect(result).toMatchObject({ executedModel: 'claude-haiku-5-5', fallbackUsed: true, data: { answer: 'a' } });
      // Reasoning applies to the primary model only.
      expect(sonnet.doGenerateCalls[0].reasoning).toBe('high');
      expect(haiku.doGenerateCalls[0].reasoning).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('classifies errors by status, not message text', () => {
    const error = (statusCode: number, isRetryable = false) =>
      new APICallError({ message: 'x', url: 'u', requestBodyValues: {}, statusCode, isRetryable });
    expect(isTransientProviderError(error(429))).toBe(true);
    expect(isTransientProviderError(error(503))).toBe(true);
    expect(isTransientProviderError(error(529))).toBe(true);
    expect(isTransientProviderError(error(401))).toBe(false);
    // Retryable to the SDK, but not retried on the same model here.
    expect(isTransientProviderError(error(500, true))).toBe(false);
    expect(isTransientProviderError(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))).toBe(false);
    expect(isTransientProviderError(new Error('RESOURCE_EXHAUSTED 429'))).toBe(false);
  });

  it('logs provider errors without the request body', () => {
    const error = new APICallError({
      message: 'API key not valid', url: 'https://provider.test', statusCode: 400, isRetryable: false,
      requestBodyValues: { prompt: 'private bookmark text' }, responseBody: 'raw reply with private bookmark text',
    });
    const line = describeProviderError(error);
    expect(line).toContain('status 400');
    expect(line).not.toContain('private bookmark text');
  });

  it('reads cluster lists from OpenAI-compatible servers in any common wrapper', async () => {
    const config = resolveAiConfig({ OMNILINK_AI_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'k', OMNILINK_AI_MODEL: 'x/y' })!;
    const cluster = { id: 'c', title: 'T', description: 'D', themeColor: null, tags: null, linkIds: ['a'] };
    for (const reply of [{ elements: [cluster] }, { clusters: [cluster] }, [cluster]]) {
      const model = new MockLanguageModelV4({ doGenerate: textResult(JSON.stringify(reply)) });
      const ai = runtimeWith(config, { 'x/y': model });

      const result = await ai.generator.generate({ model: { provider: 'openrouter', model: 'x/y' }, prompt: 'p', schema: ClusterListSchema });

      expect(result.data).toEqual([{ id: 'c', title: 'T', description: 'D', linkIds: ['a'] }]);
      const system = model.doGenerateCalls[0].prompt.find((message) => message.role === 'system');
      expect(system?.content).toContain('"elements"');
    }
  });

  it('gives reasoning calls a longer limit inside the overall budget', async () => {
    const anthropic = resolveAiConfig({ OMNILINK_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'a' })!;
    const generate = vi.fn(async () => ({ text: '{}', data: {} }));
    const ai = { config: anthropic, generator: { generate }, embedder: null } as any;

    await ModelOrchestrator.executeStructuredPrompt(ai, { taskType: 'deep_reasoning' }, 'q');
    await ModelOrchestrator.executeStructuredPrompt(ai, { taskType: 'auto_tagging' }, 'q');

    const limits = generate.mock.calls.map((call: any[]) => call[0].timeoutMs);
    expect(limits[0]).toBeGreaterThan(55_000);
    expect(limits[0]).toBeLessThanOrEqual(ROLE_TIMEOUT_MS.reasoning);
    expect(limits[1]).toBeLessThanOrEqual(ROLE_TIMEOUT_MS.fast);
  });

  it('gives Ask the longer limit when a pinned model puts it on the standard role', async () => {
    const google = resolveAiConfig({ GEMINI_API_KEY: 'k' })!;
    const generate = vi.fn(async () => ({ text: '{}', data: {} }));
    const ai = { config: google, generator: { generate }, embedder: null } as any;

    await ModelOrchestrator.executeStructuredPrompt(
      ai, { taskType: 'deep_reasoning', preferredModel: 'gemini-flash-latest', forceThinking: true }, 'q');

    const [request] = generate.mock.calls[0] as any[];
    expect(request).toMatchObject({ reasoning: 'high' });
    expect(request.timeoutMs).toBeGreaterThan(55_000);
  });

  it('ignores the retired model older web clients send with every Ask', () => {
    const google = resolveAiConfig({ GEMINI_API_KEY: 'k' })!;
    const decision = ModelOrchestrator.routeRequest({ taskType: 'deep_reasoning', preferredModel: 'gemini-3.7-flash' }, google);
    expect(decision).toMatchObject({ role: 'reasoning', selectedModel: 'gemini-helium' });
    expect(decision.fallbackChain).not.toContain('gemini-3.7-flash');
  });

  it('estimates cost from current prices', () => {
    const million = 4_000_000; // characters, about 1M tokens
    const december = new Date('2026-12-22T00:00:00Z');
    const january = new Date('2027-01-01T00:00:00Z');
    expect(estimateCostUsd('gemini-helium', million, million, december)).toBeCloseTo(9);
    expect(estimateCostUsd('gemini-3.8-flash', million, million, december)).toBeCloseTo(4.5);
    expect(estimateCostUsd('gemini-3.8-flash', million, million, january)).toBeCloseTo(9);
    expect(estimateCostUsd('gemini-3.5-flash-lite', million, million, december)).toBeCloseTo(2.8);
    expect(estimateCostUsd('gemini-3.1-flash-lite', million, million, december)).toBeCloseTo(1.75);
    expect(estimateCostUsd('claude-haiku-5-5', million, million, december)).toBeCloseTo(0.6);
    expect(estimateCostUsd('claude-sonnet-5-6', million, million, december)).toBeCloseTo(12);
    for (const provider of ['google', 'openai', 'anthropic'] as const) {
      for (const model of Object.values(providerPreset(provider)!.roles).flat()) {
        expect(estimateCostUsd(model, million, million, december), model).toBeGreaterThan(0);
      }
    }
    // No price known: show nothing rather than a false $0.
    expect(estimateCostUsd('llama3.2:3b', million, million, december)).toBeUndefined();
  });

  it('gives up on Helium after 30 s and answers Ask from Flash-Lite', async () => {
    const google = resolveAiConfig({ GEMINI_API_KEY: 'k' })!;
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const generate = vi.fn()
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce({ text: '{}', data: { answer: 'a' } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await ModelOrchestrator.executeStructuredPrompt(
      { config: google, generator: { generate }, embedder: null } as any, { taskType: 'deep_reasoning' }, 'q');

    expect(generate.mock.calls.map(([request]) => request.model.model)).toEqual(['gemini-helium', 'gemini-3.5-flash-lite']);
    expect(generate.mock.calls[0][0].timeoutMs).toBeLessThanOrEqual(30_000);
    expect(result).toMatchObject({ executedModel: 'gemini-3.5-flash-lite', fallbackUsed: true });
  });

  it('keeps the full reasoning limit when there is nothing to fall back to', () => {
    expect(attemptTimeoutMs('gemini-helium', 'reasoning', false)).toBe(ROLE_TIMEOUT_MS.reasoning);
    expect(attemptTimeoutMs('claude-sonnet-5-6', 'reasoning', true)).toBe(ROLE_TIMEOUT_MS.reasoning);
  });

  it('reports the model that last ran when the time budget ends the chain early', async () => {
    vi.useFakeTimers();
    try {
      const google = resolveAiConfig({ GEMINI_API_KEY: 'k' })!;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      // Each attempt uses up its whole limit: 30 s for Helium, 60 s for the next.
      const generate = vi.fn(async ({ timeoutMs }: { timeoutMs: number }) => {
        vi.advanceTimersByTime(timeoutMs);
        throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      });

      const result = await ModelOrchestrator.executeStructuredPrompt(
        { config: google, generator: { generate }, embedder: null } as any, { taskType: 'deep_reasoning' }, 'q');

      expect(generate).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ data: null, executedModel: 'gemini-3.5-flash-lite' });
    } finally {
      vi.useRealTimers();
    }
  });
});
