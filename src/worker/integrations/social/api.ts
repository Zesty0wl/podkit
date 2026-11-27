/**
 * /api/social: Omnipost settings (admin), the per-episode composer and post actions (editor).
 */
import { Hono } from 'hono';
import type { AppEnv } from '../../types';
import { requireRole } from '../../lib/auth';
import { all, first, run } from '../../lib/db';
import { badRequest, conflict, jsonBody, notFound } from '../../lib/http';
import { getPodcast, getEpisode, isPublished, mediaUrl, type Episode } from '../../lib/podcast';
import { redactSecrets, sealSecret } from '../../lib/settings';
import { nowIso, toIso } from '../../lib/time';
import { logEvent } from '../../lib/events';
import { startJob } from '../../jobs/queue';
import { JOB_HANDLERS } from '../../jobs/registry';
import { resolveSocialAi } from './ai';
import {
  OMNIPOST_PLATFORMS,
  PLATFORM_LIMITS,
  PLATFORM_NAMES,
  episodeUrl,
  fallbackSocialText,
  isArchiveEpisode,
  normaliseSocialFreshness,
} from './copy';
import { generateEpisodeDrafts, reuseExistingDrafts, type GenerateParams } from './jobs';
import {
  copyEpisode,
  copyPodcast,
  defaultSchedule,
  enabledPlatforms,
  ensureInstallationId,
  getOmnipostClient,
  getPost,
  getSocialSettings,
  localInputValue,
  nextDefaultSlot,
  omnipostConfigured,
  omnipostEnabled,
  omnipostSettings,
  parseScheduleInput,
  pickBackfillEpisode,
  postTargetFields,
  refreshPostFromOmnipost,
  saveSocialSettings,
  socialAccountName,
  socialPublishProgress,
  type SocialPostRow,
  type SocialSettings,
} from './service';

export const socialApi = new Hono<AppEnv>();
socialApi.use('*', requireRole('editor'));

const admin = requireRole('admin');

function intParam(v: string | undefined): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) notFound();
  return n;
}

async function loadEpisode(db: D1Database, id: number): Promise<Episode> {
  const e = await getEpisode(db, id);
  if (!e) notFound('Episode not found');
  return e;
}

/** Job type for AI drafts: its own type once registered, otherwise a mode of social_publish. */
const GENERATE_JOB_TYPE = 'social_generate' in JOB_HANDLERS ? 'social_generate' : 'social_publish';

// ---------------------------------------------------------------------------
// Settings (admin)
// ---------------------------------------------------------------------------

async function settingsView(env: Env, social: SocialSettings) {
  const db = env.DB;
  const podcast = await getPodcast(db);
  const tz = podcast.timezone || 'Europe/London';
  const cfg = omnipostSettings(social);
  const { day, time } = defaultSchedule(social);
  const accountsByPlatform: Record<string, unknown[]> = {};
  for (const p of OMNIPOST_PLATFORMS) accountsByPlatform[p] = (cfg.accounts_cache ?? []).filter((a) => a.platform === p);
  const redacted = await redactSecrets(env, { api_token_enc: cfg.api_token_enc ?? null });
  const next = nextDefaultSlot(social, tz);
  const nextEp = social.backfill_enabled ? await pickBackfillEpisode(db) : null;
  const last = await first<{ episode_id: number; posted_at: string | null; title: string | null }>(
    db,
    `SELECT sp.episode_id, sp.posted_at, e.title FROM social_posts sp LEFT JOIN episodes e ON e.id = sp.episode_id
      WHERE sp.source = 'backfill' AND sp.status = 'posted' ORDER BY sp.posted_at DESC LIMIT 1`,
  );
  return {
    default_day: day,
    default_time: time,
    backfill_enabled: !!social.backfill_enabled,
    timezone: tz,
    next_slot: { utc: toIso(next), local: localInputValue(next, tz) },
    backfill: {
      next_episode: nextEp ? { id: nextEp.id, title: nextEp.title } : null,
      last: last && last.title ? { episode_id: last.episode_id, title: last.title, posted_at: last.posted_at } : null,
    },
    omnipost: {
      configured: omnipostConfigured(social),
      enabled: omnipostEnabled(social),
      api_url: cfg.api_url ?? '',
      token: redacted.api_token_enc && typeof redacted.api_token_enc === 'object' ? redacted.api_token_enc : { set: false, hint: '' },
      installation_id: cfg.installation_id ?? '',
      selected_accounts: cfg.selected_accounts ?? {},
      accounts_by_platform: accountsByPlatform,
    },
    platform_names: Object.fromEntries(OMNIPOST_PLATFORMS.map((p) => [p, PLATFORM_NAMES[p]])),
  };
}

