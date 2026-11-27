/**
 * Social publishing through Omnipost: settings, the publishing outbox, scheduling and the
 * back-catalogue autopilot (port of the engine half of social_service.py).
 *
 * Outbox rules (unchanged from Docker PodKit):
 *  - A row is claimed by flipping status scheduled -> publishing; only the claimer sends it.
 *  - The Omnipost idempotency key is podkit:<installation_id>:<post id>:<publish_attempt>, so a
 *    replay of the same attempt never creates a second post. Only an explicit retry of a
 *    confirmed failure bumps publish_attempt.
 *  - Transport errors and 5xx keep the row scheduled (same key, retried next pass).
 */
import { all, first, run, type SqlValue } from '../../lib/db';
import { getSetting, openSecret, setSetting } from '../../lib/settings';
import { getPodcast, isPublished, mapEpisode, publicOrigin, type Episode, type Podcast } from '../../lib/podcast';
import { nowIso, parseUtc, toIso, zonedParts, zonedToUtc } from '../../lib/time';
import { logEvent } from '../../lib/events';
import { isMediaKey } from '../../lib/media-keys';
import { OmnipostApiError, OmnipostClient, OmnipostTransportError, type OmnipostAccount } from './omnipost';
import {
  OMNIPOST_PLATFORMS,
  PLATFORM_NAMES,
  blueskyComment,
  episodeUrl,
  fallbackSocialText,
  type CopyEpisode,
  type CopyPodcast,
} from './copy';
import { generateSocialBundle, type SocialAi } from './ai';

export const SOCIAL_SETTINGS_KEY = 'social_settings';
export const BACKFILL_STATE_KEY = 'social_backfill';

export interface OmnipostSettings {
  api_url?: string;
  api_token_enc?: unknown;
  installation_id?: string;
  accounts_cache?: OmnipostAccount[];
  platforms_cache?: unknown[];
  selected_accounts?: Record<string, string>;
  enabled?: boolean;
}

export interface SocialSettings {
  default_day?: number;
  default_time?: string;
  backfill_enabled?: boolean;
  omnipost?: OmnipostSettings;
  [k: string]: unknown;
}

