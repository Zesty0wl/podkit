import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { first, run } from '../src/worker/lib/db';
import { sha256Hex } from '../src/worker/lib/crypto';
import { getSetting, setSetting } from '../src/worker/lib/settings';
import { autoPing, feedChangeSince, getPiSettings } from '../src/worker/integrations/podcastindex/service';

const BASE = 'https://podkit.test';
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

let token = '';
const seen: Request[] = [];

function fakePodcastIndex() {
  seen.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname !== 'api.podcastindex.org') return realFetch(input, init);
    seen.push(req);
    const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.pathname.endsWith('/hub/pubnotify')) return json({ status: 'true', description: 'Feed marked for immediate update.' });
    if (req.headers.get('X-Auth-Key') !== 'PIKEY') return new Response('nope', { status: 401 });
    if (url.pathname.endsWith('/podcasts/byfeedurl')) {
      return json({ status: 'true', feed: { id: 7167257, title: 'Test Show', lastHttpStatus: 200, episodeCount: 2, newestItemPubdate: 1764000000 } });
    }
    if (url.pathname.endsWith('/episodes/byfeedurl')) return json({ items: [{ title: 'Second', datePublished: 1764000000 }] });
    if (url.pathname.endsWith('/add/byfeedurl')) return json({ status: 'true', feedId: 7167257, description: 'Feed added.' });
    return json({}, 404);
  }) as typeof fetch;
}

function api(path: string, init: RequestInit & { json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(init.json);
  }
  return exports.default.fetch(`${BASE}${path}`, { ...init, headers, body });
}

beforeAll(async () => {
  await run(env.DB, `UPDATE podcast SET title = 'Test Show', base_url = 'https://show.example/', updated_at = '2026-11-01T00:00:00Z' WHERE id = 1`);
  await run(
    env.DB,
    `INSERT INTO episodes (id, title, slug, guid, status, published_at, updated_at) VALUES
      (1, 'First', 'first', 'g1', 'published', '2026-11-01T07:00:00Z', '2026-11-01T07:00:00Z'),
      (2, 'Second', 'second', 'g2', 'scheduled', '2026-11-27T10:00:00Z', '2026-11-20T07:00:00Z'),
      (3, 'Draft', 'draft', 'g3', 'draft', NULL, '2026-11-26T07:00:00Z')`,
  );
  const u = await run(env.DB, `INSERT INTO users (username, email, role) VALUES ('ad', 'ad@example.com', 'admin')`);
  token = 'pk_pitest0123456789';
  await run(env.DB, 'INSERT INTO api_tokens (user_id, name, token_hash, token_prefix) VALUES (?, ?, ?, ?)', Number(u.meta.last_row_id), 't', await sha256Hex(token), 'pk_pites');
  // Docker-era flat keys (plain text), as an import may leave them.
  await setSetting(env.DB, 'podcastindex_api_key', 'PIKEY');
  await setSetting(env.DB, 'podcastindex_api_secret', 'PISECRET');
  await setSetting(env.DB, 'podcastindex_feed_id', 7167257);
  await setSetting(env.DB, 'podcastindex_last_ping', { status: 'true', description: 'Feed marked for immediate update.' });
});

describe('Podcast Index change detection', () => {
  it('notices scheduled episodes becoming due and edits to live episodes only', async () => {
    expect(await feedChangeSince(env.DB, '2026-11-26T00:00:00Z', '2026-11-27T09:00:00Z')).toBeNull();
    expect(await feedChangeSince(env.DB, '2026-11-26T00:00:00Z', '2026-11-27T10:05:00Z')).toBe('episode live: Second');
    expect(await feedChangeSince(env.DB, '2026-10-26T00:00:00Z', '2026-11-27T09:00:00Z')).toMatch(/^episode live: First|show settings changed/);
  });
});

describe('Podcast Index API', () => {
  it('reads Docker-era keys, then stores them encrypted', async () => {
    const s = await getPiSettings(env.DB);
    expect(s.feed_id).toBe(7167257);
    const res = await api('/api/podcastindex');
    const text = await res.text();
    expect(text).not.toContain('PISECRET');
    expect(JSON.parse(text)).toMatchObject({ feed_url: 'https://show.example/feed.xml', settings: { feed_id: '7167257', auto_ping: true } });

    const saved = await api('/api/podcastindex/settings', { method: 'PUT', json: { auto_ping: true } });
    expect(saved.status).toBe(200);
    const doc = await getSetting<Record<string, unknown>>(env.DB, 'podcastindex', {});
    expect(doc.api_secret).toHaveProperty('$enc');
    expect(await first(env.DB, `SELECT key FROM settings WHERE key = 'podcastindex_api_secret'`)).toBeNull();
    expect(((await saved.json()) as { settings: { api_key: { hint: string } } }).settings.api_key.hint).toBe('…IKEY');
  });

  it('shows crawl status, submits and pings', async () => {
    fakePodcastIndex();
    const status = await api('/api/podcastindex/status');
    expect(await status.json()).toMatchObject({ configured: true, feed: { id: 7167257, lastHttpStatus: 200 }, latest_episode: { title: 'Second' }, error: null });
    const auth = seen[0];
    const date = auth.headers.get('X-Auth-Date')!;
    expect(auth.headers.get('Authorization')).toBe(
      Array.from(new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`PIKEYPISECRET${date}`))), (b) => b.toString(16).padStart(2, '0')).join(''),
    );

    const submit = await api('/api/podcastindex/submit', { method: 'POST', json: { itunes_id: '123456789' } });
    expect(submit.status).toBe(200);
    const addReq = seen.find((r) => r.url.includes('/add/byfeedurl'))!;
    expect(new URL(addReq.url).searchParams.get('itunesid')).toBe('123456789');
    expect(new URL(addReq.url).searchParams.get('url')).toBe('https://show.example/feed.xml');

    const ping = await api('/api/podcastindex/ping', { method: 'POST' });
    expect(ping.status).toBe(200);
    const last = await getSetting<Record<string, unknown>>(env.DB, 'podcastindex_last_ping', {});
    expect(last).toMatchObject({ status: 'true', ok: true, reason: 'manual' });
  });

  it('pings automatically only when the feed changed', async () => {
    fakePodcastIndex();
    await setSetting(env.DB, 'podcastindex_last_ping', { status: 'true', description: 'x', at: '2026-11-26T00:00:00Z', ok: true });
    // 2026-11-27 09:00Z: nothing new since the last ping.
    expect(await autoPing(env, new Date('2026-11-27T09:00:00Z'))).toBeNull();
    expect(seen).toHaveLength(0);
    // Episode 2 is due at 10:00Z (and the current clock is past it).
    const reason = await autoPing(env, new Date('2026-11-27T10:05:00Z'));
    expect(reason).toBe('episode live: Second');
    expect(seen.map((r) => new URL(r.url).pathname)).toEqual(['/api/1.0/hub/pubnotify']);
    expect(await autoPing(env, new Date('2026-11-27T10:10:00Z'))).toBeNull();
    await api('/api/podcastindex/settings', { method: 'PUT', json: { auto_ping: false } });
    await run(env.DB, `UPDATE podcast SET updated_at = '2099-01-01T00:00:00Z' WHERE id = 1`);
    expect(await autoPing(env, new Date('2026-11-27T10:15:00Z'))).toBeNull();
  });
});
