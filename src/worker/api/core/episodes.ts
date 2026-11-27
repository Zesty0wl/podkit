/**
 * Episode rules shared by the admin API, the fetch_audio/import jobs and (if it wants them) the
 * MCP server: slugs, GUIDs, validation, status/schedule handling, show-notes metadata, media clean-up.
 */
import { all, first, run, type SqlValue } from '../../lib/db';
import { getEpisode, getPodcast, isPublished, mediaUrl, publicOrigin, thumbKey, type Episode, type Person, type Soundbite } from '../../lib/podcast';
import { nowIso, parseUtc, toIso, zonedParts, zonedToUtc } from '../../lib/time';
import { startJob } from '../../jobs/queue';
import { correctEpisodeDescription } from '../../integrations/zen/description';
import { isMediaKey, isPublicMediaKey, mediaSuffix } from '../../lib/media-keys';
import { cleanLine, intOrNull, isHttpUrl, sanitizeText, slugify } from './text';

export type EpisodeStatus = Episode['status'];
export const STATUSES: EpisodeStatus[] = ['draft', 'scheduled', 'published', 'archived'];
export const EPISODE_TYPES: Episode['episode_type'][] = ['full', 'trailer', 'bonus'];

export class EpisodeInputError extends Error {}
const fail = (msg: string): never => {
  throw new EpisodeInputError(msg);
};

// ---------------------------------------------------------------------------
// Slugs and keys
// ---------------------------------------------------------------------------

