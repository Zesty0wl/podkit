/**
 * /api/episodes: list, create, edit, publish/schedule, delete, artwork, transcript file and
 * "download audio from a URL". Audio uploads from the browser go through /api/uploads.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../lib/auth';
import { all, first, type SqlValue } from '../lib/db';
import { logEvent } from '../lib/events';
import { badRequest, jsonBody, notFound } from '../lib/http';
import { getEpisode, getPodcast, LIVE_EPISODES_WHERE, mapEpisode, thumbKey, type Episode } from '../lib/podcast';
import { nowIso } from '../lib/time';
import {
  adminEpisode,
  audioJobPending,
  correctDescriptionMeta,
  deleteUnusedMedia,
  EpisodeInputError,
  freshKey,
  insertEpisode,
  resolveSchedule,
  startFetchAudio,
  uniqueSlug,
  validateEpisodeFields,
  writeEpisode,
} from './core/episodes';
import { ArtworkError, storeArtwork } from './core/images';
import { readUploadedFile } from './core/request';
import { storeTranscript, toVtt, TranscriptError } from './core/transcripts';
import { markIfExplicit } from '../lib/explicit';
import { cleanLine } from './core/text';
import { mediaSuffix } from '../lib/media-keys';

type Row = Record<string, unknown>;

/** Run validation code, turning input errors into 400 responses. */
async function guard<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof EpisodeInputError || e instanceof ArtworkError || e instanceof TranscriptError) badRequest(e.message);
    throw e;
  }
}

async function load(db: D1Database, idParam: string): Promise<Episode> {
  const id = Number(idParam);
  const ep = Number.isInteger(id) ? await getEpisode(db, id) : null;
  if (!ep) notFound('Episode not found');
  return ep!;
}

async function tz(db: D1Database): Promise<string> {
  const r = await first<{ timezone: string }>(db, 'SELECT timezone FROM podcast WHERE id = 1');
  return r?.timezone || 'Europe/London';
}

/** Soft warnings shown after saving (duplicate numbers or titles). */
async function warningsFor(db: D1Database, ep: Episode): Promise<string[]> {
  const out: string[] = [];
  if (ep.episode_number !== null) {
    const dup = await first<{ title: string }>(
      db,
      `SELECT title FROM episodes WHERE id != ? AND episode_number = ? AND COALESCE(season_number, -1) = COALESCE(?, -1) AND episode_type = 'full' AND status != 'archived' LIMIT 1`,
      ep.id,
      ep.episode_number,
      ep.season_number,
    );
    if (dup && ep.episode_type === 'full') {
      out.push(`Episode number ${ep.episode_number}${ep.season_number !== null ? ` (season ${ep.season_number})` : ''} is also used by “${dup.title}”.`);
    }
  }
  const sameTitle = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM episodes WHERE id != ? AND title = ? COLLATE NOCASE', ep.id, ep.title);
  if (sameTitle?.n) out.push('Another episode has the same title.');
  return out;
}

async function respond(db: D1Database, ep: Episode, extra: Record<string, unknown> = {}) {
  const zone = await tz(db);
  const [warnings, pending] = await Promise.all([warningsFor(db, ep), pendingAudioJob(db, ep.id)]);
  return { episode: adminEpisode(ep, zone), warnings, audio_job: pending, ...extra };
}

async function pendingAudioJob(db: D1Database, id: number) {
  return first<{ id: string; status: string; progress: number; message: string }>(
    db,
    `SELECT id, status, progress, message FROM jobs WHERE type = 'fetch_audio' AND episode_id = ? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1`,
    id,
  );
}

