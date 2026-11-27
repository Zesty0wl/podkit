/** Per-call context and helpers shared by the MCP tools. */
import type { SessionUser } from '../types';
import { all, first, type SqlValue } from '../lib/db';
import { getEpisode, getPodcast, isPublished, mapEpisode, publicOrigin, type Episode, type Podcast } from '../lib/podcast';
import { parseUtc, toIso, zonedParts, zonedToUtc } from '../lib/time';
import { maskIps } from '../stats/privacy';
import { platformLabel } from '../stats/classify';
import { ToolError } from './registry';

export class ToolContext {
  private podcastPromise: Promise<Podcast> | null = null;

  constructor(
    public env: Env,
    public user: SessionUser,
    public readOnly: boolean,
    /** Origin of the MCP request, used when the show has no base_url yet. */
    public requestUrl: string,
    public waitUntil: (p: Promise<unknown>) => void = () => {},
  ) {}

  get db(): D1Database {
    return this.env.DB;
  }

  podcast(): Promise<Podcast> {
    this.podcastPromise ??= getPodcast(this.env.DB);
    return this.podcastPromise;
  }

  /** Forget the cached podcast row after changing it. */
  forgetPodcast(): void {
    this.podcastPromise = null;
  }

  async tz(): Promise<string> {
    return (await this.podcast()).timezone || 'Europe/London';
  }

  /** Public origin for links (base_url, else the request origin). */
  async origin(): Promise<string> {
    return publicOrigin(await this.podcast(), this.requestUrl);
  }

  /** Today's date (YYYY-MM-DD) in the show's timezone. */
  async today(): Promise<string> {
    return zonedParts(new Date(), await this.tz()).date;
  }
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400_000);
}

function parseDate(value: unknown, name: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  const s = String(value).slice(0, 10);
  if (!DATE_RE.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) {
    throw new ToolError(`${name} must be a date in YYYY-MM-DD format`);
  }
  return s;
}

export interface DateRange {
  start: string;
  end: string;
  days: number;
}

/** start_date/end_date arguments (inclusive, show-local days). Defaults to the last 30 days. */
export async function dateRange(ctx: ToolContext, args: Record<string, unknown>, defaultDays = 30): Promise<DateRange> {
  const end = parseDate(args.end_date, 'end_date') ?? (await ctx.today());
  const start = parseDate(args.start_date, 'start_date') ?? addDays(end, -(defaultDays - 1));
  if (start > end) throw new ToolError('start_date is after end_date');
  const days = daysBetween(start, end) + 1;
  if (days > 3661) throw new ToolError('Date range is limited to 10 years');
  return { start, end, days };
}

/**
 * An ISO 8601 date-time from a caller. With an offset or Z it is taken as given; without one it
 * is read as wall-clock time in the show's timezone. Returns a UTC ISO string.
 */
export function parseDateTime(value: unknown, name: string, tz: string): string {
  const s = String(value ?? '').trim();
  try {
    if (/[zZ]$|[+-]\d\d:?\d\d$/.test(s)) {
      const d = parseUtc(s);
      if (d) return toIso(d);
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      return toIso(zonedToUtc(`${s}T00:00`, tz));
    } else {
      return toIso(zonedToUtc(s, tz));
    }
  } catch {
    /* fall through */
  }
  throw new ToolError(`${name} must be an ISO 8601 date-time, e.g. 2026-10-20T07:00`);
}

export function clampInt(value: unknown, def: number, min: number, max: number, name = 'limit'): number {
  if (value === undefined || value === null || value === '') return def;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) throw new ToolError(`${name} must be an integer`);
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function limitArg(args: Record<string, unknown>, def: number, max = 200): number {
  return clampInt(args.limit, def, 1, max);
}

// ---------------------------------------------------------------------------
// Episodes
// ---------------------------------------------------------------------------

/** Find an episode by id, slug or GUID. */
export async function resolveEpisode(ctx: ToolContext, ref: unknown): Promise<Episode> {
  if (ref === undefined || ref === null || ref === '') throw new ToolError('episode is required');
  let ep: Episode | null = null;
  if (typeof ref === 'number' || (typeof ref === 'string' && /^\d+$/.test(ref))) {
    ep = await getEpisode(ctx.db, Number(ref));
  }
  if (!ep && typeof ref === 'string') {
    const row = await first<Record<string, unknown>>(ctx.db, 'SELECT * FROM episodes WHERE slug = ? OR guid = ? LIMIT 1', ref, ref);
    ep = row ? mapEpisode(row) : null;
  }
  if (!ep) throw new ToolError(`Episode not found: ${String(ref)}`);
  return ep;
}

/**
 * Status as listeners see it: a scheduled episode whose time has come is `published` (the stored
 * status only changes when someone edits it). `is_live` says the same thing as a boolean.
 */
export function effectiveStatus(ep: Pick<Episode, 'status' | 'published_at'>): Episode['status'] {
  return ep.status === 'scheduled' && isPublished(ep) ? 'published' : ep.status;
}

