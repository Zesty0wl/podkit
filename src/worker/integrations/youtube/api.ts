/** /api/youtube (admin): settings, OAuth start, sync, video mapping and disconnect. */
import { Hono } from 'hono';
import type { AppEnv } from '../../types';
import { requireRole } from '../../lib/auth';
import { all } from '../../lib/db';
import { conflict, jsonBody, notFound } from '../../lib/http';
import { sealSecret } from '../../lib/settings';
import { getPodcast, publicOrigin } from '../../lib/podcast';
import { logEvent } from '../../lib/events';
import { startJob } from '../../jobs/queue';
import {
  AUTH_CHECK_INTERVAL_HOURS,
  AUTH_LOST_PURGE_DAYS,
  CALLBACK_PATH,
  RESYNC_DAYS,
  SYNC_INTERVAL_HOURS,
  buildAuthUrl,
  getYouTubeSettings,
  isConnected,
  purgeYouTubeData,
  revokeToken,
  saveYouTubeSettings,
  setVideoEpisode,
  syncJobInFlight,
  type VideoRow,
  type YouTubeSettings,
} from './service';
import { MIN_AUTO_MATCH_SECONDS } from './match';
import { signState } from './state';

export const youtubeApi = new Hono<AppEnv>();
youtubeApi.use('*', requireRole('admin'));

function publicSettings(s: YouTubeSettings) {
  return {
    enabled: !!s.enabled,
    client_id: s.client_id ?? '',
    has_secret: !!s.client_secret_enc,
    connected: isConnected(s),
    channel_id: s.channel_id ?? '',
    channel_title: s.channel_title ?? '',
    last_sync_at: s.last_sync_at ?? null,
    last_sync_result: s.last_sync_result ?? '',
    last_error: s.last_error ?? '',
    last_error_at: s.last_error_at ?? null,
    last_auth_check_at: s.last_auth_check_at ?? null,
    auth_lost_at: s.auth_lost_at ?? null,
  };
}

youtubeApi.get('/', async (c) => {
  const db = c.env.DB;
  const s = await getYouTubeSettings(db);
  const podcast = await getPodcast(db);
  const reqOrigin = new URL(c.req.url).origin;
  const origin = publicOrigin(podcast, c.req.url);
  const videos = await all<VideoRow>(db, 'SELECT * FROM youtube_videos ORDER BY published_at IS NULL, published_at DESC');
  const episodes = await all<{ id: number; title: string; published_at: string | null; status: string }>(
    db,
    'SELECT id, title, published_at, status FROM episodes ORDER BY published_at IS NULL, published_at DESC, id DESC',
  );
  const mapped = videos.filter((v) => v.episode_id);
  return c.json({
    settings: publicSettings(s),
    redirect_uri: `${reqOrigin}${CALLBACK_PATH}`,
    privacy_url: `${origin}/yt-privacy`,
    homepage_url: `${origin}/`,
    videos,
    episodes,
    mapped_count: mapped.length,
    imported_views: mapped.reduce((n, v) => n + (v.total_views || 0), 0),
    running_job_id: await syncJobInFlight(db),
    rules: {
      sync_interval_hours: SYNC_INTERVAL_HOURS,
      auth_check_hours: AUTH_CHECK_INTERVAL_HOURS,
      auth_lost_purge_days: AUTH_LOST_PURGE_DAYS,
      resync_days: RESYNC_DAYS,
      min_auto_match_seconds: MIN_AUTO_MATCH_SECONDS,
    },
  });
});