export interface SocialPostRow {
  id: number;
  episode_id: number;
  platform: string;
  text: string;
  comment_text: string;
  include_artwork: number;
  status: 'draft' | 'scheduled' | 'publishing' | 'posted' | 'failed' | 'cancelled';
  source: string;
  publisher: string;
  omnipost_account_id: string | null;
  omnipost_account_name: string;
  omnipost_post_id: string | null;
  publish_attempt: number;
  publish_batch_id: string | null;
  first_reply_status: string;
  first_reply_url: string;
  scheduled_at: string | null;
  posted_at: string | null;
  post_url: string;
  error: string;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getSocialSettings(db: D1Database): Promise<SocialSettings> {
  const s = await getSetting<SocialSettings>(db, SOCIAL_SETTINGS_KEY, {});
  return s && typeof s === 'object' ? s : {};
}

export async function saveSocialSettings(db: D1Database, s: SocialSettings): Promise<void> {
  await setSetting(db, SOCIAL_SETTINGS_KEY, s);
}

export function omnipostSettings(s: SocialSettings): OmnipostSettings {
  return s.omnipost ?? {};
}

export function ensureInstallationId(s: SocialSettings): string {
  const cfg = (s.omnipost ??= {});
  if (!cfg.installation_id) cfg.installation_id = crypto.randomUUID().replace(/-/g, '');
  return cfg.installation_id;
}

export function omnipostConfigured(s: SocialSettings): boolean {
  const cfg = omnipostSettings(s);
  return !!(cfg.api_url && cfg.api_token_enc);
}

export function omnipostEnabled(s: SocialSettings): boolean {
  return omnipostConfigured(s) && !!omnipostSettings(s).enabled;
}

export async function getOmnipostClient(
  env: Env,
  s: SocialSettings,
  override: { apiUrl?: string; apiToken?: string } = {},
): Promise<OmnipostClient | null> {
  const cfg = omnipostSettings(s);
  const url = (override.apiUrl || cfg.api_url || '').trim();
  const token = (override.apiToken || '').trim() || (await openSecret(env, cfg.api_token_enc)) || '';
  if (!url || !token) return null;
  try {
    return new OmnipostClient(url, token);
  } catch {
    return null;
  }
}

export function canonicalPlatform(p: string): string {
  return p === 'x' ? 'twitter' : p;
}

export function selectedAccount(s: SocialSettings, platform: string): OmnipostAccount | null {
  const cfg = omnipostSettings(s);
  const id = cfg.selected_accounts?.[platform];
  if (!id) return null;
  const hit = (cfg.accounts_cache ?? []).find((a) => a.id === id && a.platform === platform);
  return hit ?? { id, platform, accountName: id };
}

export function socialAccountName(s: SocialSettings, platform: string): string {
  return selectedAccount(s, canonicalPlatform(platform))?.accountName ?? '';
}

export function enabledPlatforms(s: SocialSettings): string[] {
  if (!omnipostEnabled(s)) return [];
  const sel = omnipostSettings(s).selected_accounts ?? {};
  return OMNIPOST_PLATFORMS.filter((p) => !!sel[p]);
}

/** Fields that bind a new row to its current publishing destination. */
export function postTargetFields(s: SocialSettings, platform: string) {
  if (!omnipostEnabled(s)) throw new Error('Omnipost publishing is not enabled');
  const account = selectedAccount(s, platform);
  if (!account?.id) throw new Error(`No Omnipost account selected for ${platform}`);
  return {
    publisher: 'omnipost',
    omnipost_account_id: account.id,
    omnipost_account_name: account.accountName || account.displayName || account.id,
    publish_attempt: 1,
  };
}

// ---------------------------------------------------------------------------
// Default weekly slot (in the show's time zone)
// ---------------------------------------------------------------------------

export function defaultSchedule(s: SocialSettings): { day: number; time: string } {
  const day = s.default_day === undefined || s.default_day === null ? 1 : Number(s.default_day);
  return { day: Number.isFinite(day) ? day : 1, time: s.default_time || '11:00' };
}

function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Python weekday() for a YYYY-MM-DD date: Monday = 0. */
export function weekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

/** Next occurrence of the default day/time at or after `after`, in the show's time zone. */
export function nextDefaultSlot(s: SocialSettings, tz: string, after = new Date()): Date {
  const { day, time } = defaultSchedule(s);
  let hour = 11;
  let minute = 0;
  const m = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (m) {
    hour = Number(m[1]);
    minute = Number(m[2]);
  }
  const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const today = zonedParts(after, tz).date;
  const date = addDays(today, (((day - weekdayOf(today)) % 7) + 7) % 7);
  let candidate = zonedToUtc(`${date}T${hhmm}`, tz);
  if (candidate.getTime() < after.getTime()) candidate = zonedToUtc(`${addDays(date, 7)}T${hhmm}`, tz);
  return candidate;
}

/** The slot a week before `slot`, keeping the wall-clock time across DST changes. */
export function previousWeekSlot(slot: Date, tz: string): Date {
  const p = zonedParts(slot, tz);
  const hhmm = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  return zonedToUtc(`${addDays(p.date, -7)}T${hhmm}`, tz);
}

/** "YYYY-MM-DDTHH:MM" wall-clock string in `tz` (for datetime-local inputs). */
export function localInputValue(d: Date, tz: string): string {
  const p = zonedParts(d, tz);
  return `${p.date}T${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

/** Parse a schedule time from the UI: a full ISO instant, or a wall-clock time in the show zone. */
export function parseScheduleInput(raw: string, tz: string): Date | null {
  const v = (raw || '').trim();
  if (!v) return null;
  try {
    if (/[zZ]|[+-]\d\d:?\d\d$/.test(v)) {
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(v)) return null;
    return zonedToUtc(v, tz);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Copy inputs
// ---------------------------------------------------------------------------

export function copyPodcast(p: Podcast): CopyPodcast {
  return { title: p.title, description: p.description, base_url: publicOrigin(p) };
}

export function copyEpisode(e: Episode, overrides: { title?: string; description?: string } = {}): CopyEpisode {
  return {
    title: overrides.title?.trim() || e.title,
    description: overrides.description?.trim() || e.description,
    slug: e.slug,
    episode_number: e.episode_number,
    published_at: e.published_at,
  };
}

// ---------------------------------------------------------------------------
// Artwork
// ---------------------------------------------------------------------------

const MAX_ARTWORK_BYTES = 50 * 1024 * 1024;

/** Episode artwork (falling back to the show's), resized to at most 1600px JPEG when possible. */
export async function prepareArtwork(env: Env, episode: Episode, podcast: Podcast): Promise<{ bytes: Uint8Array; mime: string } | null> {
  const key = episode.artwork_key || podcast.artwork_key;
  if (!key || !isMediaKey(key)) return null;
  const obj = await env.MEDIA.get(key);
  if (!obj) return null;
  const original = new Uint8Array(await obj.arrayBuffer());
  try {
    const out = await env.IMAGES.input(new Blob([original]).stream())
      .transform({ width: 1600, height: 1600, fit: 'scale-down' })
      .output({ format: 'image/jpeg', quality: 85 });
    const bytes = new Uint8Array(await new Response(out.image()).arrayBuffer());
    if (bytes.byteLength && bytes.byteLength <= MAX_ARTWORK_BYTES) return { bytes, mime: 'image/jpeg' };
  } catch {
    /* Images unavailable (e.g. local tests): send the original */
  }
  if (original.byteLength > MAX_ARTWORK_BYTES) return null;
  return { bytes: original, mime: obj.httpMetadata?.contentType || 'image/jpeg' };
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export interface SendResult {
  success: boolean;
  message?: string;
  url?: string;
  warning?: string;
  retrying?: boolean;
}

type PostState = Pick<
  SocialPostRow,
  'status' | 'error' | 'omnipost_post_id' | 'first_reply_status' | 'first_reply_url' | 'posted_at' | 'post_url'
>;

async function savePostState(db: D1Database, id: number, st: Partial<PostState>): Promise<void> {
  const cols = Object.keys(st) as (keyof PostState)[];
  if (!cols.length) return;
  await run(
    db,
    `UPDATE social_posts SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
    ...cols.map((c) => (st[c] ?? null) as SqlValue),
    nowIso(),
    id,
  );
}

