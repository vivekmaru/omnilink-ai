import { AiConfigError, resolveAiConfig } from './config';
import { createAiRuntime, type AiRuntime } from './providers';
import { withSavedSettings, type AiSettings } from './settings';

export * from './config';
export * from './providers';

let cached: { key: string; runtime: AiRuntime | null; error?: string } | undefined;
let savedSettings: () => AiSettings | null = () => null;

/**
 * Read choices saved from the settings screen on every call, so the web
 * server and the MCP process both pick up a change without a restart and
 * never embed with different models for long. Local mode only.
 */
export function setAiSettingsSource(source: () => AiSettings | null): void {
  savedSettings = source;
  cached = undefined;
}

/**
 * The AI runtime for this process, shared by the web server and the MCP
 * process so both route and embed identically. Returns null when no provider
 * is configured. A broken configuration is logged once and treated as "no
 * provider", so the app still starts.
 */
export function configuredAi(env: NodeJS.ProcessEnv = process.env): AiRuntime | null {
  const saved = savedSettings();
  const key = JSON.stringify(saved);
  if (cached?.key !== key) {
    try {
      const config = resolveAiConfig(withSavedSettings(env, saved));
      cached = { key, runtime: config ? createAiRuntime(config) : null };
    } catch (err) {
      const message = err instanceof AiConfigError ? err.message : String(err);
      console.error(`[AI] ${message} AI features use their non-AI fallbacks.`);
      cached = { key, runtime: null, error: message };
    }
  }
  return cached!.runtime;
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
