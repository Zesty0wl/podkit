/**
 * Episode tools: list/get (read), create/update/set status/delete/transcribe (edit).
 *
 * Writes go through the episodes core module (api/core/episodes.ts) so MCP edits behave like the
 * admin console: same validation and sanitising, same slug rule (a title change moves the slug
 * only while the episode is an unpublished draft), same artwork pipeline and show-notes metadata.
 *
 * Episodes created over MCP start as drafts. Audio is downloaded from `audio_url` by a fetch_audio
 * job; an episode created with a published/scheduled status only goes live once that job has
 * stored its audio (the request waits in meta.publish_after_audio), so the feed never lists an
 * episode without audio.
 */
import { all, first, type SqlValue } from '../../lib/db';
import { mapEpisode, thumbKey, type Episode } from '../../lib/podcast';
import { nowIso, toIso } from '../../lib/time';
import { logEvent } from '../../lib/events';
import { markIfExplicit } from '../../lib/explicit';
import { cancelJob } from '../../jobs/queue';
import { cleanNames, PROVIDER_LABEL, startTranscription, TranscriptionError, type Provider } from '../../integrations/assemblyai/local';
import { speakerInfoFromVtt, UPLOAD_LINK_SECONDS, uploadUrl } from '../../integrations/assemblyai/service';
import {
  correctDescriptionMeta,
  deleteUnusedMedia,
  EpisodeInputError,
  freshKey,
  insertEpisode,
  startFetchAudio,
  uniqueSlug,
  validateEpisodeFields,
  writeEpisode,
} from '../../api/core/episodes';
import { ArtworkError, storeArtwork } from '../../api/core/images';
import { storeTranscript, toVtt, TranscriptError } from '../../api/core/transcripts';
import { mediaSuffix } from '../../lib/media-keys';
import {
  audioImportStatus,
  downloadsByEpisode,
  episodeSummary,
  limitArg,
  parseDateTime,
  resolveEpisode,
  type ToolContext,
} from '../context';
import { ToolError, type JsonSchema, type ToolDef } from '../registry';
import { PERSON_ITEM } from './podcast';

export const EPISODE_STATUSES = ['draft', 'scheduled', 'published', 'archived'] as const;
export const EPISODE_TYPES = ['full', 'trailer', 'bonus'] as const;
type Status = (typeof EPISODE_STATUSES)[number];

const MAX_ARTWORK_BYTES = 20 * 1024 * 1024;
const MAX_TRANSCRIPT_CHARS = 200_000;

export const EPISODE_REF: JsonSchema = { type: ['integer', 'string'], description: 'Episode id, slug or GUID' };

const EPISODE_FIELDS: Record<string, JsonSchema> = {
  title: { type: 'string' },
  description: { type: 'string', description: 'Show notes, HTML allowed (<p>, <a>, <strong>, <br> …)' },
  episode_number: { type: ['integer', 'null'] },
  season_number: { type: ['integer', 'null'] },
  episode_type: { type: 'string', enum: [...EPISODE_TYPES] },
  explicit: { type: 'boolean', description: 'A new transcript with strong language in it turns this on by itself, unless you pass a value' },
  persons: { type: 'array', description: 'Episode guests/crew (Podcasting 2.0). Replaces the existing list.', items: PERSON_ITEM },
  location_name: { type: 'string' },
  soundbites: {
    type: 'array',
    description: 'Preview clips (Podcasting 2.0). Replaces the existing list.',
    items: {
      type: 'object',
      properties: { startTime: { type: 'number' }, duration: { type: 'number' }, title: { type: 'string' } },
      required: ['startTime', 'duration'],
    },
  },
  audio_url: {
    type: 'string',
    description:
      'http(s) URL of an MP3 or M4A to download as the episode audio. Downloads in the background; ' +
      'check get_episode for audio_import.',
  },
  artwork_url: { type: 'string', description: 'http(s) URL of square JPEG/PNG artwork, at least 1400x1400px' },
  transcript_vtt: { type: 'string', description: 'Full WebVTT transcript text (must start with WEBVTT). For a file, or anything longer than a few minutes, use create_transcript_upload instead' },
};