/** Apply a validated update (fields + status) to an episode. Shared by PATCH and create. */
async function applyUpdate(env: Env, ep: Episode, body: Record<string, unknown>, userId: number): Promise<{ ep: Episode; deferred: boolean }> {
  const db = env.DB;
  const zone = await tz(db);
  const fields = await guard(() => validateEpisodeFields(body, ep));
  const cols: Record<string, unknown> = { ...fields };

  // Slug: follows the title until the episode is live, then stays put unless set explicitly.
  if (fields.slug && fields.slug !== ep.slug) {
    cols.slug = await uniqueSlug(db, fields.slug, ep.id);
  } else if (fields.title && fields.title !== ep.title && !ep.published_at && ep.status === 'draft') {
    cols.slug = await uniqueSlug(db, fields.title, ep.id);
  } else {
    delete cols.slug;
  }

  if (fields.artwork_key) {
    if (!(await env.MEDIA.head(fields.artwork_key))) badRequest('That artwork file does not exist');
  }

  let deferred = false;
  if ('status' in body || 'published_at' in body || 'published_at_local' in body) {
    const pending = await audioJobPending(db, ep.id);
    const r = await guard(() =>
      resolveSchedule(ep, { status: body.status, published_at: body.published_at, published_at_local: body.published_at_local }, zone, {
        audioPending: pending,
      }),
    );
    cols.status = r.status;
    cols.published_at = r.published_at;
    const meta = { ...((cols.meta as Record<string, unknown>) ?? ep.meta) };
    if (r.deferred) {
      meta.publish_after_audio = r.deferred;
      deferred = true;
    } else {
      delete meta.publish_after_audio;
    }
    cols.meta = meta;
  }

  const merged = { ...ep, ...cols } as Episode;
  const desc = correctDescriptionMeta(merged.description, merged, zone);
  if (desc !== ep.description) cols.description = desc;

  const oldArtwork = ep.artwork_key;
  if ('artwork_key' in cols && cols.artwork_key !== oldArtwork) {
    // Feed artwork URLs carry ?v=<artwork_version> so podcast apps re-fetch replaced art.
    cols.meta = { ...((cols.meta as Record<string, unknown>) ?? ep.meta), artwork_version: Math.floor(Date.now() / 1000) };
  }
  await writeEpisode(db, ep.id, cols);
  if ('artwork_key' in cols && oldArtwork && oldArtwork !== cols.artwork_key) {
    await deleteUnusedMedia(env, [oldArtwork, thumbKey(oldArtwork)], ep.id);
  }
  const statusChanged = cols.status !== undefined && cols.status !== ep.status;
  await logEvent(db, 'episodes', `${statusChanged ? `${cols.status === 'published' ? 'Published' : cols.status === 'scheduled' ? 'Scheduled' : `Set to ${cols.status}:`}` : 'Updated'} “${merged.title}”`, {
    userId,
    data: { episodeId: ep.id, fields: Object.keys(cols) },
  });
  return { ep: (await getEpisode(db, ep.id))!, deferred };
}

const SORTS: Record<string, string> = {
  newest: `COALESCE(published_at, created_at) DESC, id DESC`,
  oldest: `COALESCE(published_at, created_at) ASC, id ASC`,
  number: `season_number DESC, episode_number DESC, id DESC`,
  title: `title COLLATE NOCASE ASC`,
  updated: `updated_at DESC`,
};

