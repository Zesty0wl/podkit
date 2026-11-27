/**
 * fetch_audio job: download an episode's audio from a URL into R2, set its audio fields and apply
 * any publish request that was waiting for the audio (meta.publish_after_audio).
 *
 * params: { episode_id: number, url: string }
 * Start it with startFetchAudio() in api/core/episodes.ts (also used by the MCP server).
 */
import type { JobHandler } from '../jobs/types';
import { getEpisode } from '../lib/podcast';
import { attachAudio } from './episodes';
import { downloadAudio, type RemoteAudio } from './core/remote-audio';
import { first } from '../lib/db';

export const fetchAudioJob: JobHandler = async (ctx) => {
  const episodeId = Number(ctx.params.episode_id);
  const url = String(ctx.params.url ?? '');
  const tag = ctx.jobId.slice(0, 8);

  const audio = await ctx.step.do(
    'download audio',
    { retries: { limit: 2, delay: '30 seconds', backoff: 'exponential' }, timeout: '30 minutes' },
    async (): Promise<RemoteAudio> => {
      const ep = await getEpisode(ctx.env.DB, episodeId);
      if (!ep) throw new Error('Episode not found');
      await ctx.progress(0.02, 'Downloading audio');
      return downloadAudio(ctx.env, url, ep.slug, tag, async (fraction, bytes) => {
        const mb = (bytes / 1048576).toFixed(0);
        await ctx.progress(fraction === null ? 0.5 : 0.02 + fraction * 0.9, `Downloaded ${mb} MB`);
      });
    },
  );

  const result = await ctx.step.do('attach audio', async () => {
    await ctx.progress(0.95, 'Saving episode');
    const job = await first<{ user_id: number | null; status: string }>(ctx.env.DB, 'SELECT user_id, status FROM jobs WHERE id = ?', ctx.jobId);
    if (job?.status === 'cancelled') {
      await ctx.env.MEDIA.delete(audio.key);
      return { cancelled: true };
    }
    const ep = await attachAudio(ctx.env, episodeId, audio, job?.user_id ?? null);
    return {
      episode_id: ep.id,
      audio_key: ep.audio_key,
      audio_size: ep.audio_size,
      duration_seconds: ep.duration_seconds,
      status: ep.status,
      published_at: ep.published_at,
    };
  });
  return result;
};