const PUBLISH_PROPS: Record<string, JsonSchema> = {
  status: {
    type: 'string',
    enum: [...EPISODE_STATUSES],
    description: 'draft, scheduled (needs published_at), published (live now) or archived',
  },
  published_at: {
    type: 'string',
    description:
      "ISO 8601 release date-time. Without a timezone offset it is read as the show's local time " +
      '(the timezone in get_podcast); with Z or an offset it is taken as given.',
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Run core-module code, turning its user-facing errors into tool errors. */
async function guard<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof EpisodeInputError || e instanceof ArtworkError || e instanceof TranscriptError) throw new ToolError(e.message);
    throw e;
  }
}

function checkUrl(url: unknown, name: string): string {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) throw new ToolError(`${name} must be an http(s) URL`);
  try {
    return new URL(url.trim()).toString();
  } catch {
    throw new ToolError(`${name} must be an http(s) URL`);
  }
}

interface Target {
  status: Status;
  published_at: string | null;
}

/**
 * Validate status/published_at (Docker PodKit's MCP rules: scheduling needs a future time, and
 * "published" keeps an existing date or uses now). Returns null when neither was passed.
 */
export function targetStatus(args: Record<string, unknown>, currentPublishedAt: string | null, tz: string, now = new Date()): Target | null {
  const hasWhen = args.published_at !== undefined && args.published_at !== null && args.published_at !== '';
  if (args.status === undefined && !hasWhen) return null;
  const status = (args.status ?? 'scheduled') as Status;
  if (!EPISODE_STATUSES.includes(status)) throw new ToolError(`status must be one of ${EPISODE_STATUSES.join(', ')}`);
  const when = hasWhen ? parseDateTime(args.published_at, 'published_at', tz) : null;
  if (status === 'scheduled') {
    if (!when) throw new ToolError('published_at is required to schedule an episode');
    if (Date.parse(when) <= now.getTime()) {
      throw new ToolError('published_at must be in the future to schedule; use status "published" instead');
    }
    return { status, published_at: when };
  }
  if (status === 'published') return { status, published_at: when ?? currentPublishedAt ?? nowIso() };
  return { status, published_at: when ?? currentPublishedAt };
}

async function readLimited(res: Response, max: number, what: string): Promise<Uint8Array> {
  const tooBig = () => new ToolError(`${what} is larger than ${Math.round(max / 1024 / 1024)}MB`);
  if (Number(res.headers.get('Content-Length') || 0) > max) throw tooBig();
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

/** Download artwork and store it with the admin console's pipeline (Apple rules, optimised, thumbnail). */
async function importArtwork(ctx: ToolContext, url: string, slug: string): Promise<{ key: string; warnings: string[] }> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { 'User-Agent': 'PodKit/1.0 (+artwork import)' } });
  } catch (e) {
    throw new ToolError(`Could not download artwork: ${(e as Error).message}`);
  }
  if (!res.ok) throw new ToolError(`Could not download artwork: HTTP ${res.status}`);
  const bytes = await readLimited(res, MAX_ARTWORK_BYTES, 'Artwork');
  const stored = await guard(() => storeArtwork(ctx.env, bytes, `artwork/${slug}-${mediaSuffix()}`, { strict: true }));
  return { key: stored.key, warnings: stored.warnings };
}

/** Stores a transcript and returns its columns: the new file, and the speaker names in it (not the last transcript's). */
async function importTranscript(ctx: ToolContext, text: unknown, slug: string): Promise<{ transcript_key: string; transcript_speakers: Record<string, unknown> }> {
  const raw = String(text ?? '').replace(/^﻿/, '');
  if (!raw.trimStart().startsWith('WEBVTT')) throw new ToolError('transcript_vtt must be WebVTT text starting with "WEBVTT"');
  const vtt = await guard(() => toVtt(raw));
  const key = freshKey('transcripts/', slug, 'vtt');
  await storeTranscript(ctx.env.MEDIA, key, vtt);
  return { transcript_key: key, transcript_speakers: { ...speakerInfoFromVtt(vtt, {}) } };
}