export interface SendDeps {
  /** Override for tests. */
  client?: OmnipostClient | null;
  artwork?: (episode: Episode, podcast: Podcast) => Promise<{ bytes: Uint8Array; mime: string } | null>;
}

/**
 * Publish one account-bound row through Omnipost and record the outcome on the row.
 * The caller owns the claim (the row is normally in 'publishing').
 */
export async function sendPost(env: Env, post: SocialPostRow, deps: SendDeps = {}): Promise<SendResult> {
  const db = env.DB;
  const podcast = await getPodcast(db);
  const epRow = await first<Record<string, unknown>>(db, 'SELECT * FROM episodes WHERE id = ?', post.episode_id);
  const social = await getSocialSettings(db);
  const fail = async (message: string, retrying = false): Promise<SendResult> => {
    await savePostState(db, post.id, { status: retrying ? 'scheduled' : 'failed', error: message.slice(0, 1000) });
    return { success: false, message, ...(retrying ? { retrying: true } : {}) };
  };

  if (!epRow) return fail('Episode no longer exists');
  const episode = mapEpisode(epRow);
  if (!omnipostEnabled(social)) return fail('Omnipost publishing is paused in Social Media settings', true);

  const client = deps.client !== undefined ? deps.client : await getOmnipostClient(env, social);
  if (!client) return fail('Omnipost is not configured');
  if (!post.omnipost_account_id) return fail('No Omnipost account is assigned to this post');

  const platform = canonicalPlatform(post.platform);
  const cp = copyPodcast(podcast);
  const ce = copyEpisode(episode);
  const text = (post.text || '').trim() || fallbackSocialText(ce, cp, platform);
  const requiresArtwork = platform === 'instagram';
  let image: { bytes: Uint8Array; mime: string } | null = null;
  if (post.include_artwork || requiresArtwork) {
    image = await (deps.artwork ?? ((e, p) => prepareArtwork(env, e, p)))(episode, podcast);
  }
  if (requiresArtwork && !image) return fail('Instagram requires episode or podcast artwork');

  const firstReply = platform === 'bluesky' ? (post.comment_text || '').trim() || blueskyComment(episodeUrl(ce, cp)) : '';
  const installationId = omnipostSettings(social).installation_id;
  if (!installationId) return fail('Omnipost installation ID is missing');
  const attempt = post.publish_attempt || 1;
  const idempotencyKey = `podkit:${installationId}:${post.id}:${attempt}`;

  let result;
  try {
    result = await client.publish({
      content: text,
      accountId: post.omnipost_account_id,
      idempotencyKey,
      title: `Episode: ${episode.title}`,
      image: image ? { bytes: image.bytes, mime: image.mime } : null,
      altText: image ? `Artwork for ${episode.title}` : '',
      firstReply,
    });
  } catch (err) {
    if (err instanceof OmnipostTransportError) return fail(`Omnipost outcome unknown; retrying safely: ${err.message}`, true);
    if (err instanceof OmnipostApiError) {
      if (err.statusCode === null || err.statusCode >= 500) return fail(`Omnipost outcome unknown; retrying safely: ${err.message}`, true);
      return fail(err.message);
    }
    throw err;
  }

  const base: Partial<PostState> = {
    omnipost_post_id: result.postId,
    first_reply_status: result.firstReplyStatus,
    first_reply_url: result.firstReplyUrl,
  };
  if (result.published) {
    await savePostState(db, post.id, {
      ...base,
      status: 'posted',
      posted_at: nowIso(),
      post_url: result.platformUrl,
      error: result.firstReplyError.slice(0, 1000),
    });
    return { success: true, url: result.platformUrl, warning: result.firstReplyError };
  }
  if (result.platformStatus === 'failed') {
    const message = (result.platformError || 'Omnipost publishing failed').slice(0, 1000);
    await savePostState(db, post.id, { ...base, status: 'failed', error: message });
    return { success: false, message };
  }
  const message = `Omnipost returned platform status ${result.platformStatus || 'unknown'}`;
  await savePostState(db, post.id, { ...base, status: 'scheduled', error: message });
  return { success: false, message, retrying: true };
}