youtubeApi.put('/settings', async (c) => {
  const body = await jsonBody<{ client_id?: string; client_secret?: string; enabled?: boolean }>(c.req);
  const db = c.env.DB;
  const s = await getYouTubeSettings(db);
  const clientId = (body.client_id ?? '').trim();
  const secret = (body.client_secret ?? '').trim();
  if (clientId && clientId !== s.client_id) {
    // A different OAuth client invalidates the old refresh token.
    if (s.client_id) delete s.refresh_token_enc;
    s.client_id = clientId;
  }
  if (secret) s.client_secret_enc = await sealSecret(c.env, secret);
  s.enabled = !!body.enabled;
  await saveYouTubeSettings(db, s);
  const warning = s.enabled && !isConnected(s) ? 'Saved. Connect your YouTube channel to start importing views.' : '';
  return c.json({ settings: publicSettings(s), warning });
});

/** Start the Google consent flow. The browser navigates to the returned URL. */
youtubeApi.post('/connect', async (c) => {
  const s = await getYouTubeSettings(c.env.DB);
  if (!s.client_id || !s.client_secret_enc) conflict('Enter your Google OAuth client ID and secret first.');
  const state = await signState(c.env, c.var.user!.id);
  return c.json({ url: buildAuthUrl(s.client_id!, `${new URL(c.req.url).origin}${CALLBACK_PATH}`, state) });
});

youtubeApi.post('/sync', async (c) => {
  const body = await jsonBody<{ full?: boolean }>(c.req).catch(() => ({}) as { full?: boolean });
  const db = c.env.DB;
  if (!isConnected(await getYouTubeSettings(db))) conflict('YouTube is not connected');
  if (await syncJobInFlight(db)) conflict('A YouTube sync is already running');
  const jobId = await startJob(c.env, 'youtube_sync', { force_full: !!body.full }, {
    userId: c.var.user?.id,
    message: body.full ? 'Full YouTube re-import' : 'YouTube sync',
  });
  return c.json({ job_id: jobId }, 202);
});

youtubeApi.post('/videos/:videoId/map', async (c) => {
  const db = c.env.DB;
  const videoId = c.req.param('videoId');
  const body = await jsonBody<{ episode_id?: number | string | null }>(c.req);
  const choice = body.episode_id === null || body.episode_id === undefined ? 'none' : String(body.episode_id).trim();
  let video: VideoRow | null;
  if (choice === 'ignore') video = await setVideoEpisode(db, videoId, null, 'ignored');
  else if (choice === '' || choice === 'none') video = await setVideoEpisode(db, videoId, null, '');
  else {
    const id = Number(choice);
    if (!Number.isInteger(id) || id <= 0) notFound('Episode not found');
    try {
      video = await setVideoEpisode(db, videoId, id, 'manual');
    } catch {
      notFound('Episode not found');
    }
    if (video && !video.synced_through && !(await syncJobInFlight(db)) && isConnected(await getYouTubeSettings(db))) {
      await startJob(c.env, 'youtube_sync', {}, { userId: c.var.user?.id, message: 'YouTube sync for a newly mapped video' });
    }
  }
  if (!video) notFound('Video not found');
  return c.json({ success: true, episode_id: video.episode_id, match_source: video.match_source, video });
});

/**
 * Revoke Google access and delete all stored YouTube data. YouTube API policy requires
 * deletion within 7 days of revoking through the app, so nothing is kept.
 */
youtubeApi.post('/disconnect', async (c) => {
  const db = c.env.DB;
  const s = await getYouTubeSettings(db);
  await revokeToken(c.env, s);
  for (const k of ['refresh_token_enc', 'channel_id', 'channel_title', 'last_error', 'last_error_at', 'auth_lost_at', 'last_sync_at', 'last_sync_result', 'last_auth_check_at']) {
    delete s[k];
  }
  s.enabled = false;
  await saveYouTubeSettings(db, s);
  const removed = await purgeYouTubeData(db);
  await logEvent(db, 'youtube', `YouTube disconnected; ${removed} imported view(s) deleted`, { userId: c.var.user?.id });
  return c.json({ success: true, removed, message: `YouTube disconnected, Google access revoked and ${removed} imported view(s) deleted.`, settings: publicSettings(s) });
});