/**
 * Validated column patch for editable fields (no media, no status). A title change moves the slug
 * only while the episode is an unpublished draft, like the admin console.
 */
async function fieldColumns(ctx: ToolContext, args: Record<string, unknown>, ep: Episode | null): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  for (const k of ['title', 'description', 'episode_number', 'season_number', 'episode_type', 'explicit', 'persons', 'location_name', 'soundbites']) {
    if (k in args) body[k] = args[k];
  }
  const cols: Record<string, unknown> = { ...(await guard(() => validateEpisodeFields(body, ep))) };
  delete cols.slug;
  if (ep && typeof cols.title === 'string' && cols.title !== ep.title && !ep.published_at && ep.status === 'draft') {
    cols.slug = await uniqueSlug(ctx.db, cols.title, ep.id);
  }
  return cols;
}

/** Save columns the way the admin console does: show-notes metadata, artwork version, old media cleanup. */
async function saveEpisode(ctx: ToolContext, ep: Episode, cols: Record<string, unknown>): Promise<void> {
  const merged = { ...ep, ...cols } as Episode;
  const desc = correctDescriptionMeta(merged.description, merged, await ctx.tz());
  if (desc !== ep.description) cols.description = desc;
  const replaced: string[] = [];
  if ('artwork_key' in cols && cols.artwork_key !== ep.artwork_key) {
    // Feed artwork URLs carry ?v=<artwork_version> so podcast apps re-fetch replaced art.
    cols.meta = { ...((cols.meta as Record<string, unknown>) ?? ep.meta), artwork_version: Math.floor(Date.now() / 1000) };
    if (ep.artwork_key) replaced.push(ep.artwork_key, thumbKey(ep.artwork_key));
  }
  if ('transcript_key' in cols && ep.transcript_key && cols.transcript_key !== ep.transcript_key) replaced.push(ep.transcript_key);
  await writeEpisode(ctx.db, ep.id, cols);
  if (replaced.length) await deleteUnusedMedia(ctx.env, replaced, ep.id);
}

/** Plain-text transcript ("[00:01:02] Speaker: text" per cue) from WebVTT. */
function vttToText(vtt: string): string {
  const lines: string[] = [];
  for (const block of vtt.replace(/\r/g, '').split(/\n\n+/)) {
    const rows = block.split('\n');
    const timeIdx = rows.findIndex((r) => r.includes('-->'));
    if (timeIdx < 0) continue;
    const start = rows[timeIdx].split('-->')[0].trim().replace(/\.\d+$/, '');
    const label = start.length === 5 ? `00:${start}` : start;
    let body = rows.slice(timeIdx + 1).join(' ').trim();
    const v = /^<v(?:\.[^ >]*)?\s+([^>]+)>/.exec(body);
    const speaker = v ? v[1].trim() : '';
    body = body.replace(/<[^>]+>/g, '').trim();
    if (body) lines.push(`[${label}] ${speaker ? speaker + ': ' : ''}${body}`);
  }
  return lines.join('\n');
}

async function transcriptText(ctx: ToolContext, key: string): Promise<string | null> {
  const obj = await ctx.env.MEDIA.get(key);
  if (!obj) return null;
  const raw = await obj.text();
  return raw.trimStart().startsWith('WEBVTT') ? vttToText(raw) : raw;
}

async function loadEpisode(ctx: ToolContext, id: number): Promise<Episode> {
  const row = await first<Record<string, unknown>>(ctx.db, 'SELECT * FROM episodes WHERE id = ?', id);
  if (!row) throw new ToolError(`Episode not found: ${id}`);
  return mapEpisode(row);
}

