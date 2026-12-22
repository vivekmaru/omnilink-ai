/**
 * Live check of the configured AI provider: one structured call per response
 * schema and one embedding. It reads the same environment as the server, so
 * run it with the settings you deploy:
 *
 *   npm run check:ai
 *
 * It prints only pass/fail, the model used and a short error. It never prints
 * keys, prompts or replies. Each call is billed by the provider as usual.
 */
import 'dotenv/config';
import { z } from 'zod';
import { AiConfigError, resolveAiConfig } from '../server/ai/config';
import { createAiRuntime, describeProviderError, type GenerateRequest } from '../server/ai/providers';
import { ROLE_TIMEOUT_MS, isTransientProviderError } from '../server/modelOrchestrator';
import {
  AskAnswerSchema,
  AutoTagSchema,
  ClusterListSchema,
  ExtractionSchema,
  RssSummarySchema,
} from '../server/ai/schemas';

const SAMPLE = 'Title: Async Rust in depth\nURL: https://example.com/async-rust\nNotes: Covers tokio, futures and pinning.';

const CHECKS: Array<{ name: string; role: 'fast' | 'standard' | 'reasoning'; schema: z.ZodType<unknown>; prompt: string }> = [
  { name: 'auto-tag', role: 'fast', schema: AutoTagSchema, prompt: `Tag and categorise this bookmark.\n${SAMPLE}` },
  { name: 'extract', role: 'standard', schema: ExtractionSchema, prompt: `Summarise this bookmark.\n${SAMPLE}` },
  { name: 'rss-summary', role: 'fast', schema: RssSummarySchema, prompt: `Summarise this feed item.\n${SAMPLE}` },
  { name: 'clusters', role: 'reasoning', schema: ClusterListSchema, prompt: `Group these links into 1-2 topic clusters: [{"id":"a","title":"Async Rust"},{"id":"b","title":"Tokio internals"}]` },
  { name: 'ask', role: 'reasoning', schema: AskAnswerSchema, prompt: `Using only this bookmark, answer: what does it cover?\n[ID: a] ${SAMPLE}` },
];

async function main(): Promise<number> {
  let config;
  try {
    config = resolveAiConfig(process.env);
  } catch (err) {
    console.error(`Configuration error: ${err instanceof AiConfigError ? err.message : String(err)}`);
    return 1;
  }
  if (!config) {
    console.error('No AI provider is configured. Set OMNILINK_AI_PROVIDER and its API key (see .env.example).');
    return 1;
  }

  const ai = createAiRuntime(config);
  let failures = 0;
  for (const check of CHECKS) {
    const model = config.roles[check.role][0];
    // The same thinking level and time limit the app uses for each role.
    const reasoning = check.role === 'reasoning' ? 'high' : check.role === 'fast' ? 'minimal' : undefined;
    const request: GenerateRequest<unknown> = { model, prompt: check.prompt, schema: check.schema, reasoning, timeoutMs: ROLE_TIMEOUT_MS[check.role] };
    try {
      let result;
      try {
        result = await ai.generator.generate(request);
      } catch (err) {
        // Like the app: one retry after a rate limit or overload.
        if (!isTransientProviderError(err)) throw err;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        result = await ai.generator.generate(request);
      }
      const ok = result.data !== null;
      if (!ok) failures++;
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${check.name.padEnd(12)} ${model.provider}:${model.model}`);
    } catch (err) {
      failures++;
      // BUSY means the provider was overloaded or rate limited: try again later.
      // The app would fall back to the next model in the role's chain.
      const label = isTransientProviderError(err) ? 'BUSY' : 'FAIL';
      console.log(`${label}  ${check.name.padEnd(12)} ${model.provider}:${model.model}  ${describeProviderError(err)}`);
    }
  }

  if (ai.embedder) {
    try {
      const vector = await ai.embedder.embed(SAMPLE);
      console.log(`PASS  ${'embedding'.padEnd(12)} ${ai.embedder.profile} (${vector.length} dimensions)`);
    } catch (err) {
      failures++;
      console.log(`FAIL  ${'embedding'.padEnd(12)} ${ai.embedder.profile}  ${describeProviderError(err)}`);
    }
  } else {
    console.log(`SKIP  ${'embedding'.padEnd(12)} no embedding model configured (keyword vectors)`);
  }

  console.log(failures === 0 ? 'All checks passed.' : `${failures} check(s) did not pass. BUSY results are provider capacity; run again later.`);
  return failures === 0 ? 0 : 1;
}

main().then((code) => process.exit(code));
