/**
 * Download counting: turns one audio request into one `downloads` row.
 *
 * Ported from Docker PodKit, where /media wrote downloads.log and stats_processor.py turned log
 * lines into DuckDB rows. The rules, in order:
 *
 *  1. Tiny range probes (2 bytes or fewer) are not recorded at all, except bytes=0-1.
 *     HEAD requests, 304s and failed requests are not recorded either (nothing was downloaded).
 *     Nor are the admin console's own players (`?preview=1`) or requests for an episode that
 *     isn't live (draft, archived, or scheduled and not yet due).
 *  2. Excluded IPs (settings `excluded_download_ips`)        -> filtered, not counted.
 *  3. Bots: no user agent, blocked networks, agents the platform classifier filters out,
 *     OPAWG and PodKit bot lists and keyword rules             -> bot, not counted.
 *     (The lists are refreshed daily: see agent-lists.ts.)
 *  4. bytes=0-1 metadata probes (start 0, end <= 1)            -> metadata, not counted.
 *  5. Otherwise the row counts (is_unique = 1) when the file belongs to an episode and no
 *     counted row exists for the same episode + listener on the same day (the show's timezone).
 *     The listener ID is a keyed hash of IP + user agent (privacy.ts), so this is the same rule
 *     as "same IP and user agent". Anything else is a duplicate.
 *  Each row also stores the listener ID and a coarse network; the raw IP is blanked after 24
 *  hours by the scrub (scrub.ts).
 *  is_complete: at least 90% of the file in this request.
 *
 * Cost per counted request: at most one indexed read (episode + settings, cached per isolate for
 * a minute), a tiny list-version read every few minutes per isolate, and one write, an INSERT whose dedupe check is an indexed sub-select
 * (idx_downloads_listener), so it is atomic without a transaction.
 */
import { zonedParts, toIso } from '../lib/time';
import { isPublished, type Episode } from '../lib/podcast';
import { classifyUserAgent, excludedIpMatcher, skipReason } from './classify';
import { loadClassifier } from './agent-lists';
import { countryName } from './countries';
import { loggedRange } from '../media/range';
import { listenerHash, networkOf } from './privacy';

export interface MediaHit {
  /** R2 key of the file (path after /media/). */
  key: string;
  ip: string;
  userAgent: string;
  referrer: string;
  rangeHeader: string | null;
  /** Object size in bytes. */
  size: number;
  cf?: Partial<IncomingRequestCfProperties> | null;
  now?: Date;
  /** The admin console playing the file (`?preview=1`): never recorded. */
  preview?: boolean;
  /** The deployment's SECRET_KEY (keys the listener ID). */
  secret: string;
}

export type DownloadCategory = 'listen' | 'duplicate' | 'bot' | 'metadata' | 'filtered';

export interface RecordResult {
  recorded: boolean;
  category?: DownloadCategory;
  episodeId?: number | null;
}

interface LookupContext {
  timezone: string;
  excluded: (ip: string) => boolean;
  episode: { id: number; guid: string; slug: string; status: Episode['status']; published_at: string | null } | null;
}

const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 500;
const contextCache = new Map<string, { expires: number; value: LookupContext }>();

/** Forget cached episode/settings lookups (tests; settings changes take effect within a minute anyway). */
export function clearCountingCache(): void {
  contextCache.clear();
}

