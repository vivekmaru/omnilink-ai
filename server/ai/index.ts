import { AiConfigError, resolveAiConfig } from './config';
import { createAiRuntime, type AiRuntime } from './providers';

export * from './config';
export * from './providers';

let cached: { runtime: AiRuntime | null; error?: string } | undefined;

/**
 * The AI runtime built from this process's environment, shared by the web
 * server and the MCP process so both route and embed identically. Returns
 * null when no provider is configured. A broken configuration is logged
 * once and treated as "no provider", so the app still starts.
 */
export function configuredAi(env: NodeJS.ProcessEnv = process.env): AiRuntime | null {
  if (!cached) {
    try {
      const config = resolveAiConfig(env);
      cached = { runtime: config ? createAiRuntime(config) : null };
    } catch (err) {
      const message = err instanceof AiConfigError ? err.message : String(err);
      console.error(`[AI] ${message} AI features use their non-AI fallbacks.`);
      cached = { runtime: null, error: message };
    }
  }
  return cached.runtime;
}

/** The configuration error that disabled AI in this process, if any. */
export function configuredAiError(): string | undefined {
  configuredAi();
  return cached?.error;
}

/** Tests change the environment between cases. */
export function resetConfiguredAi(): void {
  cached = undefined;
}
