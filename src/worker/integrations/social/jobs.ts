/**
 * Social background work. One job type, `social_publish`, with modes:
 *  - publish:  send the given rows now (Post now, retry). The episode need not be live.
 *  - due:      send rows whose time has come (cron). The episode must be live.
 *  - backfill: fill the weekly slot with a back-catalogue episode, then send it.
 *  - generate: write AI drafts for an episode (stored as 'draft' rows).
 * `socialGenerateJob` is also exported so it can be registered as its own type later.
 */
import type { JobContext, JobHandler } from '../../jobs/types';
import { getEpisode, getPodcast } from '../../lib/podcast';
import { resolveSocialAi, generateSocialBundle } from './ai';
import { blueskyComment, buildSocialDrafts, episodeUrl, fallbackSocialText, type Draft } from './copy';
import {
  applyBackfillNote,
  copyEpisode,
  copyPodcast,
  createBackfillPosts,
  enabledPlatforms,
  getSocialSettings,
  processSocialPost,
  saveDrafts,
} from './service';

const NO_RETRY = { retries: { limit: 0, delay: 0 } } as const;

async function publishIds(ctx: JobContext, ids: number[], requireLive: boolean) {
  let posted = 0;
  for (const [i, id] of ids.entries()) {
    const ok = await ctx.step.do(`publish post ${id}`, NO_RETRY, async () => {
      const r = await processSocialPost(ctx.env, id, { requireEpisodeLive: requireLive });
      await ctx.progress((i + 1) / ids.length, `Published ${i + 1} of ${ids.length}`);
      return r;
    });
    if (ok) posted++;
  }
  return { posted, total: ids.length };
}

export interface GenerateParams {
  episode_id: number;
  platforms: string[];
  title?: string;
  description?: string;
}

export type GenerateOutcome =
  | { success: true; drafts: Record<string, Draft>; reused: boolean }
  | { success: false; message: string; retryable?: boolean };

/** Generate drafts for an episode, falling back to template copy when AI is unavailable. */
export async function generateEpisodeDrafts(env: Env, p: GenerateParams): Promise<GenerateOutcome> {
  const db = env.DB;
  const episode = await getEpisode(db, p.episode_id);
  if (!episode) return { success: false, message: 'Episode not found' };
  const podcast = await getPodcast(db);
  const social = await getSocialSettings(db);
  const enabled = new Set(enabledPlatforms(social));
  const requested = [...new Set(p.platforms)];
  if (!requested.length || requested.some((x) => !enabled.has(x))) {
    return { success: false, message: 'One or more platforms are not enabled for publishing' };
  }
  const ce = copyEpisode(episode, { title: p.title, description: p.description });
  const cp = copyPodcast(podcast);
  const ai = await resolveSocialAi(env);
  const result = await generateSocialBundle(ai, ce, cp, requested, { db });
  if (result.success) {
    await saveDrafts(db, social, episode.id, result.drafts);
    return { success: true, drafts: result.drafts, reused: false };
  }
  if (result.retryable) return result;
  {
    // Template copy keeps the flow working without AI. It is not saved: a stored template
    // would keep masking AI once a provider is configured, and regenerating it costs nothing.
    const warning = `AI unavailable, used a simple template (${result.message})`;
    const drafts: Record<string, Draft> = {};
    for (const platform of requested) {
      drafts[platform] = { text: fallbackSocialText(ce, cp, platform), warning };
      if (platform === 'bluesky') drafts[platform].comment = blueskyComment(episodeUrl(ce, cp));
    }
    return { success: true, drafts, reused: false };
  }
}

/** Rebuild drafts from an existing saved draft (no AI call). Returns null when there is none. */
export async function reuseExistingDrafts(env: Env, p: GenerateParams): Promise<GenerateOutcome | null> {
  const db = env.DB;
  const episode = await getEpisode(db, p.episode_id);
  if (!episode) return null;
  const preferred = ['bluesky', 'twitter', 'threads', 'facebook', 'instagram'];
  const rows = (
    await db
      .prepare(`SELECT platform, text FROM social_posts WHERE episode_id = ? AND status = 'draft' AND TRIM(text) != '' ORDER BY id DESC`)
      .bind(episode.id)
      .all<{ platform: string; text: string }>()
  ).results;
  const byPlatform = new Map<string, string>();
  for (const r of rows) if (!byPlatform.has(r.platform)) byPlatform.set(r.platform, r.text);
  const source = preferred.map((pl) => byPlatform.get(pl)).find(Boolean);
  if (!source) return null;
  const podcast = await getPodcast(db);
  const social = await getSocialSettings(db);
  const drafts = buildSocialDrafts(copyEpisode(episode, { title: p.title, description: p.description }), copyPodcast(podcast), [...new Set(p.platforms)], source);
  await saveDrafts(db, social, episode.id, drafts);
  return { success: true, drafts, reused: true };
}

export const socialGenerateJob: JobHandler = async (ctx) => {
  const p = ctx.params as unknown as GenerateParams;
  return ctx.step.do('generate drafts', NO_RETRY, async () => {
    await ctx.progress(0.1, 'Writing drafts');
    const r = await generateEpisodeDrafts(ctx.env, p);
    return JSON.parse(JSON.stringify(r)) as Record<string, never>;
  });
};

export const socialPublishJob: JobHandler = async (ctx) => {
  const mode = String(ctx.params.mode ?? 'publish');
  if (mode === 'generate') return socialGenerateJob(ctx);

  if (mode === 'backfill') {
    const slot = String(ctx.params.slot ?? '');
    if (!slot) throw new Error('Missing backfill slot');
    const created = await ctx.step.do('create backfill posts', NO_RETRY, async () => {
      await ctx.progress(0.1, 'Writing back-catalogue posts');
      const ai = await resolveSocialAi(ctx.env);
      return createBackfillPosts(ctx.env, slot, ai);
    });
    const res = await publishIds(ctx, created.postIds, false);
    await ctx.step.do('apply notes', NO_RETRY, async () => {
      for (const [id, note] of Object.entries(created.notes)) await applyBackfillNote(ctx.env.DB, Number(id), note);
      return null;
    });
    return { ...res, episode_id: created.episodeId, slot };
  }

  const ids = (Array.isArray(ctx.params.post_ids) ? ctx.params.post_ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return publishIds(ctx, ids, mode === 'due' || ctx.params.require_live === true);
};
