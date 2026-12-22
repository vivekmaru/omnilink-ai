import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { resolveAiConfig, type AiConfig } from '../server/ai/config';
import { EMBEDDING_BATCH, buildClient, createAiRuntime } from '../server/ai/providers';
import { AutoTagSchema, ClusterListSchema } from '../server/ai/schemas';

// These tests build the real provider clients and capture the HTTP request
// each package sends, without a network call. They check request shape only;
// whether a provider accepts it needs a live key.
function capture(config: AiConfig) {
  const requests: Array<{ url: string; body: any }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) });
    return new Response(JSON.stringify({ error: { message: 'captured' } }), { status: 400, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const ai = createAiRuntime(config, (provider, cfg) => buildClient(provider, cfg, fetchImpl));
  return { ai, requests };
}

async function send(config: AiConfig, schema: z.ZodType<unknown> = AutoTagSchema) {
  const { ai, requests } = capture(config);
  const model = config.roles.reasoning[0];
  await ai.generator.generate({ model, prompt: 'Tag this', schema, reasoning: 'high' }).catch(() => undefined);
  expect(requests).toHaveLength(1);
  return requests[0];
}

describe('requests built by the real provider clients', () => {
  it('Gemini: JSON schema response with a thinking level', async () => {
    const { url, body } = await send(resolveAiConfig({ GEMINI_API_KEY: 'k' })!);
    expect(url).toContain('/models/gemini-helium:generateContent');
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(JSON.stringify(body.generationConfig)).toContain('tags');
    expect(body.generationConfig.thinkingConfig).toBeDefined();
  });

  it('Gemini embeddings: 768 dimensions', async () => {
    const { ai, requests } = capture(resolveAiConfig({ GEMINI_API_KEY: 'k' })!);
    await ai.embedder!.embed('hello').catch(() => undefined);
    expect(requests[0].url).toContain('gemini-embedding-001');
    expect(JSON.stringify(requests[0].body)).toContain('"outputDimensionality":768');
  });

  it.each([
    ['Gemini', { GEMINI_API_KEY: 'k' }, ':batchEmbedContents', (body: any) => body.requests.map((item: any) => item.content.parts[0].text)],
    ['OpenAI', { OMNILINK_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'k' }, '/embeddings', (body: any) => body.input],
    ['Ollama', { OMNILINK_AI_PROVIDER: 'ollama', OMNILINK_AI_MODEL: 'm', OMNILINK_EMBEDDING_MODEL: 'nomic-embed-text' }, '/embeddings', (body: any) => body.input],
  ])('%s: a full indexing batch is one request, in order', async (_name, env, path, texts) => {
    const { ai, requests } = capture(resolveAiConfig(env)!);
    const batch = Array.from({ length: EMBEDDING_BATCH.links }, (_, i) => `${i} `.padEnd(EMBEDDING_BATCH.characters / EMBEDDING_BATCH.links, 'é'));
    await ai.embedder!.embedMany(batch).catch(() => undefined);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain(path);
    expect(texts(requests[0].body)).toEqual(batch);
    if (path === ':batchEmbedContents') {
      expect(requests[0].body.requests.every((item: any) => item.outputDimensionality === 768)).toBe(true);
    }
  });

  it('OpenAI: strict JSON schema with every field required', async () => {
    const { body } = await send(resolveAiConfig({ OMNILINK_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'k' })!);
    const format = body.text?.format ?? body.response_format?.json_schema;
    expect(format.strict).toBe(true);
    expect(format.schema.required).toEqual(['tags', 'category', 'reason']);
    expect(JSON.stringify(body)).toContain('"effort":"high"');
  });

  it('Anthropic: native structured output alongside thinking', async () => {
    const { url, body } = await send(resolveAiConfig({ OMNILINK_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' })!);
    expect(url).toContain('/messages');
    expect(body.model).toBe('claude-sonnet-5-6');
    expect(JSON.stringify(body)).toContain('tags');
    expect(body.tool_choice).toBeUndefined();
  });

  it('Ollama: JSON mode with the list wrapper described in the system prompt', async () => {
    const { url, body } = await send(resolveAiConfig({ OMNILINK_AI_PROVIDER: 'ollama', OMNILINK_AI_MODEL: 'qwen3:8b' })!, ClusterListSchema);
    expect(url).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages[0].content).toContain('"elements"');
    expect(body.reasoning_effort).toBeUndefined();
  });

  it('Gemini Helium: medium thinking when the task sets no level', async () => {
    const config = resolveAiConfig({ GEMINI_API_KEY: 'k' })!;
    const { ai, requests } = capture(config);
    await ai.generator.generate({ model: { provider: 'google', model: 'gemini-helium' }, prompt: 'Summarise', schema: AutoTagSchema }).catch(() => undefined);
    expect(requests[0].body.generationConfig.thinkingConfig.thinkingLevel).toBe('medium');
  });
});
