/**
 * Live check of the configured AI provider: one structured call per response
 * schema and one embedding. It uses the same environment and saved settings as
 * the server, so run it from the folder the server runs in:
 *
 *   npm run check:ai
 *
 * It follows each role's fallback models as the app does. It prints only the
 * result, model, time and a short error, never keys, prompts or replies. Each
 * call is billed by the provider as usual.
 */
import 'dotenv/config';
import { z } from 'zod';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { AiConfigError, resolveAiConfig } from '../server/ai/config';
import { parseStoredSettings, withSavedSettings, type AiSettings } from '../server/ai/settings';
import { createAiRuntime, describeProviderError, type GenerateRequest } from '../server/ai/providers';
import { attemptTimeoutMs, isTransientProviderError } from '../server/modelOrchestrator';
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

/** Choices saved in the settings screen, read without creating or changing the database. */
function savedSettings(): AiSettings | null {
  const file = path.join(process.cwd(), 'data', 'omnilink.db');
  if (process.env.OMNILINK_MODE?.trim().toLowerCase() === 'multi-user' || !fs.existsSync(file)) return null;
  const db = new Database(file, { readonly: true });
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'ai'").get() as { value: string } | undefined;
    return parseStoredSettings(row?.value ?? null);
  } catch {
    return null; // A database from before saved settings existed.
  } finally {
    db.close();
  }
}

async function main(): Promise<number> {
  let config;
  try {
    config = resolveAiConfig(withSavedSettings(process.env, savedSettings()));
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
    const chain = config.roles[check.role];
    let passed = false;
    for (let i = 0; i < chain.length && !passed; i++) {
      const model = chain[i];
      const name = `${check.name.padEnd(12)} ${model.provider}:${model.model}`;
      // The same thinking level and time limit the app uses at this step.
      const request: GenerateRequest<unknown> = {
        model,
        prompt: check.prompt,
        schema: check.schema,
        reasoning: i > 0 ? undefined : check.role === 'reasoning' ? 'high' : check.role === 'fast' ? 'minimal' : undefined,
        timeoutMs: attemptTimeoutMs(model.model, check.role, i < chain.length - 1),
      };
      const start = Date.now();
      const seconds = () => `${((Date.now() - start) / 1000).toFixed(1)}s`;
      try {
        try {
          await ai.generator.generate(request);
        } catch (err) {
          // Like the app: one retry after a rate limit or overload.
          if (!isTransientProviderError(err)) throw err;
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          await ai.generator.generate(request);
        }
        passed = true;
        console.log(`PASS  ${name}  ${seconds()}${i > 0 ? '  (fallback)' : ''}`);
      } catch (err) {
        // BUSY and SLOW are provider capacity, so try the next model as the
        // app does. Anything else is a real failure and must not be hidden.
        const label = isTransientProviderError(err) ? 'BUSY' : (err as Error)?.name === 'TimeoutError' ? 'SLOW' : 'FAIL';
        console.log(`${label}  ${name}  ${seconds()}  ${describeProviderError(err)}`);
        if (label === 'FAIL') break;
      }
    }
    if (!passed) failures++;
  }

  if (ai.embedder) {
    try {
      // Two texts in one call, as re-indexing sends them.
      const [vector, second] = await ai.embedder.embedMany([SAMPLE, 'Title: Sourdough basics']);
      if (!vector?.length || second?.length !== vector.length) throw new Error('The batch reply was incomplete.');
      console.log(`PASS  ${'embedding'.padEnd(12)} ${ai.embedder.profile} (${vector.length} dimensions)`);
    } catch (err) {
      failures++;
      console.log(`FAIL  ${'embedding'.padEnd(12)} ${ai.embedder.profile}  ${describeProviderError(err)}`);
    }
  } else {
    console.log(`SKIP  ${'embedding'.padEnd(12)} no embedding model configured (keyword vectors)`);
  }

  console.log(failures === 0 ? 'All checks passed.' : `${failures} check(s) did not pass. BUSY and SLOW are provider capacity; run again later.`);
  return failures === 0 ? 0 : 1;
}

main().then((code) => process.exit(code), (error: unknown) => {
  // Never print the error itself: provider errors carry the request.
  console.error(`The check stopped: ${describeProviderError(error)}`);
  process.exit(1);
});
