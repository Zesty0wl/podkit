import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import type { AppEnv } from '../src/worker/types';
import { mediaRoutes } from '../src/worker/media/routes';
import { clearCountingCache, pruneDownloadNoise, recordDownload, type MediaHit } from '../src/worker/stats/counting';
import { listenerHash } from '../src/worker/stats/privacy';

const app = new Hono<AppEnv>().route('/', mediaRoutes);
const SIZE = 10_000;
const APPLE = 'AppleCoreMedia/1.0.0.21A329 (iPhone; U; CPU OS 17_0 like Mac OS X; en_gb)';
const SPOTIFY = 'Spotify/9.0.82.1032 Android/34 (SM-A145R)';

async function hit(path: string, headers: Record<string, string> = {}, cf?: Record<string, unknown>) {
  const ctx = createExecutionContext();
  const req = new Request(`https://podkit.test${path}`, { headers: { 'CF-Connecting-IP': '81.2.69.160', 'User-Agent': APPLE, ...headers }, cf } as RequestInit);
  const res = await app.fetch(req, env, ctx);
  await res.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return res;
}

type DlRow = Record<string, string | number | null>;
async function rows(): Promise<DlRow[]> {
  return (await env.DB.prepare('SELECT * FROM downloads ORDER BY id').all<DlRow>()).results;
}
const last = async () => (await rows()).at(-1)!;

const base = (o: Partial<MediaHit> = {}): MediaHit => ({ key: 'ep1.mp3', ip: '81.2.69.160', userAgent: APPLE, referrer: '', rangeHeader: null, size: SIZE, secret: env.SECRET_KEY, ...o });

beforeAll(async () => {
  await env.MEDIA.put('ep1.mp3', new Uint8Array(SIZE));
  await env.MEDIA.put('stray.mp3', new Uint8Array(SIZE));
  await env.DB.prepare(
    `INSERT INTO episodes (id, title, slug, guid, audio_key, status, published_at) VALUES
       (1, 'Episode one', 'ep1', 'guid-1', 'ep1.mp3', 'published', '2026-11-01T05:00:00Z'),
       (2, 'Episode two', 'riff002-renamed', 'guid-2', 'audio/riff002-renamed.mp3', 'published', '2026-11-08T05:00:00Z')`,
  ).run();
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM downloads'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare(`UPDATE podcast SET timezone = 'Europe/London' WHERE id = 1`),
  ]);
  clearCountingCache();
});

