/**
 * Zen background jobs (type 'zen'). Each analysis or description is one Workflow instance:
 * prepare the brief, call the provider (retried durably on transient errors), store the result.
 *
 * params.kind: 'episode_recommendations' | 'performance_insights' | 'deep_dive' | 'description'
 *   model?: string            explicit model (analyses)
 *   response_id?: number      deep dive: earlier response to build on
 *   focus?: string            deep dive: operator focus
 *   episode_id?: number       description
 *   context?: {title, notes}  description: unsaved title/notes from the editor
 */
import { NonRetryableError } from 'cloudflare:workflows';
import type { JobHandler } from '../../jobs/types';
import { first, run } from '../../lib/db';
import { logEvent } from '../../lib/events';
import { getEpisode, getPodcast } from '../../lib/podcast';
import {
  AiError, calculateCost, formatCost, generate, getAiClient, isTransientAiError, PROVIDERS, selectAnalysisModel,
  type AiResult, type Effort,
} from '../ai';
import { buildCatalogueBrief } from './brief-catalogue';
import { buildEvidenceBrief } from './brief-evidence';
import { correctEpisodeDescription, descriptionToHtml } from './description';
import { DEEP_DIVE_ADDENDUM, DEFAULT_INSIGHTS_SYSTEM_PROMPT, fillTemplate, FORMAT_GUIDE, getPrompt } from './prompts';
import { parseVtt } from '../assemblyai/vtt';

export const ZEN_KINDS = ['episode_recommendations', 'performance_insights', 'deep_dive', 'description'] as const;
export type ZenKind = (typeof ZEN_KINDS)[number];

// Visible-answer budgets: reports are a 1-5 minute read. Thinking gets separate headroom.
const MAX_TOKENS: Record<ZenKind, number> = {
  performance_insights: 3000,
  episode_recommendations: 3500, // room for chart blocks
  deep_dive: 2500,
  description: 4000,
};
// Writing a report from a prepared brief doesn't need deep reasoning; medium keeps runs short.
const ANALYSIS_EFFORT: Effort = 'medium';

interface Prepared {
  kind: ZenKind;
  system: string | null;
  prompt: string;
  model: string;
  maxTokens: number;
  effort: Effort | null;
  summary: string;
}

const NOT_CONFIGURED = 'AI provider not configured. Add an API key in AI & transcription settings.';

/** Compact transcript for prompts: one line per speaker turn with its start time. */
export function transcriptForPrompt(vtt: string): string {
  const parsed = parseVtt(vtt);
  if (!parsed.segments.length) return vtt;
  return parsed.segments.map((s) => `[${s.start_label}] ${s.speaker ? `${s.speaker}: ` : ''}${s.text}`).join('\n');
}

