/**
 * YouTube channel analytics (port of youtube_service.py).
 *
 * Connects a channel with Google OAuth (read-only scopes), keeps the channel's uploads in
 * `youtube_videos` mapped to episodes, and imports each mapped video's daily views into
 * `downloads` as source = 'youtube' rows (see rows.ts), so YouTube counts as a client next to
 * Spotify, Apple and the rest in every chart and total.
 *
 * Settings live in the `youtube` settings document:
 *   enabled, client_id, client_secret_enc, refresh_token_enc, channel_id, channel_title,
 *   last_sync_at, last_sync_result, last_error, last_error_at, last_auth_check_at,
 *   auth_lost_at, row_format
 *
 * YouTube API policy obligations (the /yt-privacy page describes these):
 *  - Disconnecting revokes the token and deletes all stored YouTube data at once.
 *  - If access is revoked at Google, refreshes fail with invalid_grant; stored data is deleted
 *    AUTH_LOST_PURGE_DAYS after that is first seen.
 *  - Authorisation is re-checked and video details refreshed at least daily, even while view
 *    importing is switched off.
 */
import { all, first, run } from '../../lib/db';
import { getSetting, openSecret, setSetting } from '../../lib/settings';
import { getPodcast } from '../../lib/podcast';
import { nowIso, parseUtc, toIso, zonedParts, zonedToUtc } from '../../lib/time';
import { countryName } from '../../stats/countries';
import { MIN_AUTO_MATCH_SECONDS, bestEpisodeMatch, parseIsoDuration } from './match';
import { bucketViewRows, buildViewRows } from './rows';

export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const DATA_API = 'https://www.googleapis.com/youtube/v3';
export const ANALYTICS_API = 'https://youtubeanalytics.googleapis.com/v2/reports';
export const SCOPES = ['https://www.googleapis.com/auth/youtube.readonly', 'https://www.googleapis.com/auth/yt-analytics.readonly'];

export const SETTINGS_KEY = 'youtube';
/** Re-import this many trailing days on every sync: YouTube revises recent figures. */
export const RESYNC_DAYS = 14;
export const SYNC_INTERVAL_HOURS = 6;
/** With view importing off, still confirm access and refresh video details this often. */
export const AUTH_CHECK_INTERVAL_HOURS = 24;
/** Delete stored YouTube data this long after Google access is found revoked. */
export const AUTH_LOST_PURGE_DAYS = 25;
/** Bump when the row layout changes; the next sync then re-imports every video's history. */
export const ROW_FORMAT = 2;
export const CALLBACK_PATH = '/admin/youtube/oauth/callback';

export const DEVICE_TYPES: Record<string, string> = {
  MOBILE: 'Mobile',
  DESKTOP: 'Computer',
  TABLET: 'Tablet',
  TV: 'Smart TV',
  GAME_CONSOLE: 'Game Console',
};

export class YouTubeError extends Error {}
export const AUTH_LOST_MESSAGE = 'Google access was revoked or expired. Reconnect the channel.';
/** Google refused the refresh token: access was revoked or expired. */
export class YouTubeAuthError extends YouTubeError {
  constructor() {
    super(AUTH_LOST_MESSAGE);
  }
}
export function isAuthLostError(err: unknown): boolean {
  return err instanceof YouTubeAuthError || String(err instanceof Error ? err.message : err).includes(AUTH_LOST_MESSAGE);
}

export interface YouTubeSettings {
  enabled?: boolean;
  client_id?: string;
  client_secret_enc?: unknown;
  refresh_token_enc?: unknown;
  channel_id?: string;
  channel_title?: string;
  last_sync_at?: string;
  last_sync_result?: string;
  last_error?: string;
  last_error_at?: string;
  last_auth_check_at?: string;
  auth_lost_at?: string;
  row_format?: number;
  [k: string]: unknown;
}

export async function getYouTubeSettings(db: D1Database): Promise<YouTubeSettings> {
  const s = await getSetting<YouTubeSettings>(db, SETTINGS_KEY, {});
  return s && typeof s === 'object' ? { ...s } : {};
}

export async function saveYouTubeSettings(db: D1Database, s: YouTubeSettings): Promise<void> {
  await setSetting(db, SETTINGS_KEY, s);
}

/** Read-modify-write a few fields (other fields keep whatever is stored now). */
export async function patchYouTubeSettings(db: D1Database, patch: Partial<YouTubeSettings>, remove: string[] = []): Promise<YouTubeSettings> {
  const s = await getYouTubeSettings(db);
  Object.assign(s, patch);
  for (const k of remove) delete s[k];
  await saveYouTubeSettings(db, s);
  return s;
}

