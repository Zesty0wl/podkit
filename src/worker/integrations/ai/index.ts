/**
 * AI provider layer: one interface over Anthropic and OpenAI, reading keys and choices from the
 * `ai_settings` document. Calls can take minutes, so request handlers must not call
 * `generate()` directly; run it inside a Workflow job step (see integrations/zen/jobs.ts).
 */
import { getSetting, openSecret } from '../../lib/settings';
import { sha256Hex } from '../../lib/crypto';
import { anthropicGenerate, anthropicListModels, anthropicTest } from './anthropic';
import { openAiGenerate, openAiListModels, openAiTest } from './openai';
import { isTransientAiError } from './errors';
import { AiError, type AiResult, type AiSettingsDoc, type GenerateRequest, type ModelInfo, type ProviderId } from './types';

export * from './types';
export { calculateCost, formatCost } from './pricing';
export { isTransientAiError } from './errors';

export const AI_SETTINGS_KEY = 'ai_settings';

export const PROVIDERS: Record<ProviderId, { name: string; defaultModel: string; models: ModelInfo[] }> = {
  anthropic: {
    name: 'Anthropic',
    defaultModel: 'claude-opus-5-5',
    // Static fallback only; replaced by the live list when a key is set.
    models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
    ],
  },
  openai: {
    name: 'OpenAI',
    defaultModel: 'gpt-5.2',
    models: [{ id: 'gpt-5.2', name: 'GPT-5.2' }],
  },
};

export function isProviderId(v: unknown): v is ProviderId {
  return v === 'anthropic' || v === 'openai';
}

export async function getAiSettings(db: D1Database): Promise<AiSettingsDoc> {
  return getSetting<AiSettingsDoc>(db, AI_SETTINGS_KEY, {});
}

export async function getProviderKey(env: Env, doc: AiSettingsDoc, provider: ProviderId): Promise<string | null> {
  return openSecret(env, doc[`${provider}_api_key`]);
}

/** A configured provider, ready to call. */
export interface AiClient {
  provider: ProviderId;
  apiKey: string;
  settings: AiSettingsDoc;
  defaultModel: string;
}

/** The active provider from settings, or null when no provider/key is configured. */
export async function getAiClient(env: Env, doc?: AiSettingsDoc): Promise<AiClient | null> {
  const settings = doc ?? (await getAiSettings(env.DB));
  const provider = settings.provider;
  if (!isProviderId(provider)) return null;
  const apiKey = await getProviderKey(env, settings, provider);
  if (!apiKey) return null;
  return { provider, apiKey, settings, defaultModel: settings.default_model || PROVIDERS[provider].defaultModel };
}

export async function isAiConfigured(env: Env): Promise<boolean> {
  return (await getAiClient(env)) !== null;
}

/** One provider call (no retries). Throws AiError. */
export async function generate(client: Pick<AiClient, 'provider' | 'apiKey'>, req: GenerateRequest): Promise<AiResult> {
  try {
    return client.provider === 'anthropic' ? await anthropicGenerate(client.apiKey, req) : await openAiGenerate(client.apiKey, req);
  } catch (err) {
    if (err instanceof AiError) throw err;
    // Network failures from fetch surface as TypeError/Error.
    const msg = err instanceof Error ? err.message : String(err);
    throw new AiError(`${PROVIDERS[client.provider].name} request failed: ${msg}`, null, isTransientAiError(err) || err instanceof TypeError);
  }
}

/**
 * Generate with bounded exponential backoff (2 s, 4 s, ...) for transient failures only.
 * Inside Workflows prefer step retries; this is for callers that run outside a step.
 */
export async function generateWithRetry(
  client: Pick<AiClient, 'provider' | 'apiKey'>,
  req: GenerateRequest,
  opts: { maxAttempts?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<AiResult> {
  const maxAttempts = opts.maxAttempts ?? 3;
  if (maxAttempts < 1) throw new Error('maxAttempts must be at least 1');
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await generate(client, req);
    } catch (err) {
      if (!isTransientAiError(err) || attempt >= maxAttempts) throw err;
      const delay = 2 ** attempt * 1000;
      console.warn(JSON.stringify({ source: 'ai', message: `transient error, retrying in ${delay / 1000}s (${attempt}/${maxAttempts})`, error: String(err) }));
      await sleep(delay);
    }
  }
}

// Live model lists change rarely; keep them for five minutes per provider+key.
const MODEL_CACHE_TTL = 300_000;
const modelCache = new Map<string, { at: number; models: ModelInfo[] }>();

/** Live model list for a provider, falling back to the static list when the API is unreachable. */
export async function listModels(provider: ProviderId, apiKey: string | null): Promise<{ models: ModelInfo[]; source: 'live' | 'static'; error?: string }> {
  if (!apiKey) return { models: PROVIDERS[provider].models, source: 'static' };
  const cacheKey = `${provider}:${(await sha256Hex(apiKey)).slice(0, 16)}`;
  const hit = modelCache.get(cacheKey);
  if (hit && Date.now() - hit.at < MODEL_CACHE_TTL) return { models: hit.models, source: 'live' };
  try {
    const models = provider === 'anthropic' ? await anthropicListModels(apiKey) : await openAiListModels(apiKey);
    if (models.length) {
      modelCache.set(cacheKey, { at: Date.now(), models });
      return { models, source: 'live' };
    }
    return { models: PROVIDERS[provider].models, source: 'static' };
  } catch (err) {
    return { models: PROVIDERS[provider].models, source: 'static', error: err instanceof Error ? err.message : String(err) };
  }
}

/** Validate a key cheaply (model list endpoint, no tokens used). Throws AiError on failure. */
export async function testProviderKey(provider: ProviderId, apiKey: string): Promise<void> {
  if (provider === 'anthropic') await anthropicTest(apiKey);
  else await openAiTest(apiKey);
}

/** Strongest model in a live list for heavy analysis (no hard-coded IDs). */
export function pickAnalysisModel(provider: ProviderId, models: ModelInfo[]): string | null {
  const ids = models.map((m) => m.id);
  if (!ids.length) return null;
  const desc = (xs: string[]) => [...xs].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  if (provider === 'anthropic') {
    const opus = desc(ids.filter((i) => i.includes('opus')));
    if (opus.length) return opus[0];
    const sonnet = desc(ids.filter((i) => i.includes('sonnet')));
    if (sonnet.length) return sonnet[0];
    return ids[0];
  }
  const full = ids.filter((i) => !/mini|nano/i.test(i));
  const pool = full.length ? full : ids;
  const pro = pool.filter((i) => /pro/i.test(i));
  return pro[0] ?? pool[0];
}

const SMALL_MODEL = /mini|nano|haiku/i;

/**
 * Model for a heavy analysis. Precedence: explicit request, sticky `analysis_model`, the
 * strongest model on the provider's live list, then the default (even if small).
 */
export async function selectAnalysisModel(client: AiClient, requested?: string | null): Promise<string> {
  if (requested) return requested;
  if (client.settings.analysis_model) return client.settings.analysis_model;
  const { models } = await listModels(client.provider, client.apiKey);
  const best = pickAnalysisModel(client.provider, models);
  if (best) return best;
  return SMALL_MODEL.test(client.defaultModel) ? PROVIDERS[client.provider].defaultModel : client.defaultModel;
}