function formatDuration(seconds: number): string {
  if (!seconds) return 'Unknown';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

async function prepare(env: Env, params: Record<string, unknown>): Promise<Prepared> {
  const kind = params.kind as ZenKind;
  if (!ZEN_KINDS.includes(kind)) throw new NonRetryableError(`Unknown Zen job kind: ${String(kind)}`);
  const client = await getAiClient(env);
  if (!client) throw new NonRetryableError(NOT_CONFIGURED);
  const podcast = await getPodcast(env.DB);
  const requested = typeof params.model === 'string' && params.model ? params.model : null;

  if (kind === 'description') {
    const id = Number(params.episode_id);
    const ep = await getEpisode(env.DB, id);
    if (!ep) throw new NonRetryableError('Episode not found');
    const ctx = (params.context ?? {}) as { title?: string; notes?: string };
    let transcript = '';
    if (ep.transcript_key) {
      const obj = await env.MEDIA.get(ep.transcript_key);
      if (obj) transcript = transcriptForPrompt(await obj.text());
    }
    const notes = (ctx.notes ?? '').trim();
    if (!transcript && !notes) throw new NonRetryableError('No transcript available for this episode. Transcribe it or add notes first.');
    const pub = ep.published_at
      ? new Date(ep.published_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: podcast.timezone })
      : 'Not scheduled';
    const promptText = await getPrompt(env.DB, 'episode_description');
    const prompt = [
      `Episode Title: ${ctx.title?.trim() || ep.title}`,
      `Duration: ${formatDuration(ep.duration_seconds)}`,
      `Publish Date: ${pub}`,
      notes ? `\nNOTES FROM THE HOSTS:\n${notes}` : '',
      transcript ? `\nTRANSCRIPT:\n${transcript}` : '',
      '',
      promptText,
    ].join('\n');
    return { kind, system: null, prompt, model: requested ?? client.defaultModel, maxTokens: MAX_TOKENS.description, effort: null, summary: `Description for episode ${id}` };
  }

  const model = await selectAnalysisModel(client, requested);

  if (kind === 'episode_recommendations') {
    const b = await buildCatalogueBrief(env);
    if (!b.total_episodes) throw new NonRetryableError('No published episodes found');
    const system = await getPrompt(env.DB, 'episode_recs_system');
    const user = fillTemplate(await getPrompt(env.DB, 'episode_recs_user'), {
      podcast_title: podcast.title,
      podcast_description: (podcast.description || '').replace(/<[^>]+>/g, ' ').slice(0, 400),
      intelligence_brief: b.brief,
      catalogue_brief: b.brief,
      next_codes: b.next_codes,
      top_performers: b.top_performers,
      all_titles: b.all_titles,
      total_episodes: b.total_episodes,
    });
    return { kind, system: system + FORMAT_GUIDE, prompt: user, model, maxTokens: MAX_TOKENS[kind], effort: ANALYSIS_EFFORT, summary: `Analysed ${b.total_episodes} episodes for content recommendations` };
  }

  const { brief, summary } = await buildEvidenceBrief(env);
  if (kind === 'performance_insights') {
    const system = await getPrompt(env.DB, 'insights_system');
    const user = fillTemplate(await getPrompt(env.DB, 'insights_user'), { podcast_title: podcast.title, evidence_brief: brief, intelligence_brief: brief });
    return {
      kind,
      system: system + FORMAT_GUIDE,
      prompt: user,
      model,
      maxTokens: MAX_TOKENS[kind],
      effort: ANALYSIS_EFFORT,
      summary: `Explained ${summary.downloads_30.toLocaleString('en-GB')} downloads (30 days): ${summary.anomalies} spikes/dips, ${summary.suspect_30.toLocaleString('en-GB')} suspect`,
    };
  }

  // Deep dive: one thread, building on an earlier report.
  const focus = typeof params.focus === 'string' ? params.focus.trim().slice(0, 1000) : '';
  const prior = params.response_id ? await first<{ response_text: string }>(env.DB, 'SELECT response_text FROM zen_responses WHERE id = ?', Number(params.response_id)) : null;
  const prompt = [
    `Podcast: "${podcast.title}"`,
    prior?.response_text ? `## Prior briefing (your previous output, for context)\n${prior.response_text}\n` : '',
    `## Fresh evidence brief (current data)\n${brief}`,
    focus ? `\n## Operator focus\n${focus}\n` : '',
    '## Task',
    'Pick ONE thread that most rewards deeper analysis right now (use the operator focus if provided,',
    'otherwise the highest-impact unexplained spike, dip, source or shift). Go deep on it per the system instructions.',
    'Do NOT re-summarise the whole briefing.',
  ].join('\n');
  return {
    kind,
    system: DEFAULT_INSIGHTS_SYSTEM_PROMPT + DEEP_DIVE_ADDENDUM + FORMAT_GUIDE,
    prompt,
    model,
    maxTokens: MAX_TOKENS.deep_dive,
    effort: ANALYSIS_EFFORT,
    summary: focus ? `Deep dive: ${focus.slice(0, 200)}` : 'Deep dive on highest-signal thread',
  };
}