/** Unique slug for `text`, appending -2, -3… on collision (port of generate_unique_slug). */
export async function uniqueSlug(db: D1Database, text: string, excludeId?: number | null): Promise<string> {
  const base = slugify(text) || 'episode';
  const rows = await all<{ slug: string }>(
    db,
    `SELECT slug FROM episodes WHERE (slug = ? OR slug LIKE ?) AND id != ?`,
    base,
    `${base}-%`,
    excludeId ?? -1,
  );
  const taken = new Set(rows.map((r) => r.slug));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * A fresh R2 key `<prefix><slug>-<random>.<ext>`. The random part keeps unreleased media (a draft's
 * audio, a scheduled episode's transcript) from being found at a guessable /media URL.
 */
export function freshKey(prefix: string, slug: string, ext: string): string {
  return `${prefix}${slug}-${mediaSuffix()}.${ext}`;
}

// ---------------------------------------------------------------------------
// Show-notes metadata block (Hosts / Duration / Release)
// ---------------------------------------------------------------------------

/**
 * Rewrite just the Duration and Release values in an AI-written show-notes block, using the
 * Zen module's correctEpisodeDescription (port of description_meta.py). No-op when the labels are
 * absent. Called whenever an episode is saved, scheduled, published or gets new audio.
 */
export function correctDescriptionMeta(html: string, ep: Pick<Episode, 'duration_seconds' | 'published_at' | 'status'>, tz: string): string {
  if (!html) return html;
  return correctEpisodeDescription({ description: html, duration_seconds: ep.duration_seconds, published_at: ep.published_at, status: ep.status }, tz).html;
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

function persons(v: unknown): Person[] {
  if (!Array.isArray(v)) fail('persons must be a list');
  const out: Person[] = [];
  for (const raw of v as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw as Record<string, unknown>;
    const name = cleanLine(p.name, 200);
    if (!name) continue;
    const person: Person = { name };
    for (const k of ['role', 'group'] as const) {
      const s = cleanLine(p[k], 100);
      if (s) person[k] = s;
    }
    for (const k of ['url', 'img'] as const) {
      const s = cleanLine(p[k], 1000);
      if (s) {
        if (!isHttpUrl(s)) fail(`Person ${k} must be a full http(s) URL`);
        person[k] = s;
      }
    }
    out.push(person);
  }
  return out.slice(0, 50);
}

function soundbites(v: unknown): Soundbite[] {
  if (!Array.isArray(v)) fail('soundbites must be a list');
  const out: Soundbite[] = [];
  for (const raw of v as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as Record<string, unknown>;
    const startTime = Number(s.startTime);
    const duration = Number(s.duration);
    if (!Number.isFinite(startTime) || startTime < 0 || !Number.isFinite(duration) || duration <= 0) continue;
    const sb: Soundbite = { startTime, duration };
    const title = cleanLine(s.title, 200);
    if (title) sb.title = title;
    out.push(sb);
  }
  return out.slice(0, 50);
}

export { persons as validatePersons };

/** Episode fields a client may set directly. Status/schedule are handled by resolveSchedule. */
export interface EpisodeFieldPatch {
  title?: string;
  slug?: string;
  description?: string;
  episode_number?: number | null;
  season_number?: number | null;
  episode_type?: Episode['episode_type'];
  explicit?: boolean;
  duration_seconds?: number;
  soundbites?: Soundbite[];
  persons?: Person[];
  location_name?: string;
  location_geo?: string;
  location_osm?: string;
  meta?: Record<string, unknown>;
  artwork_key?: string | null;
}

/** Validate a JSON patch into column values. Unknown keys are ignored. */
export function validateEpisodeFields(body: Record<string, unknown>, current?: Episode | null): EpisodeFieldPatch {
  const p: EpisodeFieldPatch = {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  if (has('title')) {
    const t = cleanLine(body.title, 500);
    if (!t) fail('Title is required');
    p.title = t;
  }
  if (has('slug') && body.slug !== null && body.slug !== '') {
    const s = slugify(String(body.slug));
    if (!s) fail('Slug must contain letters or numbers');
    p.slug = s;
  }
  if (has('description')) p.description = sanitizeText(body.description).slice(0, 200_000);
  for (const k of ['episode_number', 'season_number'] as const) {
    if (has(k)) {
      const n = intOrNull(body[k]);
      if (n !== null && (n < 0 || n > 1_000_000)) fail(`${k.replace('_', ' ')} is out of range`);
      p[k] = n;
    }
  }
  if (has('episode_type')) {
    if (!EPISODE_TYPES.includes(body.episode_type as Episode['episode_type'])) fail('Episode type must be full, trailer or bonus');
    p.episode_type = body.episode_type as Episode['episode_type'];
  }
  if (has('explicit')) p.explicit = !!body.explicit;
  if (has('duration_seconds')) {
    const n = intOrNull(body.duration_seconds);
    if (n === null || n < 0) fail('Duration must be a number of seconds');
    p.duration_seconds = n as number;
  }
  if (has('soundbites')) p.soundbites = soundbites(body.soundbites);
  if (has('persons')) p.persons = persons(body.persons);
  if (has('location_name')) p.location_name = cleanLine(body.location_name, 200);
  if (has('location_geo')) {
    const g = cleanLine(body.location_geo, 100);
    if (g && !/^geo:-?\d+(\.\d+)?,-?\d+(\.\d+)?/.test(g)) fail('Location geo must look like geo:51.5072,-0.1276');
    p.location_geo = g;
  }
  if (has('location_osm')) {
    const o = cleanLine(body.location_osm, 100);
    if (o && !/^[NWR]\d+(#\d+)?$/i.test(o)) fail('OpenStreetMap ID must look like R1234567 or N123');
    p.location_osm = o.toUpperCase();
  }
  if (has('meta')) {
    if (!body.meta || typeof body.meta !== 'object' || Array.isArray(body.meta)) fail('meta must be an object');
    // Shallow merge so features that keep their own keys in meta don't clobber each other.
    const merged: Record<string, unknown> = { ...(current?.meta ?? {}) };
    for (const [k, v] of Object.entries(body.meta as Record<string, unknown>)) {
      if (v === null) delete merged[k];
      else merged[k] = v;
    }
    p.meta = merged;
  }
  if (has('artwork_key')) {
    const k = body.artwork_key;
    if (k === null || k === '') p.artwork_key = null;
    // Only the episode's current file or public media (never backups or other private objects).
    else if (k !== current?.artwork_key && !isPublicMediaKey(k)) fail('Invalid artwork key');
    else p.artwork_key = k as string;
  }
  return p;
}

// ---------------------------------------------------------------------------
// Status and schedule
// ---------------------------------------------------------------------------

export interface ScheduleInput {
  status?: unknown;
  /** UTC ISO timestamp. */
  published_at?: unknown;
  /** Wall-clock time in the show's timezone, "YYYY-MM-DDTHH:mm". Wins over published_at. */
  published_at_local?: unknown;
}

export interface ScheduleResult {
  status: EpisodeStatus;
  published_at: string | null;
  /** Set when publishing must wait for an audio download to finish. */
  deferred?: { status: EpisodeStatus; published_at: string };
}

/**
 * Work out the new status and publish time. Publishing or scheduling needs audio; if an audio
 * download job is running, the request is remembered and applied when the audio lands.
 */
export function resolveSchedule(
  ep: Pick<Episode, 'status' | 'published_at' | 'audio_key'>,
  input: ScheduleInput,
  tz: string,
  opts: { audioPending: boolean; now?: string },
): ScheduleResult {
  const now = opts.now ?? nowIso();
  let when: string | null = ep.published_at;
  if (typeof input.published_at_local === 'string' && input.published_at_local.trim()) {
    try {
      when = toIso(zonedToUtc(input.published_at_local.trim(), tz));
    } catch {
      fail('Publish time must look like 2026-11-27T09:00');
    }
  } else if (typeof input.published_at === 'string' && input.published_at.trim()) {
    const d = parseUtc(input.published_at.trim());
    if (!d) fail('Invalid publish time');
    when = toIso(d as Date);
  }
  const requested = input.status === undefined ? ep.status : (input.status as EpisodeStatus);
  if (!STATUSES.includes(requested)) fail('Status must be draft, scheduled, published or archived');

  let status = requested;
  if (status === 'published') {
    // Publishing a scheduled episode early, or a new one, uses "now".
    if (!when || when > now) when = now;
  } else if (status === 'scheduled') {
    if (!when) fail('Choose a date and time to schedule this episode');
    if ((when as string) <= now) status = 'published';
  }

  if ((status === 'published' || status === 'scheduled') && !ep.audio_key && ep.status !== status) {
    if (opts.audioPending) {
      return { status: ep.status === 'archived' ? 'archived' : 'draft', published_at: when, deferred: { status, published_at: when as string } };
    }
    fail('Add the episode audio before publishing or scheduling it');
  }
  return { status, published_at: when };
}

/** Is a fetch_audio job queued or running for this episode? */
export async function audioJobPending(db: D1Database, episodeId: number): Promise<boolean> {
  const r = await first<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM jobs WHERE type = 'fetch_audio' AND episode_id = ? AND status IN ('queued','running')`,
    episodeId,
  );
  return (r?.n ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

const JSON_COLS = new Set(['soundbites', 'persons', 'meta', 'transcript_speakers']);

/** UPDATE episodes SET … for a column map; always bumps updated_at. */
export async function writeEpisode(db: D1Database, id: number, cols: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(cols);
  const params: SqlValue[] = keys.map((k) => {
    const v = cols[k];
    if (JSON_COLS.has(k)) return JSON.stringify(v ?? (k === 'meta' || k === 'transcript_speakers' ? {} : []));
    if (typeof v === 'boolean') return v ? 1 : 0;
    return (v ?? null) as SqlValue;
  });
  const set = keys.map((k) => `${k} = ?`).join(', ');
  await run(db, `UPDATE episodes SET ${set}${set ? ', ' : ''}updated_at = ? WHERE id = ?`, ...params, nowIso(), id);
}

export interface NewEpisode {
  title: string;
  guid?: string;
  slug?: string;
  status?: EpisodeStatus;
  published_at?: string | null;
  [k: string]: unknown;
}

/** Insert an episode (draft unless told otherwise) with a unique slug and a permanent GUID. */
export async function insertEpisode(db: D1Database, data: NewEpisode): Promise<number> {
  const slug = data.slug ? await uniqueSlug(db, data.slug) : await uniqueSlug(db, data.title);
  const guid = data.guid || crypto.randomUUID();
  const cols: Record<string, unknown> = { ...data, slug, guid, status: data.status ?? 'draft' };
  const keys = Object.keys(cols);
  const params: SqlValue[] = keys.map((k) => {
    const v = cols[k];
    if (JSON_COLS.has(k)) return JSON.stringify(v);
    if (typeof v === 'boolean') return v ? 1 : 0;
    return (v ?? null) as SqlValue;
  });
  const r = await first<{ id: number }>(
    db,
    `INSERT INTO episodes (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`,
    ...params,
  );
  if (!r) throw new Error('Insert failed');
  return r.id;
}

/** Delete R2 objects no other episode (or the show) still uses. */
export async function deleteUnusedMedia(env: Env, keys: (string | null | undefined)[], exceptEpisodeId: number): Promise<void> {
  const toDelete: string[] = [];
  for (const k of keys) {
    // Only ever media: never a backup or other private object, whatever an episode row says.
    if (!k || !isMediaKey(k)) continue;
    const used = await first<{ n: number }>(
      env.DB,
      `SELECT (SELECT COUNT(*) FROM episodes WHERE id != ? AND (audio_key = ? OR artwork_key = ? OR transcript_key = ?))
            + (SELECT COUNT(*) FROM podcast WHERE artwork_key = ?) AS n`,
      exceptEpisodeId,
      k,
      k,
      k,
      k,
    );
    if (!used?.n) toDelete.push(k);
  }
  if (toDelete.length) await env.MEDIA.delete(toDelete);
}

// ---------------------------------------------------------------------------
// Admin representation
// ---------------------------------------------------------------------------

export interface AdminEpisode extends Episode {
  audio_url: string | null;
  artwork_url: string | null;
  artwork_thumb_url: string | null;
  transcript_url: string | null;
  public_url: string;
  /** published_at as wall-clock time in the show timezone ("YYYY-MM-DDTHH:mm"), for inputs. */
  published_local: string | null;
  /** True when listeners can see it (published, or scheduled and due). */
  is_live: boolean;
}

export function localInput(iso: string | null, tz: string): string | null {
  const d = parseUtc(iso);
  if (!d) return null;
  const p = zonedParts(d, tz);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.date}T${pad(p.hour)}:${pad(p.minute)}`;
}

/** Root-relative media path, so the console works before base_url is configured. */
export function mediaPath(key: string | null | undefined): string | null {
  return mediaUrl('', key);
}

export function adminEpisode(ep: Episode, tz: string): AdminEpisode {
  return {
    ...ep,
    audio_url: mediaPath(ep.audio_key),
    artwork_url: mediaPath(ep.artwork_key),
    artwork_thumb_url: ep.artwork_key ? mediaPath(thumbKey(ep.artwork_key)) : null,
    transcript_url: mediaPath(ep.transcript_key),
    public_url: `/episode/${encodeURIComponent(ep.slug)}`,
    published_local: localInput(ep.published_at, tz),
    is_live: isPublished(ep),
  };
}

// ---------------------------------------------------------------------------
// Background audio download
// ---------------------------------------------------------------------------

export interface FetchAudioParams {
  episode_id: number;
  url: string;
  /** Status to apply once the audio has been stored (MCP "publish when the audio lands"). */
  publish?: { status: 'published' | 'scheduled'; published_at: string } | null;
}

/**
 * Start a fetch_audio job for an episode. Any publish request is stored in episode meta
 * (`publish_after_audio`) so the job applies it once the audio is in R2.
 */
export async function startFetchAudio(env: Env, p: FetchAudioParams, userId?: number | null): Promise<string> {
  if (!isHttpUrl(p.url)) throw new EpisodeInputError('Audio URL must be a full http(s) URL');
  const ep = await getEpisode(env.DB, p.episode_id);
  if (!ep) throw new EpisodeInputError('Episode not found');
  if (await audioJobPending(env.DB, ep.id)) throw new EpisodeInputError('An audio download is already running for this episode');
  if (p.publish) {
    await writeEpisode(env.DB, ep.id, { meta: { ...ep.meta, publish_after_audio: p.publish } });
  }
  return startJob(env, 'fetch_audio', { episode_id: ep.id, url: p.url }, { episodeId: ep.id, userId, message: 'Waiting to download' });
}

/** Show timezone and origin in one read. */
export async function showContext(db: D1Database, requestUrl?: string): Promise<{ tz: string; origin: string }> {
  const p = await getPodcast(db);
  return { tz: p.timezone || 'Europe/London', origin: publicOrigin(p, requestUrl) };
}