export const AUDIO_EXTENSIONS = ['mp3', 'm4a', 'mp4', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac'];

export function isAudioKey(key: string): boolean {
  const ext = key.toLowerCase().split('.').pop() ?? '';
  return AUDIO_EXTENSIONS.includes(ext);
}

function basename(key: string): string {
  return key.split('/').pop() ?? key;
}

/** One read: show timezone, excluded IPs and the episode that owns `key` (by audio_key, then slug). */
async function lookupContext(db: D1Database, key: string): Promise<LookupContext> {
  const now = Date.now();
  const hit = contextCache.get(key);
  if (hit && hit.expires > now) return hit.value;

  const slugGuess = basename(key).replace(/\.[^.]+$/, '');
  const row = await db
    .prepare(
      `SELECT (SELECT timezone FROM podcast WHERE id = 1) AS tz,
              (SELECT value FROM settings WHERE key = 'excluded_download_ips') AS excluded,
              e.id, e.guid, e.slug, e.status, e.published_at
         FROM (SELECT 1) AS one
         LEFT JOIN (SELECT id, guid, slug, audio_key, status, published_at FROM episodes
                     WHERE audio_key = ?1 OR slug = ?2
                     ORDER BY (audio_key = ?1) DESC, id DESC LIMIT 1) AS e ON 1 = 1`,
    )
    .bind(key, slugGuess)
    .first<{
      tz: string | null;
      excluded: string | null;
      id: number | null;
      guid: string | null;
      slug: string | null;
      status: Episode['status'] | null;
      published_at: string | null;
    }>();

  let excludedRaw: unknown = null;
  try {
    excludedRaw = row?.excluded ? JSON.parse(row.excluded) : null;
  } catch {
    excludedRaw = row?.excluded ?? null;
  }
  const value: LookupContext = {
    timezone: row?.tz || 'Europe/London',
    excluded: excludedIpMatcher(excludedRaw),
    episode: row?.id
      ? { id: row.id, guid: row.guid ?? '', slug: row.slug ?? '', status: row.status ?? 'draft', published_at: row.published_at ?? null }
      : null,
  };
  if (contextCache.size >= CACHE_MAX) contextCache.delete(contextCache.keys().next().value!);
  contextCache.set(key, { expires: now + CACHE_TTL_MS, value });
  return value;
}

/** Category of a stored row, from its flags (see migrations/0002_stats.sql). */
export const CATEGORY_SQL = `CASE WHEN is_unique = 1 THEN 'listen' WHEN is_filtered = 1 THEN 'filtered'
  WHEN is_bot = 1 THEN 'bot' WHEN is_metadata = 1 THEN 'metadata' ELSE 'duplicate' END`;

const INSERT_SQL = `INSERT INTO downloads (
    ts, date, hour, episode_id, episode_guid, episode_slug, filename, ip,
    country_code, country_name, region, city, asn, as_org,
    user_agent, referrer, platform, device_type, device_name,
    bytes_start, bytes_end, bytes_total, bytes_downloaded,
    is_unique, is_complete, is_metadata, is_bot, is_filtered, bot_name, source, views, listener, network)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19,
         ?20, ?21, ?22, ?23,
         CASE WHEN ?24 = 1 AND NOT EXISTS (
                SELECT 1 FROM downloads
                 WHERE listener = ?30 AND episode_id = ?4 AND date = ?2 AND is_unique = 1)
              THEN 1 ELSE 0 END,
         ?25, ?26, ?27, ?28, ?29, 'media', 1, ?30, ?31
  RETURNING is_unique`;

/**
 * Record one audio request. Call from ctx.waitUntil after the response has started streaming.
 * Never throws (logging must not break delivery).
 */
export async function recordDownload(db: D1Database, hit: MediaHit): Promise<RecordResult> {
  try {
    if (hit.preview) return { recorded: false };
    const range = loggedRange(hit.rangeHeader, hit.size);
    if (!range) return { recorded: false };

    const [ctx] = await Promise.all([lookupContext(db, hit.key), loadClassifier(db)]);
    const now = hit.now ?? new Date();
    // Unreleased episodes have no listeners yet: the only people with the URL are the team.
    if (ctx.episode && !isPublished(ctx.episode, toIso(now))) return { recorded: false };
    const local = zonedParts(now, ctx.timezone);
    const ua = hit.userAgent || '';
    const { platform, deviceType, deviceName } = classifyUserAgent(ua);

    const total = hit.size;
    const downloaded = range.end >= range.start ? range.end - range.start + 1 : 0;
    const filtered = !!hit.ip && ctx.excluded(hit.ip);
    const skip = filtered ? null : skipReason(ua, hit.ip);
    const bot = !!skip;
    const metadata = !filtered && !bot && range.start === 0 && range.end <= 1 && total > 0;
    const candidate = !filtered && !bot && !metadata && !!ctx.episode;
    const cf = hit.cf ?? {};
    const cc = typeof cf.country === 'string' ? cf.country.toUpperCase() : '';
    const listener = await listenerHash(hit.ip, ua, hit.secret);

    const row = await db
      .prepare(INSERT_SQL)
      .bind(
        toIso(now), local.date, local.hour,
        ctx.episode?.id ?? null, ctx.episode?.guid ?? null, ctx.episode?.slug ?? null,
        hit.key, hit.ip,
        cc === 'XX' ? '' : cc, countryName(cc), String(cf.region ?? ''), String(cf.city ?? ''),
        typeof cf.asn === 'number' ? cf.asn : null, String(cf.asOrganization ?? ''),
        ua, hit.referrer && hit.referrer !== '-' ? hit.referrer : '',
        platform ?? 'bot', deviceType, deviceName,
        range.start, range.end, total, downloaded,
        candidate ? 1 : 0,
        total > 0 && downloaded >= total * 0.9 ? 1 : 0,
        metadata ? 1 : 0, bot ? 1 : 0, filtered ? 1 : 0, skip ?? '',
        listener, networkOf(hit.ip),
      )
      .first<{ is_unique: number }>();

    // Occasionally trim old bot/probe/filtered rows so they never grow without bound.
    if (Math.random() < 1 / 2000) await pruneDownloadNoise(db);

    const category: DownloadCategory = filtered ? 'filtered' : bot ? 'bot' : metadata ? 'metadata' : row?.is_unique ? 'listen' : 'duplicate';
    return { recorded: true, category, episodeId: ctx.episode?.id ?? null };
  } catch (err) {
    console.error(JSON.stringify({ source: 'stats', message: 'failed to record download', key: hit.key, error: String(err) }));
    return { recorded: false };
  }
}

/**
 * Delete bot, metadata-probe and excluded-IP rows older than `days` (they are only kept for the
 * pipeline view and the download log). Bounded per call; safe to run from cron daily.
 */
export async function pruneDownloadNoise(db: D1Database, days = 30, batch = 5000): Promise<number> {
  const cutoff = toIso(new Date(Date.now() - days * 86400_000));
  const res = await db
    .prepare(
      `DELETE FROM downloads WHERE id IN (
         SELECT id FROM downloads WHERE (is_bot = 1 OR is_metadata = 1 OR is_filtered = 1) AND ts < ? LIMIT ?)`,
    )
    .bind(cutoff, batch)
    .run();
  return res.meta.changes ?? 0;
}