const KIND_LABEL: Record<ZenKind, string> = {
  episode_recommendations: 'Episode recommendations',
  performance_insights: 'Stats explained',
  deep_dive: 'Deep dive',
  description: 'Episode description',
};

export const zenJob: JobHandler = async ({ env, jobId, params, step, progress }) => {
  const prepared = await step.do('prepare brief', async () => {
    await progress(0.05, 'Gathering the data…');
    const p = await prepare(env, params);
    await progress(0.2, `Writing with ${p.model}… this usually takes one to three minutes.`);
    return p;
  });

  const result = await step.do(
    'generate',
    { retries: { limit: 2, delay: '5 seconds', backoff: 'exponential' }, timeout: '20 minutes' },
    async (): Promise<AiResult> => {
      const client = await getAiClient(env);
      if (!client) throw new NonRetryableError(NOT_CONFIGURED);
      try {
        const r = await generate(client, {
          model: prepared.model,
          system: prepared.system,
          prompt: prepared.prompt,
          maxTokens: prepared.maxTokens,
          effort: prepared.effort,
        });
        if (r.refused && !r.text) throw new NonRetryableError(`${PROVIDERS[client.provider].name} declined this request. Try again or choose another model.`);
        if (!r.text.trim()) {
          const hint = r.truncated
            ? ` The whole token budget went on reasoning${r.reasoningTokens ? ` (${r.reasoningTokens} tokens)` : ''}; try a non-reasoning model.`
            : ' Please try again.';
          throw new NonRetryableError(`No response generated.${hint}`);
        }
        return r;
      } catch (err) {
        if (err instanceof NonRetryableError) throw err;
        if (err instanceof AiError && !isTransientAiError(err)) throw new NonRetryableError(err.message);
        throw err;
      }
    },
  );

  return step.do('save result', async () => {
    const cost = calculateCost(result.servedBy ?? result.model, result.inputTokens, result.outputTokens);
    const tokens = {
      prompt: result.inputTokens,
      completion: result.outputTokens,
      reasoning: result.reasoningTokens,
      total: result.inputTokens + result.outputTokens,
    };
    const model = result.servedBy ?? result.model;
    const warning = result.truncated ? 'The answer may be cut off: the model hit its token limit. Run it again or edit by hand.' : undefined;

    if (prepared.kind === 'description') {
      const ep = await getEpisode(env.DB, Number(params.episode_id));
      const podcast = await getPodcast(env.DB);
      let html = await descriptionToHtml(result.text);
      if (ep) html = correctEpisodeDescription({ ...ep, description: html }, podcast.timezone).html;
      await logEvent(env.DB, 'zen', `Generated a description for "${ep?.title ?? params.episode_id}" with ${model}`, {
        data: { jobId, tokens, cost: formatCost(cost), truncated: result.truncated },
      });
      return { kind: prepared.kind, description: html, model, tokens, cost: formatCost(cost), truncated: result.truncated, warning };
    }

    const res = await run(
      env.DB,
      `INSERT INTO zen_responses (response_type, prompt_summary, response_text, model_used, prompt_tokens, completion_tokens, total_tokens,
                                  job_id, reasoning_tokens, truncated, parent_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      prepared.kind === 'deep_dive' ? 'performance_deep_dive' : prepared.kind,
      prepared.summary,
      result.text,
      model,
      tokens.prompt,
      tokens.completion,
      tokens.total,
      jobId,
      tokens.reasoning,
      result.truncated ? 1 : 0,
      params.response_id ? Number(params.response_id) : null,
    );
    const responseId = Number(res.meta.last_row_id);
    await logEvent(env.DB, 'zen', `${KIND_LABEL[prepared.kind]} ready (${model}, ${formatCost(cost)})`, { data: { jobId, responseId, tokens } });
    return { kind: prepared.kind, response_id: responseId, model, tokens, cost: formatCost(cost), truncated: result.truncated, warning };
  });
};
