/**
 * Podcast Index settings, hub pings and change detection.
 *
 * Settings documents:
 *   podcastindex            { api_key, api_secret ({"$enc"}), feed_id, auto_ping,
 *                             last_submission_at, last_submission_status, last_submission_response }
 *   podcastindex_last_ping  { status, description, at, reason, ok, error?, last_attempt_at }
 * Docker PodKit kept flat keys (podcastindex_api_key, podcastindex_api_secret,
 * podcastindex_feed_id); they are still read as a fallback if an import keeps them.
 */
import { first, run } from '../../lib/db';
import { getSetting, getSettings, openSecret, setSetting } from '../../lib/settings';
import { LIVE_EPISODES_WHERE, getPodcast, publicOrigin } from '../../lib/podcast';
import { nowIso, parseUtc, toIso } from '../../lib/time';
import { logEvent } from '../../lib/events';
import { PodcastIndexClient, notifyFeedChange } from './client';

export const PI_KEY = 'podcastindex';
export const PI_PING_KEY = 'podcastindex_last_ping';
const LEGACY_KEYS = ['podcastindex_api_key', 'podcastindex_api_secret', 'podcastindex_feed_id'];
/** After a failed automatic ping, wait this long before trying again. */
export const PING_RETRY_MS = 30 * 60_000;

export interface PodcastIndexSettings {
  api_key?: unknown;
  api_secret?: unknown;
  feed_id?: number | string | null;
  auto_ping?: boolean;
  last_submission_at?: string;
  last_submission_status?: string;
  last_submission_response?: unknown;
  [k: string]: unknown;
}

export interface LastPing {
  status?: string;
  description?: string;
  at?: string;
  reason?: string;
  ok?: boolean;
  error?: string;
  last_attempt_at?: string;
  [k: string]: unknown;
}

export async function getPiSettings(db: D1Database): Promise<PodcastIndexSettings> {
  const docs = await getSettings(db, [PI_KEY, ...LEGACY_KEYS]);
  const s = { ...((docs[PI_KEY] as PodcastIndexSettings | undefined) ?? {}) };
  if (s.api_key === undefined && docs.podcastindex_api_key) s.api_key = docs.podcastindex_api_key;
  if (s.api_secret === undefined && docs.podcastindex_api_secret) s.api_secret = docs.podcastindex_api_secret;
  if ((s.feed_id === undefined || s.feed_id === null) && docs.podcastindex_feed_id) s.feed_id = docs.podcastindex_feed_id as number;
  return s;
}

export async function savePiSettings(db: D1Database, s: PodcastIndexSettings): Promise<void> {
  await setSetting(db, PI_KEY, s);
  // The Docker-era flat keys held the key and secret in plain text; the document replaces them.
  await run(db, `DELETE FROM settings WHERE key IN (${LEGACY_KEYS.map(() => '?').join(',')})`, ...LEGACY_KEYS);
}

export async function getLastPing(db: D1Database): Promise<LastPing | null> {
  const p = await getSetting<LastPing | null>(db, PI_PING_KEY, null);
  return p && typeof p === 'object' ? p : null;
}

export async function piClient(env: Env, s: PodcastIndexSettings): Promise<PodcastIndexClient | null> {
  const key = await openSecret(env, s.api_key);
  const secret = await openSecret(env, s.api_secret);
  return key && secret ? new PodcastIndexClient(key, secret) : null;
}

/** The canonical feed URL Podcast Index knows the show by, or null without a public base URL. */
export async function feedUrl(db: D1Database): Promise<string | null> {
  const podcast = await getPodcast(db);
  const origin = publicOrigin(podcast);
  return origin ? `${origin}/feed.xml` : null;
}

/** Whether automatic pings are on: needs some Podcast Index set-up and not switched off. */
export function autoPingEnabled(s: PodcastIndexSettings): boolean {
  if (s.auto_ping === false) return false;
  return !!(s.feed_id || s.api_key);
}

/** Ping the hub and record the outcome in podcastindex_last_ping. Never throws. */
export async function pingHub(env: Env, reason: string): Promise<LastPing> {
  const db = env.DB;
  const url = await feedUrl(db);
  const prev = (await getLastPing(db)) ?? {};
  const at = nowIso();
  let record: LastPing;
  if (!url) {
    record = { ...prev, ok: false, error: 'Set a public base URL in Show settings first.', last_attempt_at: at };
  } else {
    try {
      const res = await notifyFeedChange(url);
      record = {
        status: String(res.status ?? ''),
        description: String(res.description ?? ''),
        at,
        reason,
        ok: String(res.status ?? '').toLowerCase() !== 'false',
        last_attempt_at: at,
      };
    } catch (err) {
      record = { ...prev, ok: false, error: err instanceof Error ? err.message : String(err), last_attempt_at: at, reason };
    }
  }
  await setSetting(db, PI_PING_KEY, record);
  await logEvent(db, 'podcastindex', record.ok ? `Podcast Index notified (${reason})` : `Podcast Index ping failed: ${record.error ?? record.description}`, {
    level: record.ok ? 'info' : 'warn',
  });
  return record;
}

/**
 * Why the feed may have changed since `since` (an episode went live, a live episode or the show
 * was edited), or null when nothing changed.
 */
export async function feedChangeSince(db: D1Database, since: string, now = nowIso()): Promise<string | null> {
  const wentLive = await first<{ title: string }>(
    db,
    `SELECT title FROM episodes WHERE ${LIVE_EPISODES_WHERE} AND published_at > ? AND published_at <= ? ORDER BY published_at DESC LIMIT 1`,
    now,
    since,
    now,
  );
  if (wentLive) return `episode live: ${wentLive.title}`;
  const edited = await first<{ title: string }>(
    db,
    `SELECT title FROM episodes WHERE ${LIVE_EPISODES_WHERE} AND updated_at > ? ORDER BY updated_at DESC LIMIT 1`,
    now,
    since,
  );
  if (edited) return `episode updated: ${edited.title}`;
  const show = await first(db, 'SELECT 1 FROM podcast WHERE id = 1 AND updated_at > ?', since);
  if (show) return 'show settings changed';
  return null;
}

/** Cron decision + ping. Returns the reason pinged, or null. */
export async function autoPing(env: Env, now = new Date()): Promise<string | null> {
  const db = env.DB;
  const s = await getPiSettings(db);
  if (!autoPingEnabled(s)) return null;
  const last = await getLastPing(db);
  const lastOk = parseUtc(last?.at ?? null);
  const lastAttempt = parseUtc(last?.last_attempt_at ?? null);
  if (last && last.ok === false && lastAttempt && now.getTime() - lastAttempt.getTime() < PING_RETRY_MS) return null;
  let reason: string | null;
  if (!lastOk) reason = 'first automatic ping';
  else reason = await feedChangeSince(db, last!.at!, toIso(now));
  if (!reason) return null;
  await pingHub(env, reason);
  return reason;
}