export async function getPost(db: D1Database, id: number): Promise<SocialPostRow | null> {
  return first<SocialPostRow>(db, 'SELECT * FROM social_posts WHERE id = ?', id);
}

/** Atomically claim and publish one row. Returns true when it ended up posted. */
export async function processSocialPost(env: Env, postId: number, opts: { requireEpisodeLive?: boolean; deps?: SendDeps } = {}): Promise<boolean> {
  const db = env.DB;
  const requireLive = opts.requireEpisodeLive ?? true;
  const claim = await run(
    db,
    `UPDATE social_posts SET status = 'publishing', error = '', updated_at = ? WHERE id = ? AND status = 'scheduled'`,
    nowIso(),
    postId,
  );
  if (!claim.meta.changes) return false;
  try {
    const post = await getPost(db, postId);
    if (!post) return false;
    const epRow = await first<Record<string, unknown>>(db, 'SELECT * FROM episodes WHERE id = ?', post.episode_id);
    if (!epRow) {
      await savePostState(db, postId, { status: 'failed', error: 'Episode no longer exists' });
      return false;
    }
    if (requireLive && !isPublished(mapEpisode(epRow))) {
      await savePostState(db, postId, { status: 'scheduled', error: '' });
      return false;
    }
    const res = await sendPost(env, post, opts.deps);
    if (!res.success && !res.retrying) {
      await logEvent(db, 'social', `${PLATFORM_NAMES[post.platform] ?? post.platform} post ${postId} failed: ${res.message}`, {
        level: 'warn',
        data: { postId, episodeId: post.episode_id },
      });
    }
    return res.success;
  } catch (err) {
    // The provider may have accepted the request before a local failure: requeue with the
    // same attempt so the idempotency key is reused.
    await run(
      db,
      `UPDATE social_posts SET status = 'scheduled', error = ?, updated_at = ? WHERE id = ? AND status = 'publishing'`,
      'Publishing outcome unknown; retrying safely',
      nowIso(),
      postId,
    );
    console.error(JSON.stringify({ source: 'social', message: 'publish worker error', postId, error: String(err) }));
    return false;
  }
}

// ---------------------------------------------------------------------------
// Progress for the composer
// ---------------------------------------------------------------------------

export interface ProgressItem {
  id: number;
  platform: string;
  platform_name: string;
  status: string;
  detail: string;
  url: string;
  error: string;
}

