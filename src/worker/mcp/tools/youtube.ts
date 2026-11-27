/** YouTube analytics tools: youtube_status (read), map_youtube_video and youtube_sync (admin). */
import { all, first } from '../../lib/db';
import { getSetting } from '../../lib/settings';
import { logEvent } from '../../lib/events';
import { startJob } from '../../jobs/queue';
import { resolveEpisode, type ToolContext } from '../context';
import { ToolError, type ToolDef } from '../registry';
import { EPISODE_REF } from './episodes';

/** YouTube view rows in `downloads` are tagged filename = 'youtube:<videoId>'. */
const videoFile = (videoId: string) => `youtube:${videoId}`;

function isConnected(yt: Record<string, unknown>): boolean {
  const has = (k: string) => !!yt[k] || !!yt[`${k}_enc`];
  return !!yt.client_id && has('client_secret') && has('refresh_token');
}

async function youtubeSettings(ctx: ToolContext) {
  return getSetting<Record<string, unknown>>(ctx.db, 'youtube', {});
}

export const youtubeReadTools: ToolDef[] = [
  {
    name: 'youtube_status',
    description: 'YouTube analytics integration: whether it is connected, the last sync, and each channel video with the episode its views count towards.',
    properties: { only_unmatched: { type: 'boolean', description: 'List only videos not counted towards an episode' } },
    handler: async (args, ctx) => {
      const yt = await youtubeSettings(ctx);
      const videos = await all<Record<string, unknown>>(
        ctx.db,
        `SELECT v.*, e.title AS episode_title FROM youtube_videos v LEFT JOIN episodes e ON e.id = v.episode_id
          ${args.only_unmatched ? 'WHERE v.episode_id IS NULL' : ''}
          ORDER BY v.published_at IS NULL, v.published_at DESC`,
      );
      return {
        enabled: !!yt.enabled,
        connected: isConnected(yt),
        channel: (yt.channel_title as string) ?? null,
        last_sync_at: (yt.last_sync_at as string) ?? null,
        last_sync_result: yt.last_sync_result ?? null,
        last_error: (yt.last_error as string) || null,
        videos: videos.map((v) => ({
          video_id: v.video_id,
          title: v.title,
          published_at: v.published_at,
          duration_seconds: v.duration_seconds,
          views_imported: Number(v.total_views) || 0,
          episode_id: v.episode_id,
          episode_title: v.episode_title ?? null,
          match_source: v.match_source || null,
        })),
      };
    },
  },
];

export const youtubeAdminTools: ToolDef[] = [
  {
    name: 'map_youtube_video',
    description: "Choose which episode a YouTube video's views count towards, or stop counting it. Its already-imported views move with it.",
    properties: {
      video_id: { type: 'string' },
      episode: { ...EPISODE_REF, type: ['integer', 'string', 'null'], description: 'Episode to count towards; omit or null to stop counting' },
      ignore: { type: 'boolean', description: 'With no episode: also stop future auto-matching' },
    },
    required: ['video_id'],
    access: 'admin',
    idempotent: true,
    handler: async (args, ctx) => {
      const videoId = String(args.video_id);
      const video = await first<{ video_id: string; episode_id: number | null; synced_through: string | null }>(
        ctx.db,
        'SELECT video_id, episode_id, synced_through FROM youtube_videos WHERE video_id = ?',
        videoId,
      );
      if (!video) throw new ToolError('Unknown video_id; call youtube_status to list channel videos');
      let episodeId: number | null = null;
      let source: string;
      if (args.episode !== undefined && args.episode !== null && args.episode !== '') {
        const ep = await resolveEpisode(ctx, args.episode);
        episodeId = ep.id;
        source = 'manual';
        const stmts = [ctx.db.prepare(`UPDATE youtube_videos SET episode_id = ?, match_source = 'manual', updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE video_id = ?`).bind(ep.id, videoId)];
        if (video.episode_id !== ep.id) {
          stmts.push(
            ctx.db
              .prepare(`UPDATE downloads SET episode_id = ?, episode_guid = ?, episode_slug = ? WHERE source = 'youtube' AND filename = ?`)
              .bind(ep.id, ep.guid, ep.slug, videoFile(videoId)),
          );
        }
        await ctx.db.batch(stmts);
      } else {
        source = args.ignore ? 'ignored' : '';
        await ctx.db.batch([
          ctx.db
            .prepare(`UPDATE youtube_videos SET episode_id = NULL, match_source = ?, synced_through = NULL, total_views = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE video_id = ?`)
            .bind(source, videoId),
          ctx.db.prepare(`DELETE FROM downloads WHERE source = 'youtube' AND filename = ?`).bind(videoFile(videoId)),
        ]);
      }
      await logEvent(ctx.db, 'youtube', `Video ${videoId} ${episodeId ? `mapped to episode ${episodeId}` : source === 'ignored' ? 'ignored' : 'unmapped'} over MCP`, { userId: ctx.user.id });
      const fresh = await first<{ synced_through: string | null }>(ctx.db, 'SELECT synced_through FROM youtube_videos WHERE video_id = ?', videoId);
      return {
        video_id: videoId,
        episode_id: episodeId,
        match_source: source || null,
        note: episodeId && !fresh?.synced_through ? 'Views for a newly mapped video are imported on the next sync (youtube_sync).' : null,
      };
    },
  },
  {
    name: 'youtube_sync',
    description:
      'Fetch the latest YouTube views now (normally automatic every few hours). Runs in the background and takes from a ' +
      'few seconds to a minute or two depending on the number of videos; call youtube_status afterwards for the result.',
    properties: { full: { type: 'boolean', description: "Re-import every mapped video's full history" } },
    access: 'admin',
    idempotent: true,
    openWorld: true,
    handler: async (args, ctx) => {
      const yt = await youtubeSettings(ctx);
      if (!isConnected(yt)) throw new ToolError('YouTube is not connected; connect a channel under Integrations > YouTube first');
      const running = await first<{ id: string; status: string }>(
        ctx.db,
        `SELECT id, status FROM jobs WHERE type = 'youtube_sync' AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1`,
      );
      if (running) return { job_id: running.id, status: running.status, note: 'A YouTube sync is already running.' };
      const jobId = await startJob(ctx.env, 'youtube_sync', { full: !!args.full }, { userId: ctx.user.id, message: 'Syncing YouTube views' });
      return { job_id: jobId, status: 'queued', note: 'Sync started. Call youtube_status in a minute for last_sync_at and last_sync_result.' };
    },
  },
];
