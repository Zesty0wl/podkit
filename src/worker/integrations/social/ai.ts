/**
 * AI copy generation for social posts: one shared, fact-checked draft per episode, adapted
 * deterministically for every network (port of generate_social_bundle and friends).
 *
 * The model call goes through a small port (`SocialAi`) so this module does not depend on the
 * shape of the AI provider layer. `resolveSocialAi()` is the single place that binds it.
 */
import { first } from '../../lib/db';
import { resolveTextAi } from './ai-binding';
import { isTransientAiError as sharedIsTransient } from '../ai/errors';
import {
  OMNIPOST_PLATFORMS,
  appendEpisodeLink,
  blueskyComment,
  buildSocialDrafts,
  effectiveLength,
  episodeUrl,
  fitToLimit,
  isArchiveEpisode,
  normaliseDashes,
  stripEmoji,
  stripHtml,
  type CopyEpisode,
  type CopyPodcast,
  type Draft,
} from './copy';
import { DEFAULT_SOCIAL_PROMPT, FACT_CHECK_PROMPT, SOCIAL_PROMPT_TYPE, buildPromptParams, formatPrompt } from './prompts';

/** Minimal text-generation port used by social copy. */
export interface SocialAi {
  /** Return the model's text reply. Throw on failure; mark transient failures (see isTransientAiError). */
  generate(system: string, user: string, opts: { maxTokens: number }): Promise<string>;
}

/** True when an AI error is worth retrying later (overloaded, rate limited, 5xx). */
export function isTransientAiError(err: unknown): boolean {
  if (sharedIsTransient(err)) return true;
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; statusCode?: number; transient?: boolean; retryable?: boolean };
  if (e.transient || e.retryable) return true;
  const s = e.status ?? e.statusCode;
  return s === 408 || s === 429 || s === 529 || (typeof s === 'number' && s >= 500 && s < 600);
}

export async function resolveSocialAi(env: Env): Promise<SocialAi | null> {
  return resolveTextAi(env);
}

export type GenerateResult =
  | { success: true; text: string; warning?: string; comment?: string }
  | { success: false; message: string; retryable?: boolean };

export type BundleResult =
  | { success: true; drafts: Record<string, Draft>; reused?: boolean }
  | { success: false; message: string; retryable?: boolean };

async function verifyPost(ai: SocialAi, notes: string, post: string): Promise<{ ok: boolean; issues: string }> {
  const verdict = ((await ai.generate(FACT_CHECK_PROMPT, `EPISODE NOTES:\n${notes}\n\nPOST:\n${post}`, { maxTokens: 1000 })) || '').trim();
  const ok = verdict.toUpperCase().replace(/\.+$/, '').trim() === 'OK';
  return { ok, issues: ok ? '' : verdict };
}

async function socialPromptTemplate(db: D1Database | null): Promise<string> {
  if (!db) return DEFAULT_SOCIAL_PROMPT;
  try {
    const row = await first<{ prompt_text: string }>(db, 'SELECT prompt_text FROM zen_prompts WHERE prompt_type = ?', SOCIAL_PROMPT_TYPE);
    return row?.prompt_text?.trim() ? row.prompt_text : DEFAULT_SOCIAL_PROMPT;
  } catch {
    return DEFAULT_SOCIAL_PROMPT;
  }
}

/**
 * Generate one post for `platform` ('shared' for the cross-network draft). Regenerates up to
 * twice when over length, then fact-checks and regenerates once with the checker's notes.
 */