async function episodeDetail(ctx: ToolContext, ep: Episode, includeTranscript = false): Promise<Record<string, unknown>> {
  const downloads = (await downloadsByEpisode(ctx.db, [ep.id])).get(ep.id) ?? 0;
  const out = await episodeSummary(ctx, ep, downloads);
  Object.assign(out, {
    description: ep.description,
    explicit: ep.explicit,
    persons: ep.persons,
    soundbites: ep.soundbites,
    location_name: ep.location_name,
    audio_file: ep.audio_key,
    audio_file_size: ep.audio_size,
    audio_mime_type: ep.audio_mime_type,
    artwork_file: ep.artwork_key,
    transcript_file: ep.transcript_key,
    transcript_job_status: ep.transcript_job_status || null,
    created_at: ep.created_at,
    updated_at: ep.updated_at,
  });
  const audio = await audioImportStatus(ctx.db, ep);
  if (audio) out.audio_import = audio;
  if (includeTranscript && ep.transcript_key) {
    const text = await transcriptText(ctx, ep.transcript_key);
    if (text) {
      out.transcript = text.slice(0, MAX_TRANSCRIPT_CHARS);
      out.transcript_truncated = text.length > MAX_TRANSCRIPT_CHARS;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export const episodeReadTools: ToolDef[] = [
  {
    name: 'list_episodes',
    description:
      'List episodes, newest first (unscheduled drafts at the top), with status, publish date and all-time download ' +
      'totals (YouTube views included). Status is what listeners see: a scheduled episode whose publish time has ' +
      'passed is reported (and filtered) as published, and is_live is true.',
    properties: {
      status: { type: 'string', enum: [...EPISODE_STATUSES], description: 'published includes scheduled episodes that are now due' },
      search: { type: 'string', description: 'Case-insensitive match on title' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50' },
      offset: { type: 'integer', minimum: 0 },
    },
    handler: async (args, ctx) => {
      const where: string[] = [];
      const params: SqlValue[] = [];
      if (args.status === 'published') {
        where.push(`(status = 'published' OR (status = 'scheduled' AND published_at <= ?))`);
        params.push(nowIso());
      } else if (args.status === 'scheduled') {
        where.push(`(status = 'scheduled' AND (published_at IS NULL OR published_at > ?))`);
        params.push(nowIso());
      } else if (args.status) {
        where.push('status = ?');
        params.push(String(args.status));
      }
      if (args.search) {
        where.push(`title LIKE ? ESCAPE '\\'`);
        params.push(`%${String(args.search).replace(/[\\%_]/g, (m) => '\\' + m)}%`);
      }
      const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const total = (await first<{ n: number }>(ctx.db, `SELECT COUNT(*) AS n FROM episodes ${w}`, ...params))?.n ?? 0;
      const limit = limitArg(args, 50);
      const offset = Math.max(0, Math.trunc(Number(args.offset) || 0));
      const rows = await all<Record<string, unknown>>(
        ctx.db,
        `SELECT * FROM episodes ${w} ORDER BY published_at IS NOT NULL, published_at DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
        ...params,
        limit,
        offset,
      );
      const eps = rows.map(mapEpisode);
      const downloads = await downloadsByEpisode(ctx.db, eps.map((e) => e.id));
      return {
        total,
        offset,
        episodes: await Promise.all(eps.map((e) => episodeSummary(ctx, e, downloads.get(e.id) ?? 0))),
      };
    },
  },
  {
    name: 'get_episode',
    description:
      'Full details of one episode: metadata, show notes, guests, media files, audio download progress (audio_import) ' +
      'and optionally the transcript text. A scheduled episode whose publish time has passed has status published.',
    properties: {
      episode: EPISODE_REF,
      include_transcript: { type: 'boolean', description: 'Include transcript text (can be long)' },
    },
    required: ['episode'],
    handler: async (args, ctx) => episodeDetail(ctx, await resolveEpisode(ctx, args.episode), !!args.include_transcript),
  },
  {
    name: 'suggest_next_episode_numbers',
    description: 'Suggested season and episode number for the next episode, plus the five most recent titles to copy their naming format.',
    handler: async (_args, ctx) => {
      const recent = await all<{ title: string; season_number: number | null; episode_number: number | null }>(
        ctx.db,
        'SELECT title, season_number, episode_number FROM episodes ORDER BY published_at IS NULL, published_at DESC, created_at DESC, id DESC LIMIT 5',
      );
      if (!recent.length) return { season_number: 1, episode_number: 1, recent_titles: [] };
      const last = recent[0];
      return {
        season_number: last.season_number || 1,
        episode_number: (last.episode_number || 0) + 1,
        recent_titles: recent.map((e) => ({ title: e.title, season: e.season_number, episode: e.episode_number })),
      };
    },
  },
];

export const episodeWriteTools: ToolDef[] = [
  {
    name: 'create_episode',
    description:
      'Create a new episode. It starts as a draft unless you pass status. If you also pass audio_url with status ' +
      'published/scheduled, the status is applied once the audio has downloaded, so the feed never lists an ' +
      'episode without audio.',
    properties: { ...EPISODE_FIELDS, ...PUBLISH_PROPS },
    required: ['title'],
    access: 'edit',
    idempotent: false,
    openWorld: true,
    handler: async (args, ctx) => {
      const tz = await ctx.tz();
      const target = targetStatus(args, null, tz);
      const goesLive = !!target && (target.status === 'published' || target.status === 'scheduled');
      if (goesLive && !args.audio_url) throw new ToolError('An episode needs audio before it can be published or scheduled; pass audio_url');
      const audioUrl = args.audio_url ? checkUrl(args.audio_url, 'audio_url') : null;

      const cols = await fieldColumns(ctx, args, null);
      if (!cols.title) throw new ToolError('title is required');
      const slug = await uniqueSlug(ctx.db, cols.title as string);
      const warnings: string[] = [];
      const written: string[] = [];
      try {
        if (args.artwork_url) {
          const art = await importArtwork(ctx, checkUrl(args.artwork_url, 'artwork_url'), slug);
          cols.artwork_key = art.key;
          written.push(art.key, thumbKey(art.key));
          warnings.push(...art.warnings);
        }
        if (args.transcript_vtt) {
          const t = await importTranscript(ctx, args.transcript_vtt, slug);
          Object.assign(cols, t);
          written.push(t.transcript_key);
        }
        if (target && !goesLive) {
          cols.status = target.status;
          cols.published_at = target.published_at;
        }
        const draft = { ...cols, status: (cols.status as Status) ?? 'draft', duration_seconds: 0, published_at: (cols.published_at as string | null) ?? null } as Episode;
        if (typeof cols.description === 'string') cols.description = correctDescriptionMeta(cols.description, draft, tz);
        const id = await insertEpisode(ctx.db, { ...cols, title: cols.title as string, slug });
        await logEvent(ctx.db, 'episodes', `Created “${cols.title}” over MCP`, { userId: ctx.user.id, data: { episodeId: id } });

        if (args.transcript_vtt && !('explicit' in args)) await markIfExplicit(ctx.env, { id, title: cols.title as string }, String(args.transcript_vtt));

        const notes: string[] = [...warnings];
        if (audioUrl) {
          try {
            await guard(() =>
              startFetchAudio(
                ctx.env,
                { episode_id: id, url: audioUrl, publish: goesLive ? { status: target!.status as 'published' | 'scheduled', published_at: target!.published_at! } : null },
                ctx.user.id,
              ),
            );
            notes.push(
              goesLive
                ? `Audio is downloading in the background; the episode becomes ${target!.status} once it has arrived. Call get_episode to check audio_import.`
                : 'Audio is downloading in the background. Call get_episode to check audio_import.',
            );
          } catch (e) {
            notes.push(`The episode was created as a draft, but the audio download could not start: ${(e as Error).message}`);
          }
        }
        const result = await episodeDetail(ctx, await loadEpisode(ctx, id));
        if (notes.length) result.note = notes.join(' ');
        return result;
      } catch (e) {
        if (written.length) await ctx.env.MEDIA.delete(written);
        throw e;
      }
    },
  },
  {
    name: 'update_episode',
    description:
      'Edit an episode. Only the fields you pass are changed. Changing the title of an unpublished draft also changes ' +
      'its slug; live episodes keep their URL. Use set_episode_status to publish or schedule.',
    properties: { episode: EPISODE_REF, ...EPISODE_FIELDS },
    required: ['episode'],
    access: 'edit',
    idempotent: true,
    openWorld: true,
    handler: async (args, ctx) => {
      const ep = await resolveEpisode(ctx, args.episode);
      const fields = Object.keys(args).filter((k) => k !== 'episode');
      if (!fields.length) throw new ToolError('Pass at least one field to change');
      const audioUrl = args.audio_url ? checkUrl(args.audio_url, 'audio_url') : null;
      if (audioUrl && (await audioImportStatus(ctx.db, ep))?.state === 'downloading') {
        throw new ToolError('An audio download is already running for this episode');
      }
      const cols = await fieldColumns(ctx, args, ep);
      const slug = (cols.slug as string) ?? ep.slug;
      const notes: string[] = [];
      if (args.artwork_url) {
        const art = await importArtwork(ctx, checkUrl(args.artwork_url, 'artwork_url'), slug);
        cols.artwork_key = art.key;
        notes.push(...art.warnings);
      }
      if (args.transcript_vtt) Object.assign(cols, await importTranscript(ctx, args.transcript_vtt, slug));
      await saveEpisode(ctx, ep, cols);
      if (args.transcript_vtt && !('explicit' in args)) await markIfExplicit(ctx.env, { id: ep.id, title: (cols.title as string) ?? ep.title }, String(args.transcript_vtt));
      if (audioUrl) {
        await guard(() => startFetchAudio(ctx.env, { episode_id: ep.id, url: audioUrl }, ctx.user.id));
        notes.push('Audio is downloading in the background. Call get_episode to check audio_import.');
      }
      await logEvent(ctx.db, 'episodes', `Updated “${(cols.title as string) ?? ep.title}” over MCP`, {
        userId: ctx.user.id,
        data: { episodeId: ep.id, fields },
      });
      const result = await episodeDetail(ctx, await loadEpisode(ctx, ep.id));
      if (notes.length) result.note = notes.join(' ');
      return result;
    },
  },
  {
    name: 'set_episode_status',
    description: 'Publish, schedule, unpublish (draft) or archive an episode. Publishing or scheduling needs the audio to be in place.',
    properties: { episode: EPISODE_REF, ...PUBLISH_PROPS },
    required: ['episode', 'status'],
    access: 'edit',
    idempotent: true,
    handler: async (args, ctx) => {
      const ep = await resolveEpisode(ctx, args.episode);
      const target = targetStatus(args, ep.published_at, await ctx.tz())!;
      if ((target.status === 'published' || target.status === 'scheduled') && !ep.audio_key) {
        const pending = await audioImportStatus(ctx.db, ep);
        if (pending?.state === 'downloading') throw new ToolError('Audio is still downloading; try again when get_episode shows audio_import complete');
        throw new ToolError('This episode has no audio yet');
      }
      const meta = { ...ep.meta };
      delete meta.publish_after_audio; // an explicit status replaces any waiting publish request
      await saveEpisode(ctx, ep, { status: target.status, published_at: target.published_at, meta });
      const verb = target.status === 'published' ? 'Published' : target.status === 'scheduled' ? 'Scheduled' : `Set to ${target.status}:`;
      await logEvent(ctx.db, 'episodes', `${verb} “${ep.title}” over MCP`, { userId: ctx.user.id, data: { episodeId: ep.id } });
      return episodeSummary(ctx, await loadEpisode(ctx, ep.id));
    },
  },
  {
    name: 'delete_episode',
    description:
      'Permanently delete an episode, its media files and its social posts. Download stats are kept. Cannot be ' +
      'undone; consider set_episode_status archived instead.',
    properties: {
      episode: EPISODE_REF,
      confirm_title: { type: 'string', description: "The episode's exact title, to confirm" },
    },
    required: ['episode', 'confirm_title'],
    access: 'edit',
    destructive: true,
    idempotent: false,
    handler: async (args, ctx) => {
      const ep = await resolveEpisode(ctx, args.episode);
      if (String(args.confirm_title).trim() !== ep.title.trim()) {
        throw new ToolError(`confirm_title does not match the episode title "${ep.title}"`);
      }
      const pending = await all<{ id: string }>(ctx.db, `SELECT id FROM jobs WHERE episode_id = ? AND status IN ('queued', 'running')`, ep.id);
      for (const j of pending) await cancelJob(ctx.env, j.id);
      await ctx.db.batch([
        ctx.db.prepare('DELETE FROM social_posts WHERE episode_id = ?').bind(ep.id),
        ctx.db.prepare(`UPDATE youtube_videos SET episode_id = NULL, match_source = '' WHERE episode_id = ?`).bind(ep.id),
        ctx.db.prepare('DELETE FROM episodes WHERE id = ?').bind(ep.id),
      ]);
      await deleteUnusedMedia(ctx.env, [ep.audio_key, ep.artwork_key, ep.artwork_key ? thumbKey(ep.artwork_key) : null, ep.transcript_key], ep.id);
      await logEvent(ctx.db, 'episodes', `Deleted “${ep.title}” over MCP`, { level: 'warn', userId: ctx.user.id, data: { episodeId: ep.id, guid: ep.guid } });
      return { deleted: { id: ep.id, title: ep.title } };
    },
  },
  {
    name: 'create_transcript_upload',
    description:
      'Get a private link for uploading a WebVTT transcript file to an episode, replacing any transcript it has. Send the file ' +
      'to upload_url with an HTTP PUT within 15 minutes, for example with the curl command returned. Use this rather than ' +
      'update_episode for transcript files, so the text need not be typed out.',
    properties: { episode: EPISODE_REF },
    required: ['episode'],
    access: 'edit',
    destructive: true,
    idempotent: true,
    handler: async (args, ctx) => {
      const ep = await resolveEpisode(ctx, args.episode);
      // The address this request came to: the show's public website may not serve /api.
      const link = await uploadUrl(ctx.env.SECRET_KEY, new URL(ctx.requestUrl).origin, ep.id, ctx.user.id);
      return {
        episode_id: ep.id,
        title: ep.title,
        replaces_transcript: !!ep.transcript_key,
        upload_url: link.url,
        method: 'PUT',
        content_type: 'text/vtt',
        expires_at: toIso(link.expires),
        expires_in_seconds: UPLOAD_LINK_SECONDS,
        curl: `curl --fail-with-body -T transcript.vtt -H 'Content-Type: text/vtt' '${link.url}'`,
      };
    },
  },
  {
    name: 'transcribe_episode',
    description:
      'Start a transcription of the episode audio, with AssemblyAI or on the owner\'s own computer (whichever is set up in AI & transcription settings). ' +
      'Poll get_episode for transcript_job_status.',
    properties: {
      episode: EPISODE_REF,
      speakers: { type: 'array', items: { type: 'string' }, description: 'Speaker names in order of first appearance; sets the speaker count' },
      provider: { type: 'string', enum: ['assemblyai', 'local'], description: 'Default: AssemblyAI when it is set up, otherwise local' },
    },
    required: ['episode'],
    access: 'edit',
    idempotent: false,
    openWorld: true,
    handler: async (args, ctx) => {
      const ep = await resolveEpisode(ctx, args.episode);
      const names = cleanNames(args.speakers);
      let started;
      try {
        // The address this request came to: the show's public website may not serve /api, which AssemblyAI calls back.
        started = await startTranscription(ctx.env, ep, { provider: args.provider as Provider | undefined, speakers: names, origin: new URL(ctx.requestUrl).origin, userId: ctx.user.id });
      } catch (err) {
        if (err instanceof TranscriptionError) throw new ToolError(err.message);
        throw err;
      }
      const { jobId, provider } = started;
      await logEvent(ctx.db, 'transcripts', `Started transcription for “${ep.title}” with ${PROVIDER_LABEL[provider]} over MCP`, { userId: ctx.user.id, data: { jobId, provider, speakers: names } });
      return {
        job_id: jobId,
        status: 'queued',
        provider,
        speakers: names,
        message: provider === 'local' ? "Queued. The owner's computer picks it up when its transcriber next runs." : 'Transcription started. Poll get_episode for transcript_job_status.',
      };
    },
  },
];
