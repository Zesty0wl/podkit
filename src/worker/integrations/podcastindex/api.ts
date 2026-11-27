/** /api/podcastindex (admin): credentials, feed lookup and submission, hub pings, crawl status. */
import { Hono } from 'hono';
import type { AppEnv } from '../../types';
import { requireRole } from '../../lib/auth';
import { conflict, jsonBody } from '../../lib/http';
import { getSettings, redactSecrets, sealSecret } from '../../lib/settings';
import { nowIso } from '../../lib/time';
import { logEvent } from '../../lib/events';
import { PodcastIndexAuthError, PodcastIndexError } from './client';
import { autoPingEnabled, feedUrl, getLastPing, getPiSettings, piClient, pingHub, savePiSettings, type PodcastIndexSettings } from './service';

export const podcastIndexApi = new Hono<AppEnv>();
podcastIndexApi.use('*', requireRole('admin'));

/** Apple show ID saved on the Distribution page (new or Docker-era key), to prefill submissions. */
async function knownItunesId(db: D1Database): Promise<string> {
  const docs = await getSettings(db, ['distribution', 'itunes_show_id']);
  const dist = (docs.distribution ?? {}) as Record<string, unknown>;
  const v = dist.itunes_id ?? dist.itunes_show_id ?? docs.itunes_show_id ?? '';
  return v ? String(v) : '';
}

async function view(env: Env, s: PodcastIndexSettings) {
  const red = await redactSecrets(env, { api_key: s.api_key ?? null, api_secret: s.api_secret ?? null });
  const asSecret = (v: unknown) => (v && typeof v === 'object' ? v : { set: !!v, hint: typeof v === 'string' && v ? '…' + v.slice(-4) : '' });
  const feedId = s.feed_id ? String(s.feed_id) : '';
  return {
    settings: {
      api_key: asSecret(red.api_key),
      api_secret: asSecret(red.api_secret),
      feed_id: feedId,
      auto_ping: autoPingEnabled(s),
      auto_ping_setting: s.auto_ping !== false,
      last_submission_at: s.last_submission_at ?? null,
      last_submission_status: s.last_submission_status ?? '',
      last_submission_response: s.last_submission_response ?? null,
    },
    feed_url: await feedUrl(env.DB),
    podcastindex_url: feedId ? `https://podcastindex.org/podcast/${feedId}` : null,
    itunes_id: await knownItunesId(env.DB),
    last_ping: await getLastPing(env.DB),
  };
}

podcastIndexApi.get('/', async (c) => c.json(await view(c.env, await getPiSettings(c.env.DB))));

podcastIndexApi.put('/settings', async (c) => {
  const body = await jsonBody<{ api_key?: string; api_secret?: string; auto_ping?: boolean; feed_id?: string | number | null; clear_credentials?: boolean }>(c.req);
  const db = c.env.DB;
  const s = await getPiSettings(db);
  if (body.clear_credentials) {
    delete s.api_key;
    delete s.api_secret;
  }
  if (body.api_key?.trim()) s.api_key = await sealSecret(c.env, body.api_key.trim());
  if (body.api_secret?.trim()) s.api_secret = await sealSecret(c.env, body.api_secret.trim());
  // Plaintext Docker-era values are re-saved encrypted.
  if (typeof s.api_key === 'string' && s.api_key) s.api_key = await sealSecret(c.env, s.api_key);
  if (typeof s.api_secret === 'string' && s.api_secret) s.api_secret = await sealSecret(c.env, s.api_secret);
  if (body.auto_ping !== undefined) s.auto_ping = !!body.auto_ping;
  if (body.feed_id !== undefined) {
    const id = String(body.feed_id ?? '').trim();
    if (id && !/^\d+$/.test(id)) conflict('The feed ID is a number, e.g. 7167257.');
    s.feed_id = id ? Number(id) : null;
  }
  await savePiSettings(db, s);
  return c.json(await view(c.env, s));
});

/** Live crawl status from Podcast Index (needs a key and secret). */
podcastIndexApi.get('/status', async (c) => {
  const db = c.env.DB;
  const s = await getPiSettings(db);
  const client = await piClient(c.env, s);
  const url = await feedUrl(db);
  if (!client) return c.json({ configured: false, feed: null, latest_episode: null, error: null });
  if (!url) return c.json({ configured: true, feed: null, latest_episode: null, error: 'Set a public base URL in Show settings first.' });
  try {
    const data = await client.getFeedByUrl(url);
    const feed = data.feed && typeof data.feed === 'object' && !Array.isArray(data.feed) ? (data.feed as Record<string, unknown>) : null;
    let latest: Record<string, unknown> | null = null;
    try {
      latest = await client.getLatestEpisode(url);
    } catch {
      /* status still useful without it */
    }
    // Remember the feed ID once Podcast Index knows the feed.
    if (feed?.id && String(feed.id) !== String(s.feed_id ?? '')) {
      s.feed_id = Number(feed.id);
      await savePiSettings(db, s);
    }
    return c.json({ configured: true, feed, latest_episode: latest, error: feed ? null : 'Podcast Index does not list this feed yet.' });
  } catch (err) {
    const message = err instanceof PodcastIndexAuthError ? 'Podcast Index rejected the API key or secret.' : err instanceof Error ? err.message : String(err);
    return c.json({ configured: true, feed: null, latest_episode: null, error: message });
  }
});

/** Submit the feed to the index (write-enabled key). */
podcastIndexApi.post('/submit', async (c) => {
  const body = await jsonBody<{ itunes_id?: string }>(c.req).catch(() => ({}) as { itunes_id?: string });
  const db = c.env.DB;
  const s = await getPiSettings(db);
  const client = await piClient(c.env, s);
  if (!client) conflict('Save your Podcast Index API key and secret first.');
  const url = await feedUrl(db);
  if (!url) conflict('Set a public base URL in Show settings first.');
  const itunesId = (body.itunes_id ?? '').trim() || (await knownItunesId(db));
  try {
    const res = await client!.addFeedByUrl(url!, { itunesId: itunesId || undefined });
    s.last_submission_at = nowIso();
    s.last_submission_status = String(res.description ?? res.status ?? 'Submitted');
    s.last_submission_response = res;
    if (res.feedId) s.feed_id = Number(res.feedId);
    await savePiSettings(db, s);
    await logEvent(db, 'podcastindex', `Feed submitted to Podcast Index: ${s.last_submission_status}`, { userId: c.var.user?.id });
    return c.json({ success: true, message: s.last_submission_status, ...(await view(c.env, s)) });
  } catch (err) {
    const message = err instanceof PodcastIndexError ? err.message : String(err);
    s.last_submission_at = nowIso();
    s.last_submission_status = `Failed: ${message}`;
    await savePiSettings(db, s);
    return c.json({ success: false, message, ...(await view(c.env, s)) }, 502);
  }
});

/** Ask Podcast Index to re-crawl the feed now. */
podcastIndexApi.post('/ping', async (c) => {
  const record = await pingHub(c.env, 'manual');
  return c.json({ success: !!record.ok, message: record.ok ? record.description || 'Feed marked for update.' : record.error || 'Ping failed', last_ping: record }, record.ok ? 200 : 502);
});
