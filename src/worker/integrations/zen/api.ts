/**
 * /api/zen: AI insights, prompts, descriptions and AI provider settings.
 *   editor: dashboard, responses, analyses, description generation, model list
 *   admin:  prompts, provider settings and key tests
 * Every provider call that can take more than a moment runs as a 'zen' job.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../../types';
import { requireRole } from '../../lib/auth';
import { all, first, run } from '../../lib/db';
import { badRequest, jsonBody, notFound } from '../../lib/http';
import { logEvent } from '../../lib/events';
import { getSetting, openSecret, redactSecrets, sealSecret, setSetting } from '../../lib/settings';
import { getEpisode } from '../../lib/podcast';
import { startJob } from '../../jobs/queue';
import { reportExcerpt, reportStats } from '../../../shared/zen-markdown';
import {
  AI_SETTINGS_KEY, calculateCost, formatCost, getAiSettings, getProviderKey, isProviderId, listModels, PROVIDERS,
  testProviderKey, type AiSettingsDoc,
} from '../ai';
import { isPromptType, listPrompts, PROMPT_DEFAULTS, resetPrompt, savePrompt } from './prompts';
import { ZEN_KINDS, type ZenKind } from './jobs';
import { DEFAULT_SPEECH_MODELS, testAssemblyAiKey } from '../assemblyai/client';

interface ResponseRow {
  id: number;
  response_type: string;
  prompt_summary: string;
  response_text: string;
  model_used: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  reasoning_tokens: number;
  truncated: number;
  parent_id: number | null;
  job_id: string | null;
  created_at: string;
}

function withCost(r: Omit<ResponseRow, 'response_text'> & { response_text?: string }) {
  const cost = calculateCost(r.model_used || 'unknown', r.prompt_tokens || 0, r.completion_tokens || 0);
  return { ...r, truncated: !!r.truncated, cost: formatCost(cost), cost_usd: Math.round(cost * 10000) / 10000 };
}

/** Normalise legacy timestamps ("2026-11-15 11:43:45.279146") to UTC ISO. */
function iso(ts: string): string {
  if (!ts) return ts;
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(ts)) return ts;
  return ts.replace(' ', 'T').replace(/(\.\d{3})\d+$/, '$1') + 'Z';
}

const LIST_COLUMNS = 'id, response_type, prompt_summary, model_used, prompt_tokens, completion_tokens, total_tokens, reasoning_tokens, truncated, parent_id, job_id, created_at';

async function runningZenJobs(db: D1Database) {
  const rows = await all<{ id: string; status: string; progress: number; message: string; params: string; created_at: string }>(
    db,
    `SELECT id, status, progress, message, params, created_at FROM jobs WHERE type = 'zen' AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 10`,
  );
  return rows.map((r) => {
    let p: Record<string, unknown> = {};
    try {
      p = JSON.parse(r.params);
    } catch {
      /* ignore */
    }
    return { id: r.id, status: r.status, progress: r.progress, message: r.message, kind: p.kind, episode_id: p.episode_id ?? null, created_at: r.created_at };
  });
}

const KEY_FIELDS = ['anthropic_api_key', 'openai_api_key', 'assemblyai_api_key'] as const;