socialApi.get('/settings', admin, async (c) => {
  return c.json(await settingsView(c.env, await getSocialSettings(c.env.DB)));
});

socialApi.put('/settings', admin, async (c) => {
  const body = await jsonBody<{
    default_day?: number | string;
    default_time?: string;
    backfill_enabled?: boolean;
    api_url?: string;
    api_token?: string;
    selected_accounts?: Record<string, string>;
    enabled?: boolean;
  }>(c.req);
  const db = c.env.DB;
  const social = await getSocialSettings(db);
  const warnings: string[] = [];

  let day = Number(body.default_day ?? 1);
  if (!Number.isInteger(day) || day < 0 || day > 6) day = 1;
  let time = String(body.default_time ?? '11:00').trim();
  const tm = /^(\d{1,2}):(\d{1,2})$/.exec(time);
  time = tm && Number(tm[1]) <= 23 && Number(tm[2]) <= 59 ? `${tm[1].padStart(2, '0')}:${tm[2].padStart(2, '0')}` : '11:00';
  social.default_day = day;
  social.default_time = time;
  social.backfill_enabled = !!body.backfill_enabled;

  const cfg = (social.omnipost ??= {});
  const apiUrl = (body.api_url ?? '').trim().replace(/\/+$/, '');
  const apiToken = (body.api_token ?? '').trim();
  if (apiUrl) cfg.api_url = apiUrl;
  if (apiToken) cfg.api_token_enc = await sealSecret(c.env, apiToken);
  ensureInstallationId(social);

  const client = await getOmnipostClient(c.env, social);
  const connection = client ? await client.testConnection() : { success: false as const, message: 'API URL and token are required' };
  if (connection.success) {
    cfg.accounts_cache = connection.accounts;
    cfg.platforms_cache = connection.platforms;
  } else {
    warnings.push(`Omnipost connection failed: ${connection.message}`);
  }
  const byId = new Map((cfg.accounts_cache ?? []).map((a) => [a.id, a]));
  const selected: Record<string, string> = {};
  for (const p of OMNIPOST_PLATFORMS) {
    const id = (body.selected_accounts?.[p] ?? '').trim();
    const acc = byId.get(id);
    if (acc && acc.platform === p) selected[p] = id;
  }
  cfg.selected_accounts = selected;
  cfg.enabled = !!body.enabled;
  if (cfg.enabled && !connection.success) {
    cfg.enabled = false;
    warnings.push('Omnipost was left disabled because the connection test failed.');
  } else if (cfg.enabled && !Object.keys(selected).length) {
    cfg.enabled = false;
    warnings.push('Select at least one Omnipost account before enabling publishing.');
  }
  await saveSocialSettings(db, social);
  await logEvent(db, 'social', 'Social media settings saved', { userId: c.var.user?.id });
  return c.json({ ...(await settingsView(c.env, social)), warnings });
});

/** Test unsaved (or stored) connection details without saving. */
socialApi.post('/test', admin, async (c) => {
  const body = await jsonBody<{ api_url?: string; api_token?: string }>(c.req).catch(() => ({}) as { api_url?: string; api_token?: string });
  const social = await getSocialSettings(c.env.DB);
  const client = await getOmnipostClient(c.env, social, { apiUrl: body.api_url, apiToken: body.api_token });
  if (!client) return c.json({ success: false, message: 'API URL and token are required' }, 400);
  return c.json(await client.testConnection());
});