describe('download counting rules', () => {
  it('counts the first request and marks repeats from the same listener as duplicates', async () => {
    await hit('/media/ep1.mp3');
    await hit('/media/ep1.mp3', { Range: 'bytes=5000-' });
    await hit('/media/ep1.mp3', { 'User-Agent': SPOTIFY }); // another app on the same IP counts
    await hit('/media/ep1.mp3', { 'CF-Connecting-IP': '81.2.69.161' }); // another IP counts
    const r = await rows();
    expect(r.map((x) => x.is_unique)).toEqual([1, 0, 1, 1]);
    expect(r[0]).toMatchObject({ episode_id: 1, episode_guid: 'guid-1', episode_slug: 'ep1', filename: 'ep1.mp3', platform: 'apple', device_type: 'Mobile', device_name: 'iPhone', is_complete: 1, bytes_start: 0, bytes_end: SIZE - 1, bytes_total: SIZE, bytes_downloaded: SIZE, source: 'media', views: 1 });
    expect(r[1]).toMatchObject({ bytes_start: 5000, bytes_end: SIZE - 1, bytes_downloaded: 5000, is_complete: 0 });
  });

  it('dedupes per day in the show timezone', async () => {
    await env.DB.prepare(`UPDATE podcast SET timezone = 'America/New_York' WHERE id = 1`).run();
    clearCountingCache();
    await recordDownload(env.DB, base({ now: new Date('2026-11-27T03:30:00Z') })); // 26 Nov, 22:30 in New York
    await recordDownload(env.DB, base({ now: new Date('2026-11-27T04:59:00Z') })); // still 26 Nov there
    await recordDownload(env.DB, base({ now: new Date('2026-11-27T05:01:00Z') })); // 27 Nov there
    const r = await rows();
    expect(r.map((x) => [x.date, x.hour, x.is_unique])).toEqual([
      ['2026-11-26', 22, 1],
      ['2026-11-26', 23, 0],
      ['2026-11-27', 0, 1],
    ]);
    expect(r[0].ts).toBe('2026-11-27T03:30:00Z');
  });

  it('ignores tiny range probes but records bytes=0-1 as a metadata request', async () => {
    await hit('/media/ep1.mp3', { Range: 'bytes=0-0' });
    await hit('/media/ep1.mp3', { Range: 'bytes=100-101' });
    expect(await rows()).toHaveLength(0);
    await hit('/media/ep1.mp3', { Range: 'bytes=0-1' });
    expect(await last()).toMatchObject({ is_metadata: 1, is_unique: 0, bytes_start: 0, bytes_end: 1 });
    // The probe does not use up the listener's download for the day.
    await hit('/media/ep1.mp3');
    expect((await last()).is_unique).toBe(1);
  });

  it('records bots without counting them', async () => {
    await hit('/media/ep1.mp3', { 'User-Agent': 'curl/8.4.0' });
    expect(await last()).toMatchObject({ is_bot: 1, is_unique: 0, platform: 'bot' });
    await hit('/media/ep1.mp3', { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' });
    expect((await last()).bot_name).toMatch(/Google/);
    await hit('/media/ep1.mp3', { 'User-Agent': '' });
    expect(await last()).toMatchObject({ is_bot: 1, bot_name: 'No user agent' });
    await hit('/media/ep1.mp3', { 'CF-Connecting-IP': '159.26.100.9', 'User-Agent': 'Overcast/3.0 (+http://overcast.fm/; iOS podcast app)' });
    expect(await last()).toMatchObject({ is_bot: 1, bot_name: 'Blocked network (proton-vpn-scraper)' });
    // Fake Chrome (AppleWebKit not 537.36)
    await hit('/media/ep1.mp3', { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/538.12 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/538.12' });
    expect((await last()).is_bot).toBe(1);
    expect((await rows()).every((x) => x.is_unique === 0)).toBe(true);
  });

  it('filters excluded IPs from settings', async () => {
    await env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('excluded_download_ips', ?)`).bind(JSON.stringify(['81.2.69.160', '2001:db8::/32'])).run();
    clearCountingCache();
    await hit('/media/ep1.mp3');
    await hit('/media/ep1.mp3', { 'CF-Connecting-IP': '2001:db8::5' });
    await hit('/media/ep1.mp3', { 'CF-Connecting-IP': '81.2.69.200' });
    expect((await rows()).map((x) => [x.is_filtered, x.is_unique])).toEqual([[1, 0], [1, 0], [0, 1]]);
  });

  it('accepts the old comma-separated string form of excluded IPs', async () => {
    await env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('excluded_download_ips', ?)`).bind(JSON.stringify('9.9.9.9, 81.2.69.160')).run();
    clearCountingCache();
    await hit('/media/ep1.mp3');
    expect((await last()).is_filtered).toBe(1);
  });

  it('never counts files that are not episodes, and finds renamed episodes by slug', async () => {
    await hit('/media/stray.mp3');
    expect(await last()).toMatchObject({ episode_id: null, is_unique: 0 });
    await recordDownload(env.DB, base({ key: 'riff002-renamed.mp3' }));
    expect(await last()).toMatchObject({ episode_id: 2, is_unique: 1 });
    await recordDownload(env.DB, base({ key: 'audio/riff002-renamed.mp3' }));
    expect(await last()).toMatchObject({ episode_id: 2, is_unique: 0 });
  });

  it('does not record unreleased episodes or the admin console\'s ?preview=1 plays', async () => {
    await env.DB.prepare(
      `INSERT INTO episodes (id, title, slug, guid, audio_key, status, published_at) VALUES
         (3, 'Draft', 'draft', 'guid-3', 'audio/draft-x.mp3', 'draft', NULL),
         (4, 'Later', 'later', 'guid-4', 'audio/later-x.mp3', 'scheduled', '2099-01-01T00:00:00Z'),
         (5, 'Due', 'due', 'guid-5', 'audio/due-x.mp3', 'scheduled', '2026-11-20T00:00:00Z'),
         (6, 'Old', 'old', 'guid-6', 'audio/old-x.mp3', 'archived', '2026-01-01T00:00:00Z')`,
    ).run();
    for (const key of ['audio/draft-x.mp3', 'audio/later-x.mp3', 'audio/old-x.mp3']) {
      expect(await recordDownload(env.DB, base({ key }))).toEqual({ recorded: false });
    }
    expect(await recordDownload(env.DB, base({ key: 'audio/due-x.mp3', now: new Date('2026-11-21T00:00:00Z') }))).toMatchObject({ recorded: true, category: 'listen' });
    // The same scheduled episode before its time is not recorded.
    clearCountingCache();
    expect(await recordDownload(env.DB, base({ key: 'audio/due-x.mp3', now: new Date('2026-11-19T00:00:00Z') }))).toEqual({ recorded: false });
    expect(await rows()).toHaveLength(1);

    // The editor's player: served, never recorded. Everything else about the request is unchanged.
    const res = await hit('/media/ep1.mp3?preview=1');
    expect(res.status).toBe(200);
    expect(await rows()).toHaveLength(1);
    await hit('/media/ep1.mp3?preview=0');
    expect(await last()).toMatchObject({ episode_id: 1, is_unique: 1 });
    await env.DB.prepare('DELETE FROM episodes WHERE id >= 3').run();
  });

  it('stores Cloudflare geo data and the referrer', async () => {
    await hit('/media/ep1.mp3', { Referer: 'https://www.google.com/' }, { country: 'GB', region: 'England', city: 'Leeds', asn: 5089, asOrganization: 'Virgin Media' });
    expect(await last()).toMatchObject({ country_code: 'GB', country_name: 'United Kingdom', region: 'England', city: 'Leeds', asn: 5089, as_org: 'Virgin Media', referrer: 'https://www.google.com/' });
    await hit('/media/ep1.mp3', { Referer: '-', 'CF-Connecting-IP': '81.2.69.1' });
    expect((await last()).referrer).toBe('');
  });

  it('prunes old noise rows but keeps counted and duplicate rows', async () => {
    const old = new Date(Date.now() - 40 * 86400_000);
    await recordDownload(env.DB, base({ now: old }));
    await recordDownload(env.DB, base({ now: old }));
    await recordDownload(env.DB, base({ now: old, userAgent: 'curl/8.0' }));
    await recordDownload(env.DB, base({ now: old, rangeHeader: 'bytes=0-1' }));
    await recordDownload(env.DB, base({ userAgent: 'curl/8.0' }));
    expect(await pruneDownloadNoise(env.DB)).toBe(2);
    expect((await rows()).map((x) => [x.is_unique, x.is_bot])).toEqual([[1, 0], [0, 0], [0, 1]]);
  });
});

describe('listener IDs at ingest', () => {
  it('stores a stable listener ID per IP and user agent, and a coarse network', async () => {
    await hit('/media/ep1.mp3');
    await hit('/media/ep1.mp3', { 'User-Agent': SPOTIFY });
    await hit('/media/ep1.mp3', { 'CF-Connecting-IP': '2a02:c7c:1234:5::1' });
    await hit('/media/ep1.mp3', { Range: 'bytes=5000-' });
    const r = await rows();
    const apple = await listenerHash('81.2.69.160', APPLE, env.SECRET_KEY);
    expect(apple).toMatch(/^[0-9a-f]{12}$/);
    expect(r[0]).toMatchObject({ listener: apple, network: '81.2', ip: '81.2.69.160' });
    // Same address, another app: another listener.
    expect(r[1].listener).toBe(await listenerHash('81.2.69.160', SPOTIFY, env.SECRET_KEY));
    expect(r[1].listener).not.toBe(apple);
    expect(r[2]).toMatchObject({ network: '2a02:c7c:1234' });
    // Stable: the same IP and app always get the same ID (here a repeat request), keyed by the deployment's secret.
    expect(r[3].listener).toBe(apple);
    expect(await listenerHash('81.2.69.160', APPLE, env.SECRET_KEY)).toBe(apple);
    expect(await listenerHash('81.2.69.160', APPLE, 'another deployment')).not.toBe(apple);
    expect(await listenerHash('81.2.69.161', APPLE, env.SECRET_KEY)).not.toBe(apple);
  });

  it('de-duplicates by listener ID, not by the raw IP', async () => {
    await hit('/media/ep1.mp3');
    // As if the scrub had already deleted the first request's IP: the listener ID still matches.
    await env.DB.prepare(`UPDATE downloads SET ip = ''`).run();
    await hit('/media/ep1.mp3');
    await hit('/media/ep1.mp3', { 'User-Agent': SPOTIFY });
    expect((await rows()).map((x) => x.is_unique)).toEqual([1, 0, 1]);
  });
});