export const zenApi = new Hono<AppEnv>()
  // ---- Dashboard and history (editor) ----
  .get('/', requireRole('editor'), async (c) => {
    const doc = await getAiSettings(c.env.DB);
    const provider = isProviderId(doc.provider) ? doc.provider : null;
    const key = provider ? await getProviderKey(c.env, doc, provider) : null;
    const [responses, counts, jobs] = await Promise.all([
      all<ResponseRow & { head: string }>(
        c.env.DB,
        `SELECT ${LIST_COLUMNS}, substr(response_text, 1, 6000) AS head FROM zen_responses ORDER BY created_at DESC, id DESC LIMIT 30`,
      ),
      all<{ response_type: string; n: number }>(c.env.DB, 'SELECT response_type, COUNT(*) AS n FROM zen_responses GROUP BY response_type'),
      runningZenJobs(c.env.DB),
    ]);
    return c.json({
      configured: !!(provider && key),
      provider,
      provider_name: provider ? PROVIDERS[provider].name : null,
      default_model: provider ? doc.default_model || PROVIDERS[provider].defaultModel : null,
      analysis_model: doc.analysis_model || null,
      responses: responses.map(({ head, ...r }) => ({
        ...withCost({ ...r, created_at: iso(r.created_at) }),
        excerpt: reportExcerpt(head),
        stats: reportStats(head).slice(0, 4),
      })),
      counts: Object.fromEntries(counts.map((r) => [r.response_type, r.n])),
      running: jobs,
    });
  })
  .get('/responses', requireRole('editor'), async (c) => {
    const type = c.req.query('type');
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 200);
    const offset = Math.max(Number(c.req.query('offset')) || 0, 0);
    const where = type ? 'WHERE response_type = ?' : '';
    const params = type ? [type] : [];
    const [rows, total] = await Promise.all([
      all<ResponseRow>(c.env.DB, `SELECT ${LIST_COLUMNS} FROM zen_responses ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, ...params, limit, offset),
      first<{ n: number }>(c.env.DB, `SELECT COUNT(*) AS n FROM zen_responses ${where}`, ...params),
    ]);
    return c.json({ responses: rows.map((r) => withCost({ ...r, created_at: iso(r.created_at) })), total: total?.n ?? 0 });
  })
  .get('/responses/:id', requireRole('editor'), async (c) => {
    const r = await first<ResponseRow>(c.env.DB, 'SELECT * FROM zen_responses WHERE id = ?', Number(c.req.param('id')));
    if (!r) notFound('Response not found');
    const children = await all<{ id: number; prompt_summary: string; created_at: string }>(
      c.env.DB,
      'SELECT id, prompt_summary, created_at FROM zen_responses WHERE parent_id = ? ORDER BY created_at',
      r.id,
    );
    return c.json({ ...withCost({ ...r, created_at: iso(r.created_at) }), follow_ups: children.map((x) => ({ ...x, created_at: iso(x.created_at) })) });
  })
  .delete('/responses/:id', requireRole('editor'), async (c) => {
    const id = Number(c.req.param('id'));
    const res = await run(c.env.DB, 'DELETE FROM zen_responses WHERE id = ?', id);
    if (!res.meta.changes) notFound('Response not found');
    await run(c.env.DB, 'UPDATE zen_responses SET parent_id = NULL WHERE parent_id = ?', id);
    await logEvent(c.env.DB, 'zen', `Deleted Zen response ${id}`, { userId: c.var.user?.id });
    return c.json({ ok: true });
  })

  // ---- Analyses (editor): start a job, poll /api/jobs/:id ----
  .post('/analyses', requireRole('editor'), async (c) => {
    const body = await jsonBody<{ kind?: string; model?: string; response_id?: number; focus?: string }>(c.req);
    const kind = body.kind as ZenKind;
    if (!ZEN_KINDS.includes(kind) || kind === 'description') badRequest(`kind must be one of episode_recommendations, performance_insights, deep_dive`);
    const doc = await getAiSettings(c.env.DB);
    if (!isProviderId(doc.provider) || !(await getProviderKey(c.env, doc, doc.provider))) {
      badRequest('AI provider not configured. Add an API key in AI & transcription settings.');
    }
    if (kind === 'deep_dive' && body.response_id) {
      const prior = await first(c.env.DB, 'SELECT id FROM zen_responses WHERE id = ?', Number(body.response_id));
      if (!prior) notFound('Response not found');
    }
    const params: Record<string, unknown> = { kind };
    if (typeof body.model === 'string' && body.model.trim()) params.model = body.model.trim();
    if (kind === 'deep_dive') {
      if (body.response_id) params.response_id = Number(body.response_id);
      if (typeof body.focus === 'string' && body.focus.trim()) params.focus = body.focus.trim().slice(0, 1000);
    }
    const jobId = await startJob(c.env, 'zen', params, { userId: c.var.user?.id, message: 'Queued' });
    await logEvent(c.env.DB, 'zen', `Started ${kind.replace(/_/g, ' ')}`, { userId: c.var.user?.id, data: { jobId } });
    return c.json({ job_id: jobId, status: 'queued' }, 202);
  })

  // ---- Descriptions (editor) ----
  .post('/episodes/:id/description', requireRole('editor'), async (c) => {
    const id = Number(c.req.param('id'));
    const ep = await getEpisode(c.env.DB, id);
    if (!ep) notFound('Episode not found');
    const body = await jsonBody<{ title?: string; notes?: string; model?: string }>(c.req).catch(() => ({}) as { title?: string; notes?: string; model?: string });
    const doc = await getAiSettings(c.env.DB);
    if (!isProviderId(doc.provider) || !(await getProviderKey(c.env, doc, doc.provider))) {
      badRequest('AI provider not configured. Add an API key in AI & transcription settings.');
    }
    const notes = typeof body.notes === 'string' ? body.notes.slice(0, 20000) : '';
    if (!ep.transcript_key && !notes.trim()) badRequest('No transcript available for this episode. Transcribe it or add notes first.');
    const params: Record<string, unknown> = {
      kind: 'description',
      episode_id: id,
      context: { title: typeof body.title === 'string' ? body.title.slice(0, 500) : '', notes },
    };
    if (typeof body.model === 'string' && body.model.trim()) params.model = body.model.trim();
    const jobId = await startJob(c.env, 'zen', params, { episodeId: id, userId: c.var.user?.id, message: 'Queued' });
    return c.json({ job_id: jobId, status: 'queued' }, 202);
  })

  // ---- Models (editor: the dashboard offers a model override) ----
  .get('/models', requireRole('editor'), async (c) => {
    const doc = await getAiSettings(c.env.DB);
    const q = c.req.query('provider');
    const provider = isProviderId(q) ? q : isProviderId(doc.provider) ? doc.provider : 'anthropic';
    const key = await getProviderKey(c.env, doc, provider);
    const list = await listModels(provider, key);
    return c.json({
      provider,
      ...list,
      default_model: doc.provider === provider && doc.default_model ? doc.default_model : PROVIDERS[provider].defaultModel,
    });
  })

  // ---- Prompts (admin) ----
  .get('/prompts', requireRole('admin'), async (c) => c.json({ prompts: await listPrompts(c.env.DB) }))
  .put('/prompts/:type', requireRole('admin'), async (c) => {
    const type = c.req.param('type');
    if (!isPromptType(type)) badRequest('Invalid prompt type');
    const { text } = await jsonBody<{ text?: string }>(c.req);
    if (typeof text !== 'string' || !text.trim()) badRequest('Prompt cannot be empty');
    if (text.length > 50000) badRequest('Prompt is too long (50,000 characters at most)');
    await savePrompt(c.env.DB, type, text.trim());
    await logEvent(c.env.DB, 'zen', `Updated the ${type.replace(/_/g, ' ')} prompt`, { userId: c.var.user?.id });
    return c.json({ ok: true });
  })
  .post('/prompts/:type/reset', requireRole('admin'), async (c) => {
    const type = c.req.param('type');
    if (!isPromptType(type)) badRequest('Invalid prompt type');
    const text = await resetPrompt(c.env.DB, type);
    await logEvent(c.env.DB, 'zen', `Reset the ${type.replace(/_/g, ' ')} prompt to its default`, { userId: c.var.user?.id });
    return c.json({ ok: true, default_text: text });
  })
  .get('/prompts/defaults', requireRole('admin'), (c) => c.json(PROMPT_DEFAULTS))

  // ---- Provider settings (admin) ----
  .get('/settings', requireRole('admin'), async (c) => {
    const doc = await getSetting<Record<string, unknown>>(c.env.DB, AI_SETTINGS_KEY, {});
    const red = await redactSecrets(c.env, doc);
    for (const k of KEY_FIELDS) if (!red[k]) red[k] = { set: false, hint: '' };
    return c.json({
      settings: { ...red, assemblyai_speech_models: (doc.assemblyai_speech_models as string[] | undefined) ?? DEFAULT_SPEECH_MODELS, auto_explicit: doc.auto_explicit !== false },
      providers: Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, { name: p.name, default_model: p.defaultModel }])),
      default_speech_models: DEFAULT_SPEECH_MODELS,
    });
  })
  .put('/settings', requireRole('admin'), async (c) => {
    const body = await jsonBody<Record<string, unknown>>(c.req);
    const doc = await getSetting<AiSettingsDoc>(c.env.DB, AI_SETTINGS_KEY, {});
    const next: AiSettingsDoc = { ...doc };
    if ('provider' in body) {
      if (body.provider !== null && body.provider !== '' && !isProviderId(body.provider)) badRequest('provider must be anthropic or openai');
      if (isProviderId(body.provider)) next.provider = body.provider;
      else delete next.provider;
    }
    for (const k of ['default_model', 'analysis_model'] as const) {
      if (k in body) {
        const v = body[k];
        if (v !== null && typeof v !== 'string') badRequest(`${k} must be a string`);
        if (typeof v === 'string' && v.trim()) next[k] = v.trim().slice(0, 200);
        else delete next[k];
      }
    }
    if ('assemblyai_speech_models' in body) {
      const v = body.assemblyai_speech_models;
      if (v === null) delete next.assemblyai_speech_models;
      else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
        const list = (v as string[]).map((x) => x.trim()).filter(Boolean).slice(0, 5);
        if (list.length) next.assemblyai_speech_models = list;
        else delete next.assemblyai_speech_models;
      } else badRequest('assemblyai_speech_models must be a list of model names');
    }
    if ('auto_explicit' in body) {
      if (typeof body.auto_explicit !== 'boolean') badRequest('auto_explicit must be true or false');
      next.auto_explicit = body.auto_explicit as boolean;
    }
    const changedKeys: string[] = [];
    for (const k of KEY_FIELDS) {
      if (!(k in body)) continue;
      const v = body[k];
      if (v === null || v === '') {
        if (next[k]) changedKeys.push(`${k} cleared`);
        delete next[k];
      } else if (typeof v === 'string') {
        next[k] = await sealSecret(c.env, v.trim());
        changedKeys.push(`${k} set`);
      } else badRequest(`${k} must be a string or null`);
    }
    // When switching provider without a model, use that provider's default.
    if (next.provider && next.provider !== doc.provider && !('default_model' in body)) delete next.default_model;
    await setSetting(c.env.DB, AI_SETTINGS_KEY, next);
    await logEvent(c.env.DB, 'zen', 'Updated AI & transcription settings', {
      userId: c.var.user?.id,
      data: { provider: next.provider ?? null, default_model: next.default_model ?? null, keys: changedKeys },
    });
    const red = await redactSecrets(c.env, next as Record<string, unknown>);
    for (const k of KEY_FIELDS) if (!red[k]) red[k] = { set: false, hint: '' };
    return c.json({ ok: true, settings: { ...red, assemblyai_speech_models: next.assemblyai_speech_models ?? DEFAULT_SPEECH_MODELS, auto_explicit: next.auto_explicit !== false } });
  })
  .post('/settings/test', requireRole('admin'), async (c) => {
    const body = await jsonBody<{ provider?: string; api_key?: string }>(c.req);
    const provider = body.provider;
    if (provider !== 'anthropic' && provider !== 'openai' && provider !== 'assemblyai') badRequest('provider must be anthropic, openai or assemblyai');
    const doc = await getAiSettings(c.env.DB);
    const key =
      typeof body.api_key === 'string' && body.api_key.trim()
        ? body.api_key.trim()
        : provider === 'assemblyai'
          ? await getSecretField(c.env, doc, 'assemblyai_api_key')
          : await getProviderKey(c.env, doc, provider);
    if (!key) return c.json({ ok: false, error: 'No API key saved for this provider' });
    try {
      if (provider === 'assemblyai') await testAssemblyAiKey(key);
      else await testProviderKey(provider, key);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

function getSecretField(env: Env, doc: AiSettingsDoc, field: string): Promise<string | null> {
  return openSecret(env, doc[field]);
}