/** Re-read accounts from Omnipost with the stored credentials and cache them. */
socialApi.post('/refresh-accounts', admin, async (c) => {
  const db = c.env.DB;
  const social = await getSocialSettings(db);
  const client = await getOmnipostClient(c.env, social);
  if (!client) return c.json({ success: false, message: 'API URL and token are required' }, 400);
  const r = await client.testConnection();
  if (r.success) {
    const cfg = (social.omnipost ??= {});
    cfg.accounts_cache = r.accounts;
    cfg.platforms_cache = r.platforms;
    await saveSocialSettings(db, social);
  }
  return c.json({ ...r, settings: await settingsView(c.env, social) });
});

socialApi.post('/disconnect', admin, async (c) => {
  const db = c.env.DB;
  const social = await getSocialSettings(db);
  social.omnipost = { installation_id: omnipostSettings(social).installation_id, enabled: false };
  await saveSocialSettings(db, social);
  await logEvent(db, 'social', 'Omnipost disconnected', { userId: c.var.user?.id });
  return c.json({ success: true, message: 'Omnipost disconnected. Historical posts were not changed.', settings: await settingsView(c.env, social) });
});

// ---------------------------------------------------------------------------
// Episode composer (editor)
// ---------------------------------------------------------------------------

socialApi.get('/episodes/:id', async (c) => {
  const db = c.env.DB;
  const episode = await loadEpisode(db, intParam(c.req.param('id')));
  const podcast = await getPodcast(db);
  const tz = podcast.timezone || 'Europe/London';
  const social = await getSocialSettings(db);
  const platforms = enabledPlatforms(social);
  const cp = copyPodcast(podcast);
  const archive = isArchiveEpisode(episode);

  let posts = await all<SocialPostRow>(db, 'SELECT * FROM social_posts WHERE episode_id = ? ORDER BY created_at DESC, id DESC', episode.id);
  // Keep the "New …" / "From the … archive" label of unsent drafts in line with release age.
  let changed = false;
  for (const p of posts) {
    if (p.status !== 'draft' || !p.text?.trim()) continue;
    const norm = normaliseSocialFreshness(p.text, podcast, archive);
    if (norm !== p.text) {
      await run(db, 'UPDATE social_posts SET text = ?, updated_at = ? WHERE id = ?', norm, nowIso(), p.id);
      changed = true;
    }
  }
  if (changed) posts = await all<SocialPostRow>(db, 'SELECT * FROM social_posts WHERE episode_id = ? ORDER BY created_at DESC, id DESC', episode.id);

  // Latest saved text per platform (draft, scheduled or sent): a page visit never regenerates it.
  const prefill: Record<string, { text: string; comment_text: string }> = {};
  for (const p of platforms) {
    const last = posts.filter((x) => x.platform === p).sort((a, b) => b.id - a.id)[0];
    if (last && last.text?.trim()) prefill[p] = { text: last.text, comment_text: last.comment_text };
  }
  const slot = nextDefaultSlot(social, tz);
  return c.json({
    episode: {
      id: episode.id,
      title: episode.title,
      slug: episode.slug,
      status: episode.status,
      published_at: episode.published_at,
      live: isPublished(episode),
      artwork_url: mediaUrl('', episode.artwork_key || podcast.artwork_key),
    },
    podcast: { title: podcast.title, artwork_url: mediaUrl('', podcast.artwork_key), timezone: tz },
    configured: omnipostConfigured(social),
    platforms: platforms.map((p) => ({ id: p, name: PLATFORM_NAMES[p], handle: socialAccountName(social, p), limit: PLATFORM_LIMITS[p] })),
    platform_names: PLATFORM_NAMES,
    posts,
    prefill,
    archive,
    default_slot: { utc: toIso(slot), local: localInputValue(slot, tz) },
    episode_link: episodeUrl(episode, cp),
    publish_batch_id: crypto.randomUUID().replace(/-/g, ''),
  });
});