export async function episodeSummary(ctx: ToolContext, ep: Episode, downloads?: number): Promise<Record<string, unknown>> {
  const origin = await ctx.origin();
  const out: Record<string, unknown> = {
    id: ep.id,
    title: ep.title,
    slug: ep.slug,
    guid: ep.guid,
    status: effectiveStatus(ep),
    is_live: isPublished(ep),
    published_at: ep.published_at,
    episode_number: ep.episode_number,
    season_number: ep.season_number,
    episode_type: ep.episode_type,
    duration_seconds: ep.duration_seconds || 0,
    has_audio: !!ep.audio_key,
    has_artwork: !!ep.artwork_key,
    has_transcript: !!ep.transcript_key,
    url: origin && ep.slug ? `${origin}/episode/${ep.slug}` : null,
  };
  if (downloads !== undefined) out.total_downloads = downloads;
  return out;
}

/** All-time unique downloads (YouTube views included) per episode id. */
export async function downloadsByEpisode(db: D1Database, ids?: number[]): Promise<Map<number, number>> {
  let sql = 'SELECT episode_id, SUM(views) AS n FROM downloads WHERE is_unique = 1 AND episode_id IS NOT NULL';
  const params: SqlValue[] = [];
  if (ids) {
    if (!ids.length) return new Map();
    sql += ` AND episode_id IN (${ids.map(() => '?').join(',')})`;
    params.push(...ids);
  }
  sql += ' GROUP BY episode_id';
  const rows = await all<{ episode_id: number; n: number }>(db, sql, ...params);
  return new Map(rows.map((r) => [r.episode_id, Number(r.n) || 0]));
}

/** Optional `episode` argument -> SQL fragment on downloads. */
export async function episodeFilter(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<{ sql: string; params: SqlValue[]; ep: Episode | null }> {
  if (args.episode === undefined || args.episode === null || args.episode === '') return { sql: '', params: [], ep: null };
  const ep = await resolveEpisode(ctx, args.episode);
  return { sql: ' AND episode_id = ?', params: [ep.id], ep };
}

export interface AudioImport {
  state: 'downloading' | 'complete' | 'failed' | 'cancelled';
  job_id: string;
  url: string | null;
  progress: number;
  message: string;
  error: string | null;
  started_at: string;
  updated_at: string;
  /** Status applied once the audio arrives (published/scheduled), if one is waiting. */
  publish_after: string | null;
  publish_at: string | null;
}

/**
 * Latest audio download (fetch_audio job) for an episode, if any. A publish request waiting for
 * the audio lives in episode meta.publish_after_audio (see api/core/episodes.ts startFetchAudio).
 */
export async function audioImportStatus(db: D1Database, ep: Pick<Episode, 'id' | 'meta'>): Promise<AudioImport | null> {
  const job = await first<{
    id: string;
    status: string;
    progress: number;
    message: string;
    params: string;
    error: string | null;
    created_at: string;
    updated_at: string;
  }>(
    db,
    `SELECT id, status, progress, message, params, error, created_at, updated_at FROM jobs
      WHERE type = 'fetch_audio' AND episode_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ep.id,
  );
  if (!job) return null;
  let params: Record<string, unknown> = {};
  try {
    params = JSON.parse(job.params) as Record<string, unknown>;
  } catch {
    /* ignore */
  }
  const waiting = ep.meta?.publish_after_audio as { status?: string; published_at?: string } | undefined;
  const state =
    job.status === 'done' ? 'complete' : job.status === 'error' ? 'failed' : job.status === 'cancelled' ? 'cancelled' : 'downloading';
  return {
    state,
    job_id: job.id,
    url: typeof params.url === 'string' ? params.url : null,
    progress: job.progress,
    message: job.message,
    error: job.error,
    started_at: job.created_at,
    updated_at: job.updated_at,
    publish_after: waiting?.status ?? null,
    publish_at: waiting?.published_at ?? null,
  };
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

/** Display name for a platform key (shared with the stats module, so names match the dashboard). */
export function platformName(raw: string | null | undefined): string {
  return platformLabel(raw || 'unknown');
}

// ---------------------------------------------------------------------------
// Listener IP masking: the stats module's format and keyed hash ("86.25.116.x#3f9a2c1e"), so a
// listener hash from MCP matches the one shown in the admin download log.
// ---------------------------------------------------------------------------

export { ipHash, maskIp } from '../stats/privacy';

const IP_IN_TEXT = /(?<![\w./])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])|(?<![\w:])(?:[0-9a-fA-F]{1,4}:){2,7}:?[0-9a-fA-F]{0,4}(?![\w:])/g;

/** Mask every public IP address inside free text (private addresses and version numbers pass through). */
export async function maskIpsInText(secret: string, text: string): Promise<string> {
  const found = text.match(IP_IN_TEXT);
  if (!found) return text;
  const masked = await maskIps(found, secret);
  return text.replace(IP_IN_TEXT, (m) => masked.get(m) ?? m);
}