export async function generateSocialText(
  ai: SocialAi | null,
  episode: CopyEpisode,
  podcast: CopyPodcast,
  platform: string,
  opts: { archive?: boolean; db?: D1Database | null } = {},
): Promise<GenerateResult> {
  if (!ai) return { success: false, message: 'No AI provider configured. Set one up in AI settings.' };
  const archive = !!opts.archive;
  const url = episodeUrl(episode, podcast);
  const params = buildPromptParams(podcast, platform, archive);
  const template = await socialPromptTemplate(opts.db ?? null);
  let system: string;
  try {
    system = formatPrompt(template, params);
  } catch {
    // A customised prompt with stray braces must not break generation.
    system = formatPrompt(DEFAULT_SOCIAL_PROMPT, params);
  }

  const about = stripHtml(podcast.description ?? '').slice(0, 500);
  const description = stripHtml(episode.description ?? '').slice(0, 3500);
  const parts = [`Platform: ${params.platform_name}`, `Podcast: ${podcast.title}`];
  if (about) parts.push(`About the podcast: ${about}`);
  parts.push(`Episode title: ${episode.title}`);
  if (episode.episode_number) parts.push(`Episode number: ${episode.episode_number}`);
  if (description) parts.push(`Episode description:\n${description}`);
  const userPrompt = parts.join('\n');
  const limit = Number(params.limit);

  const attempt = async (prompt: string) => {
    // Generous budget for reasoning models that spend tokens before the visible reply.
    const raw = (await ai.generate(system, prompt, { maxTokens: 2000 })) || '';
    let text = stripEmoji(raw.trim().replace(/^"+|"+$/g, '')).trim();
    text = normaliseDashes(text);
    // Posts never carry links (X penalises them; Bluesky's goes in the first reply).
    return text.replace(/\s*https?:\/\/\S+/g, '').trim();
  };

  const enforceLength = async (t: string) => {
    for (let i = 0; i < 2; i++) {
      const over = effectiveLength(platform, t) - limit;
      if (over <= 0) break;
      const retry =
        `${userPrompt}\n\nYour previous draft was ${over} characters over the ${limit}-character hard limit. It read:\n${t}\n\n` +
        `Rewrite it in at most ${limit - 20} characters: tighten the hook, keep the "New ... episode:" line intact, complete sentences only, same angle.`;
      const shorter = await attempt(retry);
      if (shorter && effectiveLength(platform, shorter) < effectiveLength(platform, t)) t = shorter;
      else break;
    }
    return fitToLimit(platform, t);
  };

  try {
    let text = await attempt(userPrompt);
    if (!text) return { success: false, message: 'AI returned an empty response' };
    text = await enforceLength(text);

    let warning = '';
    const check = await verifyPost(ai, description, text);
    if (!check.ok && check.issues) {
      const fixPrompt =
        `${userPrompt}\n\nYour previous draft:\n${text}\n\nA fact check found these problems:\n${check.issues}\n\n` +
        'Write a corrected post that fixes every problem, using only claims the description supports. Keep the same two-paragraph structure and voice.';
      const fixed = await attempt(fixPrompt);
      if (fixed) {
        const fitted = await enforceLength(fixed);
        const check2 = await verifyPost(ai, description, fitted);
        text = fitted;
        if (!check2.ok && check2.issues) warning = `Fact check still flags: ${check2.issues.slice(0, 300)}`;
      } else {
        warning = `Fact check flagged: ${check.issues.slice(0, 300)}`;
      }
    }
    const result: GenerateResult = { success: true, text: appendEpisodeLink(platform, text, url) };
    if (warning) result.warning = warning;
    if (platform === 'bluesky') result.comment = blueskyComment(url);
    return result;
  } catch (err) {
    if (isTransientAiError(err)) {
      return {
        success: false,
        retryable: true,
        message: 'The AI provider is temporarily overloaded. Please try generating the draft again shortly.',
      };
    }
    return { success: false, message: `AI generation failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Generate and fact-check once, then adapt that copy for each platform. */
export async function generateSocialBundle(
  ai: SocialAi | null,
  episode: CopyEpisode,
  podcast: CopyPodcast,
  platforms: string[],
  opts: { archive?: boolean; db?: D1Database | null; now?: Date } = {},
): Promise<BundleResult> {
  const requested = [...new Set(platforms)];
  const supported = new Set<string>(OMNIPOST_PLATFORMS);
  if (!requested.length || requested.some((p) => !supported.has(p))) {
    return { success: false, message: 'No valid social platforms requested' };
  }
  const archive = opts.archive ?? isArchiveEpisode(episode, opts.now);
  const shared = await generateSocialText(ai, episode, podcast, 'shared', { archive, db: opts.db });
  if (!shared.success) return shared;
  return {
    success: true,
    drafts: buildSocialDrafts(episode, podcast, requested, shared.text, { warning: shared.warning ?? '', archive }),
  };
}