socialApi.post('/episodes/:id/generate', async (c) => {
  const db = c.env.DB;
  const episode = await loadEpisode(db, intParam(c.req.param('id')));
  const body = await jsonBody<{ platforms?: string[]; platform?: string; reuse_existing?: boolean; title?: string; description?: string }>(c.req);
  const social = await getSocialSettings(db);
  const requested = [...new Set(Array.isArray(body.platforms) ? body.platforms.map(String) : [String(body.platform ?? '')])];
  const enabled = new Set(enabledPlatforms(social));
  if (!requested.length || requested.some((p) => !enabled.has(p))) {
    return c.json({ success: false, message: 'One or more platforms are not enabled for publishing' }, 400);
  }
  const params: GenerateParams = { episode_id: episode.id, platforms: requested, title: body.title, description: body.description };
  if (body.reuse_existing) {
    const reused = await reuseExistingDrafts(c.env, params);
    if (reused) return c.json(reused);
  }
  // Without an AI provider the template copy is instant; with one, generation runs as a job.
  if (!(await resolveSocialAi(c.env))) return c.json(await generateEpisodeDrafts(c.env, params));
  const jobId = await startJob(c.env, GENERATE_JOB_TYPE, { mode: 'generate', ...params }, {
    episodeId: episode.id,
    userId: c.var.user?.id,
    message: 'Writing social drafts',
  });
  return c.json({ success: true, job_id: jobId }, 202);
});

interface ComposeBody {
  mode?: string;
  publish_batch_id?: string;
  posts?: { platform: string; text?: string; comment?: string }[];
  include_artwork?: boolean;
  scheduled_at?: string;
}

function normaliseBatchId(raw: string | undefined): string | null {
  const v = (raw ?? '').trim().toLowerCase().replace(/[{}]/g, '');
  const hex = v.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  if (v.includes('-') && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)) return null;
  return hex;
}

function postSummary(p: Pick<SocialPostRow, 'id' | 'platform' | 'status'>) {
  return { id: p.id, platform: p.platform, platform_name: PLATFORM_NAMES[p.platform] ?? p.platform, status: p.status };
}

async function replayBatch(c: import('hono').Context<AppEnv>, episodeId: number, batchId: string, selected: string[]) {
  const db = c.env.DB;
  const existing = await all<SocialPostRow>(db, 'SELECT * FROM social_posts WHERE publish_batch_id = ? ORDER BY id', batchId);
  if (!existing.length) return null;
  const platforms = new Set(existing.map((p) => p.platform));
  if (existing.some((p) => p.episode_id !== episodeId) || platforms.size !== selected.length || selected.some((p) => !platforms.has(p))) {
    return c.json({ success: false, message: 'Publishing batch does not match this request.' }, 400);
  }
  const ids = existing.map((p) => p.id);
  let jobId: string | undefined;
  if (existing.some((p) => p.status === 'scheduled')) {
    jobId = await startJob(c.env, 'social_publish', { mode: 'publish', post_ids: ids }, { episodeId, userId: c.var.user?.id, message: 'Publishing social posts' });
  }
  return c.json({ success: true, replayed: true, post_ids: ids, job_id: jobId, posts: existing.map(postSummary) });
}