export function socialPublishProgress(posts: Pick<SocialPostRow, 'id' | 'platform' | 'status' | 'error' | 'post_url'>[]) {
  const terminal = new Set(['posted', 'failed', 'cancelled']);
  const items: ProgressItem[] = posts.map((p) => {
    let detail: string;
    if (p.status === 'scheduled') detail = p.error ? 'Retry queued' : 'Waiting to publish';
    else if (p.status === 'publishing') detail = 'Publishing now';
    else if (p.status === 'posted') detail = p.error ? 'Posted with a reply warning' : 'Posted';
    else if (p.status === 'failed') detail = p.error || 'Publishing failed';
    else detail = p.status.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
    return {
      id: p.id,
      platform: p.platform,
      platform_name: PLATFORM_NAMES[p.platform] ?? p.platform,
      status: p.status,
      detail,
      url: p.post_url || '',
      error: (p.error || '').slice(0, 500),
    };
  });
  const completed = items.filter((i) => terminal.has(i.status)).length;
  return {
    complete: completed === items.length,
    completed,
    total: items.length,
    failed: items.filter((i) => i.status === 'failed').length,
    warnings: items.filter((i) => i.status === 'posted' && !!i.error).length,
    posts: items,
  };
}

// ---------------------------------------------------------------------------
// Due posts (cron)
// ---------------------------------------------------------------------------

export const STALE_CLAIM_MINUTES = 10;

/** Requeue rows stuck in 'publishing' (a worker stopped mid-send) with the same attempt. */
export async function recoverStaleClaims(db: D1Database, now = new Date()): Promise<number> {
  const before = toIso(new Date(now.getTime() - STALE_CLAIM_MINUTES * 60_000));
  const r = await run(
    db,
    `UPDATE social_posts SET status = 'scheduled', error = 'Recovered an interrupted publishing attempt', updated_at = ?
      WHERE status = 'publishing' AND updated_at <= ?`,
    toIso(now),
    before,
  );
  return r.meta.changes ?? 0;
}

