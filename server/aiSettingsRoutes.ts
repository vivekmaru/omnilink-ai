import { Router, type NextFunction, type Request, type Response } from 'express';
import { AI_ROLES, AiConfigError, resolveAiConfig, type AiRole } from './ai/config';
import { createAiRuntime, describeProviderError, explainProviderError, type AiRuntime } from './ai/providers';
import { AutoTagSchema } from './ai/schemas';
import {
  AiSettingsSchema,
  describeAiSettings,
  lockedBy,
  embeddingLabel,
  missingEmbeddingKey,
  normalizeSettings,
  parseStoredSettings,
  withSavedSettings,
  withoutLockedValues,
  type AiSettings,
} from './ai/settings';
import type { OmniLinkDB } from './db';
import { ROLE_TIMEOUT_MS } from './modelOrchestrator';

const SETTINGS_KEY = 'ai';

export function loadAiSettings(db: OmniLinkDB): AiSettings | null {
  return parseStoredSettings(db.getAppSetting(SETTINGS_KEY));
}

export interface AiTestResult {
  target: 'text' | 'embedding';
  model: string;
  ok: boolean;
  seconds: number;
  error?: string;
}

interface Options {
  db: OmniLinkDB;
  /** Local mode only. In multi-user mode the operator's environment decides. */
  editable: boolean;
  env?: NodeJS.ProcessEnv;
  /** Called after a save that changes which embedding model search needs. */
  onEmbeddingChange: () => void;
  createRuntime?: typeof createAiRuntime;
}

/**
 * Local mode has no login, so another website open in the same browser could
 * post a form here. Browsers only send JSON to another address after a
 * permission check this server never grants, so requiring JSON stops that.
 * It does not stop DNS rebinding, which affects the whole local API.
 */
function requireJson(req: Request, res: Response, next: NextFunction): void {
  if (!req.is('application/json')) {
    res.status(415).json({ error: 'Send JSON.' });
    return;
  }
  next();
}

export function createAiSettingsRouter({ db, editable, env = process.env, onEmbeddingChange, createRuntime = createAiRuntime }: Options): Router {
  const router = Router();
  let testing = false;

  const requireEditable = (_req: Request, res: Response, next: NextFunction): void => {
    if (!editable) {
      res.status(403).json({ error: 'AI settings are managed by the server administrator.' });
      return;
    }
    next();
  };

  const saved = () => (editable ? loadAiSettings(db) : null);

  /** Validate a choice completely, including that its keys are present. */
  const readChoice = (body: unknown): AiSettings => {
    const parsed = AiSettingsSchema.safeParse(body);
    if (!parsed.success) throw new AiConfigError(parsed.error.issues[0]?.message ?? 'Invalid AI settings.');
    const locked = lockedBy(env);
    if (!parsed.data.embedding && !locked.embedding) throw new AiConfigError('Choose a model for search, or none.');
    const choice = withoutLockedValues(normalizeSettings(parsed.data, env), saved(), env);
    const missingKey = locked.embedding || choice.provider === 'none' ? null : missingEmbeddingKey(env, choice);
    if (missingKey) throw new AiConfigError(`The search model needs ${missingKey} on the server.`);
    resolveAiConfig(withSavedSettings(env, choice));
    return choice;
  };

  router.get('/', (_req, res) => {
    // Viewers of a shared server have no use for its provider setup.
    res.json(editable ? describeAiSettings(env, saved()) : { editable: false });
  });

  router.put('/', requireEditable, requireJson, (req, res, next) => {
    const { revision, ...body } = req.body ?? {};
    const current = describeAiSettings(env, saved());
    if (revision !== current.revision) {
      // Saving the whole form from an old page would undo the newer choice,
      // and could start a second paid re-index.
      res.status(409).json({ error: 'These settings were changed somewhere else. The current ones are shown now.' });
      return;
    }
    let choice: AiSettings;
    try {
      choice = readChoice(body);
    } catch (err) {
      if (!(err instanceof AiConfigError)) return next(err);
      res.status(400).json({ error: err.message });
      return;
    }
    const before = embeddingLabel(env, saved());
    db.setAppSetting(SETTINGS_KEY, JSON.stringify(choice));
    const after = embeddingLabel(env, choice);
    if (after && after !== before) onEmbeddingChange();
    res.json(describeAiSettings(env, choice));
  });

  // One small call per distinct model plus one embedding. No fallbacks, so
  // the result says whether each chosen model works, not whether AI does.
  router.post('/test', requireEditable, requireJson, async (req, res, next) => {
    let runtime: AiRuntime | null;
    try {
      const config = resolveAiConfig(withSavedSettings(env, readChoice(req.body)));
      runtime = config ? createRuntime(config) : null;
    } catch (err) {
      if (!(err instanceof AiConfigError)) return next(err);
      res.status(400).json({ error: err.message });
      return;
    }
    if (!runtime) {
      res.status(400).json({ error: 'Choose a provider first.' });
      return;
    }
    if (testing) {
      res.status(409).json({ error: 'A test is already running.' });
      return;
    }
    testing = true;
    try {
      res.json({ results: await testModels(runtime) });
    } finally {
      testing = false;
    }
  });

  return router;
}

async function testModels({ config, generator, embedder }: AiRuntime): Promise<AiTestResult[]> {
  const attempt = async (target: AiTestResult['target'], model: string, call: () => Promise<unknown>): Promise<AiTestResult> => {
    const start = Date.now();
    const seconds = () => Math.round((Date.now() - start) / 100) / 10;
    try {
      await call();
      return { target, model, ok: true, seconds: seconds() };
    } catch (err) {
      console.warn(`[AI] Test of ${model} failed: ${describeProviderError(err)}`);
      return { target, model, ok: false, seconds: seconds(), error: explainProviderError(err) };
    }
  };

  // The most demanding role a model is chosen for sets its time limit.
  const models = new Map<string, AiRole>();
  for (const role of AI_ROLES) models.set(`${config.roles[role][0].provider}:${config.roles[role][0].model}`, role);

  return Promise.all([
    ...[...models.values()].map((role) => {
      const model = config.roles[role][0];
      return attempt('text', model.model, () => generator.generate({
        model,
        prompt: 'Suggest tags and a category for a bookmark titled "Async Rust in depth".',
        schema: AutoTagSchema,
        timeoutMs: ROLE_TIMEOUT_MS[role],
      }));
    }),
    ...(embedder ? [attempt('embedding', embedder.model, () => embedder.embed('Async Rust in depth'))] : []),
  ]);
}
