/**
 * `youtube_sync` job: refresh the channel and video list, then (unless import_views is false)
 * import every mapped video's views, ten videos per durable step.
 * Params: { force_full?: boolean, import_views?: boolean }
 */
import { NonRetryableError } from 'cloudflare:workflows';
import type { JobHandler } from '../../jobs/types';
import { logEvent } from '../../lib/events';
import { finishSync, isAuthLostError, planSync, recordSyncError, refreshChannel, showTimezone, syncToday, syncVideos } from './service';

const STEP = { retries: { limit: 2, delay: '20 seconds', backoff: 'exponential' } } as const;
const ONCE = { retries: { limit: 0, delay: 0 } } as const;
const BATCH = 10;

/** Auth failures won't fix themselves on retry. */
function rethrow(err: unknown): never {
  if (isAuthLostError(err)) throw new NonRetryableError(err instanceof Error ? err.message : String(err));
  throw err;
}

export const youtubeSyncJob: JobHandler = async (ctx) => {
  const { env, step } = ctx;
  const importViews = ctx.params.import_views !== false;
  const forceFull = ctx.params.force_full === true;
  try {
    const listed = await step.do('refresh channel and videos', STEP, async () => {
      await ctx.progress(0.05, 'Checking access and refreshing the video list');
      return refreshChannel(env).catch(rethrow);
    });
    if (!importViews) {
      return { success: true, message: 'Access confirmed and video list refreshed', ...listed };
    }
    const { ids, today } = await step.do('plan import', ONCE, async () => {
      const tz = await showTimezone(env.DB);
      return { ids: await planSync(env.DB, forceFull), today: syncToday(tz) };
    });
    let views = 0;
    let synced = 0;
    for (let i = 0; i < ids.length; i += BATCH) {
      const chunk = ids.slice(i, i + BATCH);
      const r = await step.do(`import videos ${i + 1}-${i + chunk.length}`, STEP, async () => {
        await ctx.progress(0.1 + (0.85 * i) / Math.max(1, ids.length), `Importing views (${i + 1}-${i + chunk.length} of ${ids.length})`);
        return syncVideos(env, chunk, today).catch(rethrow);
      });
      views += r.views;
      synced += r.videos;
    }
    return await step.do('finish', ONCE, async () => {
      const result = await finishSync(env.DB, listed, synced, views, listed.channel.title);
      await logEvent(env.DB, 'youtube', result.message);
      return result;
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await step.do('record error', ONCE, async () => {
      await recordSyncError(env.DB, message, isAuthLostError(err));
      await logEvent(env.DB, 'youtube', `YouTube sync failed: ${message}`, { level: 'warn' });
      return null;
    });
    throw err;
  }
};