/** Scheduled rows whose time has come and whose episode is live (or gone, so they can fail). */
export async function dueSocialPostIds(db: D1Database, now = new Date(), limit = 25): Promise<number[]> {
  const iso = toIso(now);
  const rows = await all<{ id: number }>(
    db,
    `SELECT sp.id FROM social_posts sp LEFT JOIN episodes e ON e.id = sp.episode_id
      WHERE sp.status = 'scheduled' AND sp.scheduled_at IS NOT NULL AND sp.scheduled_at <= ?
        AND (e.id IS NULL OR e.status = 'published' OR (e.status = 'scheduled' AND e.published_at <= ?))
      ORDER BY sp.scheduled_at, sp.id LIMIT ?`,
    iso,
    iso,
    limit,
  );
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------
// Back-catalogue autopilot
// ---------------------------------------------------------------------------

/** Post late up to this after a missed slot; beyond it the week is skipped. */
export const BACKFILL_GRACE_MS = 3 * 3600_000;
/** Episodes newer than this aren't back catalogue yet. */
export const BACKFILL_MIN_AGE_DAYS = 30;
/** A new episode published within this window before the slot stands the autopilot down. */
export const BACKFILL_STANDDOWN_DAYS = 7;
/** A manual post scheduled within this of the slot stands it down too. */
export const BACKFILL_MANUAL_WINDOW_MS = 2 * 3600_000;

/**
 * The episode the autopilot should feature next: the oldest live episode it has never
 * featured; once every episode has had a turn, the least recently featured.
 */
export async function pickBackfillEpisode(db: D1Database, now = new Date()): Promise<Episode | null> {
  const cutoff = new Date(now.getTime() - BACKFILL_MIN_AGE_DAYS * 86400_000);
  const nowS = toIso(now);
  const rows = await all<Record<string, unknown>>(
    db,
    `SELECT * FROM episodes WHERE status IN ('published', 'scheduled') AND published_at IS NOT NULL ORDER BY published_at ASC, id ASC`,
  );
  const episodes = rows
    .map(mapEpisode)
    .filter((e) => isPublished(e, nowS) && (parseUtc(e.published_at)?.getTime() ?? Infinity) <= cutoff.getTime());
  if (!episodes.length) return null;
  const featuredRows = await all<{ episode_id: number; last: string | null }>(
    db,
    `SELECT episode_id, MAX(COALESCE(posted_at, created_at)) AS last FROM social_posts
      WHERE source = 'backfill' AND status = 'posted' GROUP BY episode_id`,
  );
  const featured = new Map<number, number>();
  for (const r of featuredRows) featured.set(r.episode_id, parseUtc(r.last)?.getTime() ?? 0);
  const never = episodes.find((e) => !featured.has(e.id));
  if (never) return never;
  return episodes.reduce((best, e) => ((featured.get(e.id) ?? 0) < (featured.get(best.id) ?? 0) ? e : best));
}

/**
 * Whether the autopilot should fill a slot now. Returns the slot (UTC) or a reason it won't.
 * Pure reads only; the caller claims the slot.
 */
export async function backfillSlotDue(
  db: D1Database,
  social: SocialSettings,
  tz: string,
  now = new Date(),
): Promise<{ slot: Date } | { skip: string }> {
  if (!social.backfill_enabled) return { skip: 'disabled' };
  if (!enabledPlatforms(social).length) return { skip: 'no platforms' };
  const upcoming = nextDefaultSlot(social, tz, now);
  const slot = upcoming.getTime() <= now.getTime() ? upcoming : previousWeekSlot(upcoming, tz);
  if (!(slot.getTime() <= now.getTime() && now.getTime() <= slot.getTime() + BACKFILL_GRACE_MS)) return { skip: 'not in slot window' };
  const slotIso = toIso(slot);
  if (await first(db, `SELECT 1 FROM social_posts WHERE source = 'backfill' AND scheduled_at = ? LIMIT 1`, slotIso)) {
    return { skip: 'slot already handled' };
  }
  const fresh = await first(
    db,
    `SELECT 1 FROM episodes WHERE status IN ('published', 'scheduled') AND published_at IS NOT NULL
       AND published_at > ? AND published_at <= ? LIMIT 1`,
    toIso(new Date(slot.getTime() - BACKFILL_STANDDOWN_DAYS * 86400_000)),
    toIso(new Date(slot.getTime() + 86400_000)),
  );
  if (fresh) return { skip: 'new episode this week' };
  const nearby = await first(
    db,
    `SELECT 1 FROM social_posts WHERE status IN ('scheduled', 'posted') AND scheduled_at IS NOT NULL
       AND scheduled_at >= ? AND scheduled_at <= ? LIMIT 1`,
    toIso(new Date(slot.getTime() - BACKFILL_MANUAL_WINDOW_MS)),
    toIso(new Date(slot.getTime() + BACKFILL_MANUAL_WINDOW_MS)),
  );
  if (nearby) return { skip: 'manual post near the slot' };
  return { slot };
}

/**
 * Create the autopilot rows for `slot` (one per enabled platform). Runs unattended, so
 * flagged or failed AI copy never goes out: it falls back to the plain archive template.
 * Returns the new row ids and their notes; sending is left to the caller.
 */
export async function createBackfillPosts(
  env: Env,
  slotIso: string,
  ai: SocialAi | null,
  now = new Date(),
): Promise<{ postIds: number[]; notes: Record<number, string>; episodeId: number | null }> {
  const db = env.DB;
  if (await first(db, `SELECT 1 FROM social_posts WHERE source = 'backfill' AND scheduled_at = ? LIMIT 1`, slotIso)) {
    return { postIds: [], notes: {}, episodeId: null };
  }
  const social = await getSocialSettings(db);
  const platforms = enabledPlatforms(social);
  if (!platforms.length) return { postIds: [], notes: {}, episodeId: null };
  const episode = await pickBackfillEpisode(db, now);
  if (!episode) return { postIds: [], notes: {}, episodeId: null };
  const podcast = await getPodcast(db);
  const cp = copyPodcast(podcast);
  const ce = copyEpisode(episode);
  await logEvent(db, 'social', `Back-catalogue slot ${slotIso}: featuring "${episode.title}"`, { data: { episodeId: episode.id } });
  const bundle = await generateSocialBundle(ai, ce, cp, platforms, { archive: true, db, now });

  const postIds: number[] = [];
  const notes: Record<number, string> = {};
  for (const platform of platforms) {
    const draft = bundle.success ? bundle.drafts[platform] : undefined;
    let text: string;
    let comment: string;
    let note = '';
    if (draft && !draft.warning) {
      text = draft.text;
      comment = draft.comment ?? '';
    } else {
      text = fallbackSocialText(ce, cp, platform, { archive: true });
      comment = platform === 'bluesky' ? blueskyComment(episodeUrl(ce, cp)) : '';
      note = ('Used the safe template: ' + (draft?.warning || (!bundle.success ? bundle.message : '') || 'unknown reason')).slice(0, 300);
    }
    const t = postTargetFields(social, platform);
    const r = await run(
      db,
      `INSERT INTO social_posts (episode_id, platform, text, comment_text, include_artwork, status, scheduled_at, source,
         publisher, omnipost_account_id, omnipost_account_name, publish_attempt, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 'scheduled', ?, 'backfill', ?, ?, ?, ?, ?, ?)`,
      episode.id,
      platform,
      text,
      comment,
      slotIso,
      t.publisher,
      t.omnipost_account_id,
      t.omnipost_account_name,
      t.publish_attempt,
      nowIso(),
      nowIso(),
    );
    const id = Number(r.meta.last_row_id);
    postIds.push(id);
    if (note) notes[id] = note;
  }
  return { postIds, notes, episodeId: episode.id };
}

/** Attach the autopilot's note to a row unless publishing already recorded an error. */
export async function applyBackfillNote(db: D1Database, id: number, note: string): Promise<void> {
  await run(db, `UPDATE social_posts SET error = ? WHERE id = ? AND error = ''`, note, id);
}

export async function getBackfillState(db: D1Database): Promise<{ last_slot?: string; job_id?: string }> {
  return getSetting(db, BACKFILL_STATE_KEY, {});
}

export async function setBackfillState(db: D1Database, state: { last_slot?: string; job_id?: string }): Promise<void> {
  await setSetting(db, BACKFILL_STATE_KEY, state);
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

/** Store generated drafts as one 'draft' row per platform (reusing the latest draft row). */
export async function saveDrafts(db: D1Database, social: SocialSettings, episodeId: number, drafts: Record<string, { text: string; comment?: string }>): Promise<void> {
  for (const [platform, d] of Object.entries(drafts)) {
    const existing = await first<{ id: number }>(
      db,
      `SELECT id FROM social_posts WHERE episode_id = ? AND platform = ? AND status = 'draft' ORDER BY id DESC LIMIT 1`,
      episodeId,
      platform,
    );
    if (existing) {
      await run(db, 'UPDATE social_posts SET text = ?, comment_text = ?, updated_at = ? WHERE id = ?', d.text, d.comment ?? '', nowIso(), existing.id);
    } else {
      const t = postTargetFields(social, platform);
      await run(
        db,
        `INSERT INTO social_posts (episode_id, platform, text, comment_text, status, publisher, omnipost_account_id,
           omnipost_account_name, publish_attempt, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
        episodeId,
        platform,
        d.text,
        d.comment ?? '',
        t.publisher,
        t.omnipost_account_id,
        t.omnipost_account_name,
        t.publish_attempt,
        nowIso(),
        nowIso(),
      );
    }
  }
}

/** Refresh a row's state from Omnipost (for rows Omnipost knows about). */
export async function refreshPostFromOmnipost(env: Env, post: SocialPostRow, client?: OmnipostClient | null): Promise<SocialPostRow> {
  if (!post.omnipost_post_id) return post;
  const social = await getSocialSettings(env.DB);
  const c = client !== undefined ? client : await getOmnipostClient(env, social);
  if (!c) throw new Error('Omnipost is not configured');
  const remote = await c.getPost(post.omnipost_post_id);
  const targets = (Array.isArray(remote.platforms) ? remote.platforms : []) as Record<string, unknown>[];
  const target = targets.find((t) => t.accountId === post.omnipost_account_id);
  if (!target) return post;
  const status = String(target.status ?? '');
  const reply = (target.firstReply ?? {}) as Record<string, unknown>;
  const patch: Partial<PostState> = {
    first_reply_status: String(reply.status ?? ''),
    first_reply_url: String(reply.platformUrl ?? ''),
  };
  if (status === 'published') {
    patch.status = 'posted';
    patch.post_url = String(target.platformUrl ?? '') || post.post_url;
    patch.posted_at = post.posted_at ?? nowIso();
    patch.error = String(reply.error ?? '').slice(0, 1000);
  } else if (status === 'failed' && post.status !== 'posted') {
    patch.status = 'failed';
    patch.error = String(target.error ?? 'Omnipost publishing failed').slice(0, 1000);
  }
  await savePostState(env.DB, post.id, patch);
  return (await getPost(env.DB, post.id)) ?? post;
}