export function isConnected(s: YouTubeSettings): boolean {
  return !!(s.client_id && s.client_secret_enc && s.refresh_token_enc);
}

export function isEnabled(s: YouTubeSettings): boolean {
  return !!s.enabled && isConnected(s);
}

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

export function buildAuthUrl(clientId: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent', // always return a refresh token
    include_granted_scopes: 'true',
    state,
  });
  return `${AUTH_URL}?${q}`;
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const d = await res.json();
    return d && typeof d === 'object' ? (d as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Swap an authorisation code for tokens. Returns the refresh token. */
export async function exchangeCode(env: Env, s: YouTubeSettings, code: string, redirectUri: string): Promise<string> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: s.client_id ?? '',
      client_secret: (await openSecret(env, s.client_secret_enc)) ?? '',
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await readJson(res);
  if (res.status !== 200 || !data.access_token) {
    throw new YouTubeError(String(data.error_description || data.error || `HTTP ${res.status}`));
  }
  if (!data.refresh_token) {
    throw new YouTubeError('Google did not return a refresh token. Remove PodKit from your Google account permissions and connect again.');
  }
  return String(data.refresh_token);
}

export async function revokeToken(env: Env, s: YouTubeSettings): Promise<void> {
  const token = await openSecret(env, s.refresh_token_enc);
  if (!token) return;
  try {
    await fetch(REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

export interface Upload {
  video_id: string;
  title: string;
  published_at: string | null;
  duration_seconds: number;
}

/** Minimal YouTube Data + Analytics API client using the stored refresh token. */
export class YouTubeClient {
  private accessToken: string | null = null;

  constructor(private env: Env, private s: YouTubeSettings) {}

  private async refresh(): Promise<void> {
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.s.client_id ?? '',
        client_secret: (await openSecret(this.env, this.s.client_secret_enc)) ?? '',
        refresh_token: (await openSecret(this.env, this.s.refresh_token_enc)) ?? '',
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = await readJson(res);
    if (res.status !== 200 || !data.access_token) {
      if (data.error === 'invalid_grant') throw new YouTubeAuthError();
      throw new YouTubeError(String(data.error_description || data.error || `HTTP ${res.status}`));
    }
    this.accessToken = String(data.access_token);
  }

  async get(url: string, params: Record<string, string | number>): Promise<Record<string, unknown>> {
    if (!this.accessToken) await this.refresh();
    const u = new URL(url);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
    let res!: Response;
    for (let attempt = 0; attempt < 2; attempt++) {
      res = await fetch(u, { headers: { Authorization: `Bearer ${this.accessToken}` }, signal: AbortSignal.timeout(30_000) });
      if (res.status === 401 && attempt === 0) {
        await this.refresh();
        continue;
      }
      break;
    }
    const data = await readJson(res);
    if (res.status !== 200) {
      const err = data.error;
      const message = err && typeof err === 'object' ? (err as { message?: string }).message : err ? String(err) : '';
      throw new YouTubeError(message || `HTTP ${res.status}`);
    }
    return data;
  }

  async getChannel(): Promise<{ id: string; title: string; uploads_playlist: string }> {
    const data = await this.get(`${DATA_API}/channels`, { part: 'snippet,contentDetails', mine: 'true' });
    const items = (data.items as Record<string, any>[] | undefined) ?? [];
    if (!items.length) throw new YouTubeError('This Google account has no YouTube channel.');
    const ch = items[0];
    return { id: ch.id, title: ch.snippet?.title ?? '', uploads_playlist: ch.contentDetails.relatedPlaylists.uploads };
  }

  /** All uploads with title, publish time and length. */
  async listUploads(playlistId: string): Promise<Upload[]> {
    const videos: Upload[] = [];
    const seen = new Set<string>();
    let page: string | undefined;
    for (;;) {
      const params: Record<string, string | number> = { part: 'snippet,contentDetails', playlistId, maxResults: 50 };
      if (page) params.pageToken = page;
      const data = await this.get(`${DATA_API}/playlistItems`, params);
      for (const item of (data.items as Record<string, any>[] | undefined) ?? []) {
        const vid = item.contentDetails?.videoId;
        // Paging can return the same video twice.
        if (!vid || seen.has(vid)) continue;
        seen.add(vid);
        const published = item.contentDetails?.videoPublishedAt || item.snippet?.publishedAt;
        const d = parseUtc(published);
        videos.push({ video_id: vid, title: item.snippet?.title ?? '', published_at: d ? toIso(d) : null, duration_seconds: 0 });
      }
      page = data.nextPageToken as string | undefined;
      if (!page) break;
    }
    const byId = new Map(videos.map((v) => [v.video_id, v]));
    const ids = [...byId.keys()];
    for (let i = 0; i < ids.length; i += 50) {
      const data = await this.get(`${DATA_API}/videos`, { part: 'contentDetails', id: ids.slice(i, i + 50).join(',') });
      for (const item of (data.items as Record<string, any>[] | undefined) ?? []) {
        const v = byId.get(item.id);
        if (v) v.duration_seconds = parseIsoDuration(item.contentDetails?.duration ?? '');
      }
    }
    return videos;
  }

  async report(start: string, end: string, metrics: string, dimensions: string, filters: string, sort?: string): Promise<Record<string, unknown>[]> {
    const params: Record<string, string> = { ids: 'channel==MINE', startDate: start, endDate: end, metrics, dimensions, filters };
    if (sort) params.sort = sort;
    const data = await this.get(ANALYTICS_API, params);
    const cols = ((data.columnHeaders as { name: string }[] | undefined) ?? []).map((h) => h.name);
    return ((data.rows as unknown[][] | undefined) ?? []).map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
  }

  /** { 'YYYY-MM-DD': { device label: views } } */
  async dailyDeviceViews(videoId: string, start: string, end: string): Promise<Record<string, Record<string, number>>> {
    const out: Record<string, Record<string, number>> = {};
    for (const row of await this.report(start, end, 'views', 'day,deviceType', `video==${videoId}`, 'day')) {
      const views = Math.trunc(Number(row.views) || 0);
      if (views <= 0) continue;
      const d = String(row.day);
      const label = DEVICE_TYPES[String(row.deviceType)] ?? 'unknown';
      (out[d] ??= {})[label] = (out[d][label] ?? 0) + views;
    }
    return out;
  }

  /** { country code: views } for the whole window */
  async countryViews(videoId: string, start: string, end: string): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const row of await this.report(start, end, 'views', 'country', `video==${videoId}`, '-views')) {
      const views = Math.trunc(Number(row.views) || 0);
      if (views > 0 && row.country) out[String(row.country)] = views;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Video list and mapping
// ---------------------------------------------------------------------------

export interface VideoRow {
  video_id: string;
  title: string;
  published_at: string | null;
  duration_seconds: number;
  episode_id: number | null;
  match_source: string;
  synced_through: string | null;
  total_views: number;
  updated_at: string;
}

/** Upsert the channel's uploads and auto-match new ones. Returns counts. */
export async function refreshVideoList(db: D1Database, uploads: Upload[]) {
  const episodes = await all<{ id: number; title: string }>(db, `SELECT id, title FROM episodes WHERE status != 'archived'`);
  const existing = new Map((await all<VideoRow>(db, 'SELECT * FROM youtube_videos')).map((v) => [v.video_id, v]));
  const listed = new Set(uploads.map((u) => u.video_id));
  const stmts: D1PreparedStatement[] = [];
  let removed = 0;
  // Forget videos no longer on the channel; their imported views stay in stats.
  for (const vid of existing.keys()) {
    if (!listed.has(vid)) {
      stmts.push(db.prepare('DELETE FROM youtube_videos WHERE video_id = ?').bind(vid));
      removed++;
    }
  }
  let added = 0;
  let matched = 0;
  const now = nowIso();
  for (const u of uploads) {
    const cur = existing.get(u.video_id);
    if (!cur) added++;
    let episodeId = cur?.episode_id ?? null;
    let source = cur?.match_source ?? '';
    if (!source && u.duration_seconds >= MIN_AUTO_MATCH_SECONDS) {
      const ep = bestEpisodeMatch(u, episodes);
      if (ep) {
        episodeId = ep.id;
        source = 'auto';
        matched++;
      }
    }
    stmts.push(
      db
        .prepare(
          `INSERT INTO youtube_videos (video_id, title, published_at, duration_seconds, episode_id, match_source, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(video_id) DO UPDATE SET title = excluded.title, published_at = excluded.published_at,
             duration_seconds = excluded.duration_seconds, episode_id = excluded.episode_id,
             match_source = excluded.match_source, updated_at = excluded.updated_at`,
        )
        .bind(u.video_id, u.title, u.published_at, u.duration_seconds, episodeId, source, now),
    );
  }
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  return { videos: uploads.length, added, removed, auto_matched: matched };
}

/** Delete YouTube rows from `downloads` (one video, or all), in chunks. Returns views removed. */
export async function deleteYouTubeViews(db: D1Database, videoId?: string): Promise<number> {
  const where = videoId ? `source = 'youtube' AND filename = ?` : `source = 'youtube'`;
  const args = videoId ? [`youtube:${videoId}`] : [];
  const total = await first<{ n: number | null }>(db, `SELECT SUM(views) AS n FROM downloads WHERE ${where}`, ...args);
  for (let i = 0; i < 1000; i++) {
    const r = await run(db, `DELETE FROM downloads WHERE id IN (SELECT id FROM downloads WHERE ${where} LIMIT 5000)`, ...args);
    if (!r.meta.changes) break;
  }
  return total?.n ?? 0;
}

/** Change a video's mapping and move or drop its imported views to match. */
export async function setVideoEpisode(db: D1Database, videoId: string, episodeId: number | null, source: 'manual' | 'ignored' | '' = 'manual') {
  const video = await first<VideoRow>(db, 'SELECT * FROM youtube_videos WHERE video_id = ?', videoId);
  if (!video) return null;
  if (episodeId === null) {
    await run(
      db,
      `UPDATE youtube_videos SET episode_id = NULL, match_source = ?, synced_through = NULL, total_views = 0, updated_at = ? WHERE video_id = ?`,
      source === 'ignored' ? 'ignored' : '',
      nowIso(),
      videoId,
    );
    await deleteYouTubeViews(db, videoId);
  } else {
    const ep = await first<{ id: number; guid: string; slug: string }>(db, 'SELECT id, guid, slug FROM episodes WHERE id = ?', episodeId);
    if (!ep) throw new YouTubeError('Episode not found');
    const changed = video.episode_id !== ep.id;
    await run(db, 'UPDATE youtube_videos SET episode_id = ?, match_source = ?, updated_at = ? WHERE video_id = ?', ep.id, source || 'manual', nowIso(), videoId);
    if (changed) {
      await run(
        db,
        `UPDATE downloads SET episode_id = ?, episode_guid = ?, episode_slug = ? WHERE source = 'youtube' AND filename = ?`,
        ep.id,
        ep.guid,
        ep.slug,
        `youtube:${videoId}`,
      );
    }
  }
  return first<VideoRow>(db, 'SELECT * FROM youtube_videos WHERE video_id = ?', videoId);
}

/** Delete everything stored from the YouTube APIs: imported views and the video list. */
export async function purgeYouTubeData(db: D1Database): Promise<number> {
  const removed = await deleteYouTubeViews(db);
  await run(db, 'DELETE FROM youtube_videos');
  return removed;
}

// ---------------------------------------------------------------------------
// Importing views
// ---------------------------------------------------------------------------

function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Write one video's rows for [start, end], replacing what was there. Returns views written. */
export async function replaceYouTubeViews(
  db: D1Database,
  video: Pick<VideoRow, 'video_id'>,
  episode: { id: number; guid: string; slug: string },
  start: string,
  end: string,
  dailyDevices: Record<string, Record<string, number>>,
  countryWeights: Record<string, number>,
  tz: string,
): Promise<number> {
  const filename = `youtube:${video.video_id}`;
  const buckets = bucketViewRows(buildViewRows(dailyDevices, countryWeights, video.video_id));
  const stmts: D1PreparedStatement[] = [
    db.prepare(`DELETE FROM downloads WHERE source = 'youtube' AND filename = ? AND date >= ? AND date <= ?`).bind(filename, start, end),
  ];
  let views = 0;
  for (const b of buckets) {
    const s = b.seconds;
    const local = `${b.date}T${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
    const code = b.country_code ?? '';
    views += b.views;
    stmts.push(
      db
        .prepare(
          // YouTube rows have no IP address; they share the listener 'youtube' (see stats/privacy.ts).
          `INSERT INTO downloads (ts, date, hour, episode_id, episode_guid, episode_slug, filename, ip, listener, country_code, country_name,
             user_agent, platform, device_type, device_name, is_unique, source, views)
           VALUES (?, ?, ?, ?, ?, ?, ?, '', 'youtube', ?, ?, 'YouTube', 'youtube', ?, 'YouTube', 1, 'youtube', ?)`,
        )
        .bind(toIso(zonedToUtc(local, tz)), b.date, b.hour, episode.id, episode.guid, episode.slug, filename, code, code ? countryName(code) : '', b.device_type, b.views),
    );
  }
  // D1 runs a batch as one transaction: readers never see a half-replaced window.
  if (stmts.length <= 500) {
    await db.batch(stmts);
  } else {
    for (let i = 0; i < stmts.length; i += 500) await db.batch(stmts.slice(i, i + 500));
  }
  return views;
}

/** Import one video's views. Returns views written in the re-imported window. */
export async function syncVideo(
  db: D1Database,
  client: YouTubeClient,
  video: VideoRow,
  episode: { id: number; guid: string; slug: string },
  tz: string,
  today: string,
): Promise<number> {
  const end = addDays(today, -1); // today's figures are incomplete
  const firstDay = video.published_at ? video.published_at.slice(0, 10) : addDays(end, -365);
  let start = firstDay;
  if (video.synced_through) {
    const resync = addDays(video.synced_through, -RESYNC_DAYS);
    start = resync > firstDay ? resync : firstDay;
  }
  if (start > end) return 0;
  const daily = await client.dailyDeviceViews(video.video_id, start, end);
  const countries = Object.keys(daily).length ? await client.countryViews(video.video_id, start, end) : {};
  const n = await replaceYouTubeViews(db, video, episode, start, end, daily, countries, tz);
  await run(db, 'UPDATE youtube_videos SET synced_through = ?, updated_at = ? WHERE video_id = ?', end, nowIso(), video.video_id);
  return n;
}

/** Imported views per video id. */
export async function youTubeViewTotals(db: D1Database): Promise<Map<string, number>> {
  const rows = await all<{ filename: string; n: number }>(
    db,
    `SELECT filename, SUM(views) AS n FROM downloads WHERE source = 'youtube' GROUP BY filename`,
  );
  return new Map(rows.filter((r) => r.filename?.includes(':')).map((r) => [r.filename.split(':', 2)[1], r.n]));
}

/** "Today" for YouTube purposes: the show-zone date (the old app used the server's local date). */
export function syncToday(tz: string, now = new Date()): string {
  return zonedParts(now, tz).date;
}

export async function showTimezone(db: D1Database): Promise<string> {
  return (await getPodcast(db)).timezone || 'Europe/London';
}

/** Refresh the channel and video list, recording a successful auth check. */
export async function refreshChannel(env: Env) {
  const db = env.DB;
  const s = await getYouTubeSettings(db);
  if (!isConnected(s)) throw new YouTubeError('YouTube is not connected');
  const client = new YouTubeClient(env, s);
  const channel = await client.getChannel();
  const listed = await refreshVideoList(db, await client.listUploads(channel.uploads_playlist));
  await patchYouTubeSettings(db, { channel_id: channel.id, channel_title: channel.title, last_auth_check_at: nowIso(), last_error: '' }, ['auth_lost_at']);
  return { channel: { id: channel.id, title: channel.title }, ...listed };
}

/**
 * Decide which mapped videos to import and reset `synced_through` where the full history is
 * needed (a full re-import, a row layout change, or rows that went missing).
 */
export async function planSync(db: D1Database, forceFull: boolean): Promise<string[]> {
  const s = await getYouTubeSettings(db);
  const relayout = s.row_format !== ROW_FORMAT;
  const videos = await all<VideoRow & { guid: string | null }>(
    db,
    `SELECT v.*, e.guid FROM youtube_videos v JOIN episodes e ON e.id = v.episode_id WHERE v.episode_id IS NOT NULL ORDER BY v.published_at`,
  );
  const imported = await youTubeViewTotals(db);
  const ids: string[] = [];
  for (const v of videos) {
    if (!v.guid) continue;
    if (forceFull || relayout || (v.total_views && !imported.get(v.video_id))) {
      await run(db, 'UPDATE youtube_videos SET synced_through = NULL WHERE video_id = ?', v.video_id);
    }
    ids.push(v.video_id);
  }
  return ids;
}

/** Import a batch of videos with one access token. Returns views written. */
export async function syncVideos(env: Env, videoIds: string[], today?: string): Promise<{ videos: number; views: number }> {
  const db = env.DB;
  const s = await getYouTubeSettings(db);
  if (!isConnected(s)) throw new YouTubeError('YouTube is not connected');
  const tz = await showTimezone(db);
  const day = today ?? syncToday(tz);
  const client = new YouTubeClient(env, s);
  let views = 0;
  let videos = 0;
  for (const id of videoIds) {
    const v = await first<VideoRow & { guid: string | null; slug: string | null }>(
      db,
      `SELECT v.*, e.guid, e.slug FROM youtube_videos v JOIN episodes e ON e.id = v.episode_id WHERE v.video_id = ?`,
      id,
    );
    if (!v || !v.guid || v.episode_id === null) continue;
    views += await syncVideo(db, client, v, { id: v.episode_id, guid: v.guid, slug: v.slug ?? '' }, tz, day);
    videos++;
  }
  return { videos, views };
}

/** Update every video's total and record the sync result. */
export async function finishSync(db: D1Database, listed: { videos: number; added: number; removed: number; auto_matched: number }, synced: number, views: number, channelTitle: string) {
  const totals = await youTubeViewTotals(db);
  const videos = await all<{ video_id: string }>(db, 'SELECT video_id FROM youtube_videos');
  const stmts = videos.map((v) => db.prepare('UPDATE youtube_videos SET total_views = ? WHERE video_id = ?').bind(totals.get(v.video_id) ?? 0, v.video_id));
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  const message = `Synced ${synced} video(s), ${views} view(s) in the re-imported window`;
  await patchYouTubeSettings(db, { last_sync_at: nowIso(), last_sync_result: message, row_format: ROW_FORMAT });
  return { success: true, message, channel: channelTitle, ...listed, synced_videos: synced, rows_written: views };
}

/** Record a failed sync (and the first time Google access was found missing). */
export async function recordSyncError(db: D1Database, message: string, authLost: boolean): Promise<void> {
  const s = await getYouTubeSettings(db);
  s.last_error = message;
  s.last_error_at = nowIso();
  if (authLost && !s.auth_lost_at) s.auth_lost_at = s.last_error_at;
  await saveYouTubeSettings(db, s);
}

// ---------------------------------------------------------------------------
// Scheduling decisions
// ---------------------------------------------------------------------------

export function olderThan(iso: string | undefined | null, ms: number, now: Date): boolean {
  const d = parseUtc(iso ?? null);
  if (!d) return true;
  return now.getTime() - d.getTime() >= ms;
}

export function syncDue(s: YouTubeSettings, now = new Date()): boolean {
  return olderThan(s.last_sync_at, SYNC_INTERVAL_HOURS * 3600_000, now);
}

export type CronDecision = { action: 'none'; reason: string } | { action: 'purge' } | { action: 'sync'; importViews: boolean };

/** What the hourly tick should do (pure). */
export function cronDecision(s: YouTubeSettings, now = new Date()): CronDecision {
  if (!isConnected(s)) return { action: 'none', reason: 'not connected' };
  if (s.auth_lost_at && olderThan(s.auth_lost_at, AUTH_LOST_PURGE_DAYS * 86400_000, now)) return { action: 'purge' };
  // Failed syncs record last_error_at; back off for the sync interval.
  if (s.last_error && !olderThan(s.last_error_at, SYNC_INTERVAL_HOURS * 3600_000, now)) return { action: 'none', reason: 'backing off after an error' };
  if (isEnabled(s)) return syncDue(s, now) ? { action: 'sync', importViews: true } : { action: 'none', reason: 'not due' };
  if (olderThan(s.last_auth_check_at, AUTH_CHECK_INTERVAL_HOURS * 3600_000, now)) return { action: 'sync', importViews: false };
  return { action: 'none', reason: 'auth checked recently' };
}

/** Delete stored data once Google access has been gone too long. */
export async function purgeAfterAuthLost(db: D1Database): Promise<number> {
  const s = await getYouTubeSettings(db);
  const lost = s.auth_lost_at ?? '';
  const removed = await purgeYouTubeData(db);
  delete s.refresh_token_enc;
  s.enabled = false;
  s.last_error =
    `Google access was revoked on or before ${lost.slice(0, 10)}, so stored YouTube data ` +
    `(${removed} imported views) was deleted. Reconnect to start again.`;
  await saveYouTubeSettings(db, s);
  return removed;
}

/** A youtube_sync job that is queued or running (and not abandoned). */
export async function syncJobInFlight(db: D1Database, now = new Date()): Promise<string | null> {
  const row = await first<{ id: string }>(
    db,
    `SELECT id FROM jobs WHERE type = 'youtube_sync' AND status IN ('queued', 'running') AND updated_at >= ? ORDER BY created_at DESC LIMIT 1`,
    toIso(new Date(now.getTime() - 2 * 3600_000)),
  );
  return row?.id ?? null;
}