socialApi.post('/episodes/:id/posts', async (c) => {
  const db = c.env.DB;
  const episode = await loadEpisode(db, intParam(c.req.param('id')));
  const body = await jsonBody<ComposeBody>(c.req);
  const podcast = await getPodcast(db);
  const tz = podcast.timezone || 'Europe/London';
  const social = await getSocialSettings(db);
  const platforms = enabledPlatforms(social);
  const err = (message: string) => c.json({ success: false, message }, 400);

  if (!platforms.length) return err('No social platforms are enabled. Configure them in Social Media settings first.');
  const wanted = new Map((Array.isArray(body.posts) ? body.posts : []).map((p) => [String(p.platform), p]));
  const selected = platforms.filter((p) => wanted.has(p));
  if (!selected.length) return err('Select at least one platform to post to.');
  const mode = body.mode ?? 'now';
  if (mode !== 'now' && mode !== 'schedule') return err('Unknown publishing mode.');

  let batchId: string | null = null;
  if (mode === 'now') {
    batchId = normaliseBatchId(body.publish_batch_id);
    if (!batchId) return err('This publishing form has expired. Reload the page and try again.');
    const replay = await replayBatch(c, episode.id, batchId, selected);
    if (replay) return replay;
  }
  let scheduledAt: Date | null = null;
  if (mode === 'schedule') {
    scheduledAt = parseScheduleInput(body.scheduled_at ?? '', tz);
    if (!scheduledAt) return err('Please provide a valid schedule date and time.');
  }

  const cp = copyPodcast(podcast);
  const ce = copyEpisode(episode);
  const includeArtwork = !!body.include_artwork;
  const now = nowIso();
  const when = scheduledAt ? toIso(scheduledAt) : now;
  const statements: D1PreparedStatement[] = [
    // The saved drafts have served their purpose once a real post exists for the platform.
    db
      .prepare(`DELETE FROM social_posts WHERE episode_id = ? AND status = 'draft' AND platform IN (${selected.map(() => '?').join(',')})`)
      .bind(episode.id, ...selected),
  ];
  for (const platform of selected) {
    const input = wanted.get(platform)!;
    const text = (input.text ?? '').trim() || fallbackSocialText(ce, cp, platform);
    const comment = platform === 'bluesky' ? (input.comment ?? '').trim() : '';
    const t = postTargetFields(social, platform);
    statements.push(
      db
        .prepare(
          `INSERT INTO social_posts (episode_id, platform, text, comment_text, include_artwork, status, scheduled_at, publish_batch_id,
             publisher, omnipost_account_id, omnipost_account_name, publish_attempt, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          episode.id,
          platform,
          text,
          comment,
          includeArtwork || platform === 'instagram' ? 1 : 0,
          when,
          batchId,
          t.publisher,
          t.omnipost_account_id,
          t.omnipost_account_name,
          t.publish_attempt,
          now,
          now,
        ),
    );
  }
  let results: D1Result[];
  try {
    results = await db.batch(statements);
  } catch (e) {
    // A concurrent identical submit won the unique (batch, platform) index: replay it.
    if (batchId) {
      const replay = await replayBatch(c, episode.id, batchId, selected);
      if (replay) return replay;
    }
    throw e;
  }
  const ids = results.slice(1).map((r) => Number(r.meta.last_row_id));
  const rows = ids.map((id, i) => ({ id, platform: selected[i], status: 'scheduled' as const }));

  if (mode === 'now') {
    const jobId = await startJob(c.env, 'social_publish', { mode: 'publish', post_ids: ids }, {
      episodeId: episode.id,
      userId: c.var.user?.id,
      message: 'Publishing social posts',
    });
    return c.json({ success: true, post_ids: ids, job_id: jobId, posts: rows.map(postSummary) });
  }
  await logEvent(db, 'social', `Scheduled ${selected.map((p) => PLATFORM_NAMES[p]).join(', ')} post(s) for "${episode.title}"`, {
    userId: c.var.user?.id,
    data: { episodeId: episode.id, scheduled_at: when },
  });
  return c.json({ success: true, post_ids: ids, scheduled_at: when, posts: rows.map(postSummary) });
});

/**
 * Replace an episode's unsent posts from the episode editor's social step (Docker PodKit's
 * save_social_posts_from_form). Sent history is never touched.
 */
socialApi.put('/episodes/:id/plan', async (c) => {
  const db = c.env.DB;
  const episode = await loadEpisode(db, intParam(c.req.param('id')));
  const body = await jsonBody<{ enabled?: boolean; include_artwork?: boolean; posts?: { platform: string; text?: string; comment?: string; scheduled_at?: string }[] }>(c.req);
  const podcast = await getPodcast(db);
  const tz = podcast.timezone || 'Europe/London';
  const social = await getSocialSettings(db);
  const statements: D1PreparedStatement[] = [
    db.prepare(`DELETE FROM social_posts WHERE episode_id = ? AND status IN ('draft', 'scheduled')`).bind(episode.id),
  ];
  if (body.enabled) {
    const wanted = new Map((body.posts ?? []).map((p) => [String(p.platform), p]));
    const cp = copyPodcast(podcast);
    const ce = copyEpisode(episode);
    const now = nowIso();
    for (const platform of enabledPlatforms(social)) {
      const input = wanted.get(platform);
      if (!input) continue;
      const text = (input.text ?? '').trim() || fallbackSocialText(ce, cp, platform);
      const comment = platform === 'bluesky' ? (input.comment ?? '').trim() : '';
      let when: string;
      if (input.scheduled_at?.trim()) {
        when = toIso(parseScheduleInput(input.scheduled_at, tz) ?? nextDefaultSlot(social, tz));
      } else {
        // No time given: send as soon as the episode is live.
        when = episode.published_at || now;
      }
      const t = postTargetFields(social, platform);
      statements.push(
        db
          .prepare(
            `INSERT INTO social_posts (episode_id, platform, text, comment_text, include_artwork, status, scheduled_at, publisher,
               omnipost_account_id, omnipost_account_name, publish_attempt, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(episode.id, platform, text, comment, body.include_artwork || platform === 'instagram' ? 1 : 0, when, t.publisher, t.omnipost_account_id, t.omnipost_account_name, t.publish_attempt, now, now),
      );
    }
  }
  await db.batch(statements);
  const posts = await all<SocialPostRow>(db, `SELECT * FROM social_posts WHERE episode_id = ? AND status = 'scheduled' ORDER BY id`, episode.id);
  return c.json({ success: true, posts });
});

socialApi.post('/publish-status', async (c) => {
  const body = await jsonBody<{ post_ids?: unknown[] }>(c.req);
  const raw = body.post_ids;
  if (!Array.isArray(raw) || !raw.length || raw.length > 20) return c.json({ success: false, message: 'post_ids must contain 1 to 20 IDs' }, 400);
  const ids = [...new Set(raw.map((v) => Number(v)))];
  if (ids.some((n) => !Number.isInteger(n))) return c.json({ success: false, message: 'Invalid post ID' }, 400);
  const rows = await all<SocialPostRow>(c.env.DB, `SELECT * FROM social_posts WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  if (byId.size !== ids.length) return c.json({ success: false, message: 'One or more posts were not found' }, 404);
  return c.json({ success: true, ...socialPublishProgress(ids.map((id) => byId.get(id)!)) });
});

// ---------------------------------------------------------------------------
// Post actions
// ---------------------------------------------------------------------------

async function loadPost(db: D1Database, idRaw: string | undefined): Promise<SocialPostRow> {
  const p = await getPost(db, intParam(idRaw));
  if (!p) notFound('Post not found');
  return p;
}

socialApi.post('/posts/:id/cancel', async (c) => {
  const post = await loadPost(c.env.DB, c.req.param('id'));
  const r = await run(c.env.DB, `UPDATE social_posts SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'scheduled'`, nowIso(), post.id);
  if (!r.meta.changes) conflict('Only scheduled posts can be cancelled.');
  return c.json({ success: true, post: await getPost(c.env.DB, post.id) });
});

socialApi.post('/posts/:id/retry', async (c) => {
  const db = c.env.DB;
  const post = await loadPost(db, c.req.param('id'));
  // A confirmed failure gets a new attempt number, and so a new idempotency key.
  const r = await run(
    db,
    `UPDATE social_posts SET status = 'scheduled', error = '', publish_attempt = COALESCE(publish_attempt, 1) + 1,
       scheduled_at = COALESCE(scheduled_at, ?), updated_at = ? WHERE id = ? AND status = 'failed'`,
    nowIso(),
    nowIso(),
    post.id,
  );
  if (!r.meta.changes) conflict('Only failed posts can be retried.');
  const jobId = await startJob(c.env, 'social_publish', { mode: 'publish', post_ids: [post.id] }, {
    episodeId: post.episode_id,
    userId: c.var.user?.id,
    message: 'Retrying social post',
  });
  return c.json({ success: true, job_id: jobId, post_ids: [post.id], post: await getPost(db, post.id) });
});

socialApi.post('/posts/:id/refresh', async (c) => {
  const post = await loadPost(c.env.DB, c.req.param('id'));
  if (!post.omnipost_post_id) badRequest('Omnipost has no record of this post yet.');
  try {
    return c.json({ success: true, post: await refreshPostFromOmnipost(c.env, post) });
  } catch (e) {
    return c.json({ success: false, message: e instanceof Error ? e.message : String(e) }, 502);
  }
});

socialApi.delete('/posts/:id', async (c) => {
  const post = await loadPost(c.env.DB, c.req.param('id'));
  const r = await run(c.env.DB, `DELETE FROM social_posts WHERE id = ? AND status IN ('draft', 'cancelled', 'failed')`, post.id);
  if (!r.meta.changes) conflict('Only draft, cancelled or failed posts can be removed.');
  return c.json({ success: true });
});