export const episodesApi = new Hono<AppEnv>()
  .get('/', requireRole('report'), async (c) => {
    const db = c.env.DB;
    const q = (c.req.query('q') ?? '').trim();
    const status = c.req.query('status') ?? '';
    const season = c.req.query('season');
    const type = c.req.query('type');
    const sort = SORTS[c.req.query('sort') ?? 'newest'] ?? SORTS.newest;
    const perPage = Math.min(100, Math.max(1, Number(c.req.query('per_page') ?? 25) || 25));
    const page = Math.max(1, Number(c.req.query('page') ?? 1) || 1);
    const now = nowIso();

    const where: string[] = [];
    const params: SqlValue[] = [];
    if (q) {
      where.push(`(title LIKE ? OR slug LIKE ? OR CAST(episode_number AS TEXT) = ?)`);
      params.push(`%${q}%`, `%${q}%`, q.replace(/^#/, ''));
    }
    if (status === 'live') {
      where.push(LIVE_EPISODES_WHERE);
      params.push(now);
    } else if (status === 'scheduled') {
      where.push(`status = 'scheduled' AND published_at > ?`);
      params.push(now);
    } else if (status === 'published') {
      where.push(LIVE_EPISODES_WHERE);
      params.push(now);
    } else if (status === 'draft' || status === 'archived') {
      where.push('status = ?');
      params.push(status);
    }
    if (season) {
      where.push('season_number = ?');
      params.push(Number(season));
    }
    if (type && ['full', 'trailer', 'bonus'].includes(type)) {
      where.push('episode_type = ?');
      params.push(type);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [rows, total, counts, seasons, zone] = await Promise.all([
      all<Row>(
        db,
        `SELECT id, title, slug, guid, status, published_at, episode_number, season_number, episode_type, explicit,
                duration_seconds, audio_key, audio_size, artwork_key, transcript_key, created_at, updated_at,
                substr(description, 1, 3000) AS description_head
           FROM episodes ${whereSql} ORDER BY ${sort} LIMIT ? OFFSET ?`,
        ...params,
        perPage,
        (page - 1) * perPage,
      ),
      first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM episodes ${whereSql}`, ...params),
      first<Record<string, number>>(
        db,
        `SELECT COUNT(*) AS all_count,
                SUM(status = 'draft') AS draft,
                SUM(status = 'scheduled' AND published_at > ?1) AS scheduled,
                SUM(status = 'published' OR (status = 'scheduled' AND published_at <= ?1)) AS published,
                SUM(status = 'archived') AS archived
           FROM episodes`,
        now,
      ),
      all<{ season_number: number }>(db, 'SELECT DISTINCT season_number FROM episodes WHERE season_number IS NOT NULL ORDER BY season_number DESC'),
      tz(db),
    ]);

    // Download totals for this page (counted downloads from media requests).
    const ids = rows.map((r) => r.id as number);
    const dl = new Map<number, number>();
    if (ids.length) {
      const d = await all<{ episode_id: number; n: number }>(
        db,
        `SELECT episode_id, SUM(views) AS n FROM downloads
          WHERE episode_id IN (${ids.map(() => '?').join(',')}) AND is_unique = 1 AND is_bot = 0
          GROUP BY episode_id`,
        ...ids,
      );
      for (const r of d) dl.set(r.episode_id, r.n);
    }

    const episodes = rows.map((r) => {
      const ep = adminEpisode(mapEpisode({ description: '', soundbites: '[]', persons: '[]', meta: '{}', transcript_speakers: '{}', ...r }), zone);
      return {
        id: ep.id,
        title: ep.title,
        slug: ep.slug,
        status: ep.status,
        is_live: ep.is_live,
        published_at: ep.published_at,
        episode_number: ep.episode_number,
        season_number: ep.season_number,
        episode_type: ep.episode_type,
        explicit: ep.explicit,
        duration_seconds: ep.duration_seconds,
        has_audio: !!ep.audio_key,
        has_transcript: !!ep.transcript_key,
        artwork_url: ep.artwork_url,
        artwork_thumb_url: ep.artwork_thumb_url,
        public_url: ep.public_url,
        downloads: dl.get(ep.id) ?? 0,
        updated_at: ep.updated_at,
        excerpt: notesExcerpt(String(r.description_head ?? '')),
      };
    });
    return c.json({
      episodes,
      total: total?.n ?? 0,
      page,
      per_page: perPage,
      counts: {
        all: counts?.all_count ?? 0,
        draft: counts?.draft ?? 0,
        scheduled: counts?.scheduled ?? 0,
        published: counts?.published ?? 0,
        archived: counts?.archived ?? 0,
      },
      seasons: seasons.map((s) => s.season_number),
      timezone: zone,
    });
  })

  // Suggested numbers for a new episode and recent titles for formatting reference.
  .get('/next-numbers', requireRole('editor'), async (c) => {
    const db = c.env.DB;
    const recent = await all<{ title: string; season_number: number | null; episode_number: number | null }>(
      db,
      `SELECT title, season_number, episode_number FROM episodes
        ORDER BY published_at IS NULL, published_at DESC, created_at DESC LIMIT 5`,
    );
    const last = await first<{ season_number: number | null; max_ep: number | null }>(
      db,
      `SELECT season_number, (SELECT MAX(episode_number) FROM episodes e2
                               WHERE COALESCE(e2.season_number, -1) = COALESCE(e.season_number, -1)) AS max_ep
         FROM episodes e WHERE episode_type = 'full'
        ORDER BY published_at IS NULL, published_at DESC, created_at DESC LIMIT 1`,
    );
    return c.json({
      season_number: last ? (last.season_number ?? null) : 1,
      episode_number: last ? (last.max_ep ?? 0) + 1 : 1,
      recent_titles: recent.map((r) => ({ title: r.title, season: r.season_number, episode: r.episode_number })),
    });
  })

  .get('/:id', requireRole('report'), async (c) => {
    const ep = await load(c.env.DB, c.req.param('id'));
    return c.json(await respond(c.env.DB, ep));
  })

  // Create a draft (the editor's first step), optionally with more fields.
  .post('/', requireRole('editor'), async (c) => {
    const body = await jsonBody<Record<string, unknown>>(c.req);
    const title = cleanLine(body.title, 500);
    if (!title) badRequest('Title is required');
    const db = c.env.DB;
    const id = await insertEpisode(db, { title, status: 'draft' });
    let ep = (await getEpisode(db, id))!;
    const rest = { ...body };
    delete rest.title;
    if (Object.keys(rest).length) ep = (await applyUpdate(c.env, ep, rest, c.var.user!.id)).ep;
    else await logEvent(db, 'episodes', `Created draft “${title}”`, { userId: c.var.user!.id, data: { episodeId: id } });
    return c.json(await respond(db, ep), 201);
  })

  .patch('/:id', requireRole('editor'), async (c) => {
    const ep = await load(c.env.DB, c.req.param('id'));
    const body = await jsonBody<Record<string, unknown>>(c.req);
    const r = await applyUpdate(c.env, ep, body, c.var.user!.id);
    return c.json(await respond(c.env.DB, r.ep, { publish_deferred: r.deferred }));
  })

  .delete('/:id', requireRole('editor'), async (c) => {
    const db = c.env.DB;
    const ep = await load(db, c.req.param('id'));
    await db.batch([
      db.prepare('DELETE FROM social_posts WHERE episode_id = ?').bind(ep.id),
      db.prepare(`UPDATE jobs SET status = 'cancelled' WHERE episode_id = ? AND status IN ('queued','running')`).bind(ep.id),
      db.prepare('DELETE FROM episodes WHERE id = ?').bind(ep.id),
      // The feed's Last-Modified derives from updated_at; a removal must change it too.
      db.prepare('UPDATE podcast SET updated_at = ? WHERE id = 1').bind(nowIso()),
    ]);
    await deleteUnusedMedia(
      c.env,
      [ep.audio_key, ep.artwork_key, ep.artwork_key ? thumbKey(ep.artwork_key) : null, ep.transcript_key],
      ep.id,
    );
    await logEvent(db, 'episodes', `Deleted “${ep.title}”`, { level: 'warn', userId: c.var.user!.id, data: { episodeId: ep.id, guid: ep.guid } });
    return c.json({ ok: true });
  })

  .post('/:id/artwork', requireRole('editor'), async (c) => {
    const ep = await load(c.env.DB, c.req.param('id'));
    const file = await readUploadedFile(c, 20 * 1024 * 1024);
    const stored = await guard(() => storeArtwork(c.env, file.bytes, `artwork/${ep.slug}-${mediaSuffix()}`, { strict: true }));
    await writeEpisode(c.env.DB, ep.id, { artwork_key: stored.key, meta: { ...ep.meta, artwork_version: Math.floor(Date.now() / 1000) } });
    if (ep.artwork_key) await deleteUnusedMedia(c.env, [ep.artwork_key, thumbKey(ep.artwork_key)], ep.id);
    await logEvent(c.env.DB, 'episodes', `New artwork for “${ep.title}”`, { userId: c.var.user!.id, data: { episodeId: ep.id } });
    return c.json(await respond(c.env.DB, (await getEpisode(c.env.DB, ep.id))!, { artwork: stored }));
  })

  .delete('/:id/artwork', requireRole('editor'), async (c) => {
    const ep = await load(c.env.DB, c.req.param('id'));
    await writeEpisode(c.env.DB, ep.id, { artwork_key: null, meta: { ...ep.meta, artwork_version: Math.floor(Date.now() / 1000) } });
    if (ep.artwork_key) await deleteUnusedMedia(c.env, [ep.artwork_key, thumbKey(ep.artwork_key)], ep.id);
    return c.json(await respond(c.env.DB, (await getEpisode(c.env.DB, ep.id))!));
  })

  // Transcript file (WebVTT; SRT is converted). The raw file is public at /media/<key>.
  .get('/:id/transcript', requireRole('report'), async (c) => {
    const ep = await load(c.env.DB, c.req.param('id'));
    if (!ep.transcript_key) notFound('This episode has no transcript');
    const obj = await c.env.MEDIA.get(ep.transcript_key!);
    if (!obj) notFound('Transcript file is missing');
    return new Response(obj!.body, {
      headers: {
        'Content-Type': 'text/vtt; charset=utf-8',
        'Content-Disposition': `${c.req.query('download') ? 'attachment' : 'inline'}; filename="${ep.slug}.vtt"`,
        'Cache-Control': 'no-store',
      },
    });
  })

  .put('/:id/transcript', requireRole('editor'), async (c) => {
    const ep = await load(c.env.DB, c.req.param('id'));
    const file = await readUploadedFile(c, 10 * 1024 * 1024);
    const vtt = await guard(() => toVtt(new TextDecoder().decode(file.bytes), file.name));
    const key = freshKey('transcripts/', ep.slug, 'vtt');
    await storeTranscript(c.env.MEDIA, key, vtt);
    await writeEpisode(c.env.DB, ep.id, { transcript_key: key });
    await markIfExplicit(c.env, ep, vtt);
    if (ep.transcript_key && ep.transcript_key !== key) await deleteUnusedMedia(c.env, [ep.transcript_key], ep.id);
    await logEvent(c.env.DB, 'episodes', `Transcript uploaded for “${ep.title}”`, { userId: c.var.user!.id, data: { episodeId: ep.id } });
    return c.json(await respond(c.env.DB, (await getEpisode(c.env.DB, ep.id))!));
  })

  .delete('/:id/transcript', requireRole('editor'), async (c) => {
    const ep = await load(c.env.DB, c.req.param('id'));
    await writeEpisode(c.env.DB, ep.id, { transcript_key: null });
    if (ep.transcript_key) await deleteUnusedMedia(c.env, [ep.transcript_key], ep.id);
    return c.json(await respond(c.env.DB, (await getEpisode(c.env.DB, ep.id))!));
  })

  // Download the audio from a URL in the background (job type fetch_audio).
  .post('/:id/fetch-audio', requireRole('editor'), async (c) => {
    const ep = await load(c.env.DB, c.req.param('id'));
    const body = await jsonBody<{ url?: string }>(c.req);
    const jobId = await guard(() => startFetchAudio(c.env, { episode_id: ep.id, url: String(body.url ?? '').trim() }, c.var.user!.id));
    await logEvent(c.env.DB, 'episodes', `Downloading audio for “${ep.title}”`, { userId: c.var.user!.id, data: { episodeId: ep.id, jobId } });
    return c.json({ job_id: jobId }, 202);
  })

  // Remove the audio from a draft (live episodes must keep their enclosure).
  .delete('/:id/audio', requireRole('editor'), async (c) => {
    const ep = await load(c.env.DB, c.req.param('id'));
    if (ep.status === 'published' || ep.status === 'scheduled') badRequest('Unpublish the episode before removing its audio');
    await writeEpisode(c.env.DB, ep.id, { audio_key: null, audio_size: 0, duration_seconds: 0 });
    if (ep.audio_key) await deleteUnusedMedia(c.env, [ep.audio_key], ep.id);
    return c.json(await respond(c.env.DB, (await getEpisode(c.env.DB, ep.id))!));
  });

/** Exported for the upload completion handler. */
export { respond as episodeResponse };

/** Used by uploads/jobs: set new audio on an episode and apply any deferred publish. */
export async function attachAudio(
  env: Env,
  episodeId: number,
  audio: { key: string; size: number; mime: string; duration: number | null },
  userId: number | null,
): Promise<Episode> {
  const db = env.DB;
  const ep = await getEpisode(db, episodeId);
  if (!ep) throw new Error('Episode was deleted while its audio was uploading');
  const p = await getPodcast(db);
  const zone = p.timezone || 'Europe/London';
  const cols: Record<string, unknown> = {
    audio_key: audio.key,
    audio_size: audio.size,
    audio_mime_type: audio.mime,
  };
  if (audio.duration && audio.duration > 0) cols.duration_seconds = Math.round(audio.duration);
  const deferred = ep.meta.publish_after_audio as { status: 'published' | 'scheduled'; published_at: string } | undefined;
  if (deferred) {
    const now = nowIso();
    cols.status = deferred.status === 'scheduled' && deferred.published_at > now ? 'scheduled' : 'published';
    cols.published_at = cols.status === 'published' && (!deferred.published_at || deferred.published_at > now) ? now : deferred.published_at;
    const meta = { ...ep.meta };
    delete meta.publish_after_audio;
    cols.meta = meta;
  }
  const merged = { ...ep, ...cols } as Episode;
  const desc = correctDescriptionMeta(merged.description, merged, zone);
  if (desc !== ep.description) cols.description = desc;
  await writeEpisode(db, ep.id, cols);
  if (ep.audio_key && ep.audio_key !== audio.key) await deleteUnusedMedia(env, [ep.audio_key], ep.id);
  await logEvent(db, 'episodes', `New audio for “${ep.title}”${deferred ? ` (${cols.status})` : ''}`, {
    userId,
    data: { episodeId: ep.id, key: audio.key, size: audio.size, duration: cols.duration_seconds ?? null },
  });
  return (await getEpisode(db, ep.id))!;
}

/**
 * A plain-text summary of the show notes for lists: the first paragraph that isn't a
 * "Label: value" metadata block (Hosts / Duration / Release), at most ~200 characters.
 */
export function notesExcerpt(html: string, max = 200): string {
  const decode = (t: string) =>
    t
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;|&apos;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
  const paras = html.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) ?? [html];
  let text = '';
  for (const p of paras) {
    if ((p.match(/<(strong|b)>[^<]{1,40}:\s*<\/(strong|b)>/gi) ?? []).length >= 2) continue; // metadata block
    text = decode(p);
    if (text.length > 40) break;
  }
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), max * 0.6)).replace(/[\s,;:–-]+$/, '') + '…';
}
