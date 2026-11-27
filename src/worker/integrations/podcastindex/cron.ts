/**
 * Every 5 minutes: when the feed changed since the last successful ping (an episode went live,
 * including scheduled episodes becoming due, or a live episode or the show was edited), ask
 * Podcast Index to re-crawl it. The outcome is kept in settings `podcastindex_last_ping`.
 */
import { autoPing } from './service';

export async function podcastIndexCron(env: Env, now: Date): Promise<void> {
  await autoPing(env, now);
}
