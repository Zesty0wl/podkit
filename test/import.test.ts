/**
 * Docker PodKit import API (/api/import) with the synthetic bundle in test/fixtures/import, which
 * tools/migrate/export.py made from a tiny schema-21 database (python test_export.py --make-fixture).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { sha256Hex, decryptString } from '../src/worker/lib/crypto';
import { getSetting } from '../src/worker/lib/settings';
import { legacyThemeConfig } from '../src/shared/theme';
import { LEGACY_QWA_SCRIPT_URL, mapLegacySettings } from '../src/worker/api/import/settings-map';
import { speakersFromLegacy } from '../src/worker/api/import/records';
import { LEGACY_RIFFOLOGY_GLOSSARY } from '../src/worker/integrations/assemblyai/glossary';
import { compareFeeds, parseFeed } from '../tools/migrate/lib/feed';
import { batches, partRanges } from '../tools/migrate/lib/batch';

import manifestRaw from './fixtures/import/bundle/manifest.json?raw';
import podcastRaw from './fixtures/import/bundle/podcast.json?raw';
import settingsRaw from './fixtures/import/bundle/settings.json?raw';
import usersRaw from './fixtures/import/bundle/users.jsonl?raw';
import tokensRaw from './fixtures/import/bundle/api_tokens.jsonl?raw';
import episodesRaw from './fixtures/import/bundle/episodes.jsonl?raw';
import zenPromptsRaw from './fixtures/import/bundle/zen_prompts.jsonl?raw';
import zenResponsesRaw from './fixtures/import/bundle/zen_responses.jsonl?raw';
import socialRaw from './fixtures/import/bundle/social_posts.jsonl?raw';
import videosRaw from './fixtures/import/bundle/youtube_videos.jsonl?raw';
import downloadsRaw from './fixtures/import/bundle/downloads.jsonl?raw';
import deltaManifestRaw from './fixtures/import/delta/manifest.json?raw';
import deltaSocialRaw from './fixtures/import/delta/social_posts.jsonl?raw';
import deltaVideosRaw from './fixtures/import/delta/youtube_videos.jsonl?raw';
import deltaDownloadsRaw from './fixtures/import/delta/downloads.jsonl?raw';

type Row = Record<string, unknown>;
const jsonl = (s: string): Row[] => s.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

const bundle = {
  manifest: JSON.parse(manifestRaw),
  podcast: JSON.parse(podcastRaw),
  settings: JSON.parse(settingsRaw),
  users: jsonl(usersRaw),
  api_tokens: jsonl(tokensRaw),
  episodes: jsonl(episodesRaw),
  zen_prompts: jsonl(zenPromptsRaw),
  zen_responses: jsonl(zenResponsesRaw),
  social_posts: jsonl(socialRaw),
  youtube_videos: jsonl(videosRaw),
  downloads: jsonl(downloadsRaw),
};
const delta = {
  manifest: JSON.parse(deltaManifestRaw),
  social_posts: jsonl(deltaSocialRaw),
  youtube_videos: jsonl(deltaVideosRaw),
  downloads: jsonl(deltaDownloadsRaw),
};

const ADMIN_TOKEN = 'pk_test_admin_token_0123456789';
const EDITOR_TOKEN = 'pk_test_editor_token_0123456789';
/** The raw token behind the old instance's api_token row (see tools/migrate/test_export.py). */
const LEGACY_TOKEN = 'pk_example-raw-token';

let adminId = 0;

async function api(path: string, init: RequestInit & { token?: string | null } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = init.token === undefined ? ADMIN_TOKEN : init.token;
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  return exports.default.fetch(`https://podkit.test/api/import${path}`, { ...init, headers });
}

async function post<T = Row>(path: string, body: unknown, token?: string | null): Promise<T> {
  const res = await api(path, { method: 'POST', body: JSON.stringify(body), token });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(`${path}: ${res.status} ${data.error}`);
  return data;
}

/** What tools/migrate/import.ts does for a full bundle (data part). */
async function importFull() {
  await post('/begin', { manifest: bundle.manifest });
  await post('/records/podcast', { record: bundle.podcast });
  await post('/records/settings', bundle.settings);
  for (const kind of ['users', 'api_tokens', 'episodes', 'zen_prompts', 'zen_responses', 'youtube_videos', 'social_posts'] as const) {
    await post(`/records/${kind}`, { rows: bundle[kind] });
  }
  await post('/downloads/youtube-reset', { from: null });
  // Two requests, as the importer would send them for a bigger file.
  await post('/records/downloads', { rows: bundle.downloads.slice(0, 4) });
  await post('/records/downloads', { rows: bundle.downloads.slice(4) });
}

const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(sql).bind(...params).first<{ n: number }>())!.n;

async function snapshot() {
  return {
    episodes: await count('SELECT COUNT(*) AS n FROM episodes'),
    users: await count('SELECT COUNT(*) AS n FROM users'),
    tokens: await count('SELECT COUNT(*) AS n FROM api_tokens'),
    media: await count("SELECT COUNT(*) AS n FROM downloads WHERE source = 'media'"),
    youtube: await count("SELECT COALESCE(SUM(views), 0) AS n FROM downloads WHERE source = 'youtube'"),
    social: await count('SELECT COUNT(*) AS n FROM social_posts'),
    videos: await count('SELECT COUNT(*) AS n FROM youtube_videos'),
    zen: await count('SELECT COUNT(*) AS n FROM zen_responses'),
    settings: (await env.DB.prepare("SELECT key, value FROM settings WHERE key NOT LIKE 'import%' ORDER BY key").all()).results
      .map((r) => `${r.key}=${String(r.value).replace(/"\$enc":"[^"]+"/g, '"$enc":"…"')}`),
  };
}

beforeAll(async () => {
  const admin = await env.DB.prepare(
    "INSERT INTO users (username, email, password_hash, role) VALUES ('neil', 'ADMIN@example.com', 'pbkdf2-sha256$1$x$y', 'admin') RETURNING id",
  ).first<{ id: number }>();
  adminId = admin!.id;
  const editor = await env.DB.prepare(
    "INSERT INTO users (username, email, password_hash, role) VALUES ('ed', 'ed@example.com', 'x', 'editor') RETURNING id",
  ).first<{ id: number }>();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO api_tokens (user_id, name, token_hash, token_prefix) VALUES (?, 'importer', ?, 'pk_test_a')")
      .bind(adminId, await sha256Hex(ADMIN_TOKEN)),
    env.DB.prepare("INSERT INTO api_tokens (user_id, name, token_hash, token_prefix) VALUES (?, 'editor', ?, 'pk_test_e')")
      .bind(editor!.id, await sha256Hex(EDITOR_TOKEN)),
  ]);
});

describe('import API access', () => {
  it('needs an admin API token and refuses cookie sessions', async () => {
    expect((await api('/status', { token: null })).status).toBe(401);
    expect((await api('/status', { token: EDITOR_TOKEN })).status).toBe(403);

    const cookie = 'session-cookie-value';
    await env.DB.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, '2099-01-01T00:00:00Z')")
      .bind(await sha256Hex(cookie), adminId).run();
    const res = await exports.default.fetch('https://podkit.test/api/import/status', { headers: { Cookie: `pk_session=${cookie}` } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/API token/);
  });

  it('reports an empty target with the right schema', async () => {
    const st = (await (await api('/status')).json()) as Row & { schema: { ok: boolean }; limits: Row };
    expect(st.empty).toBe(true);
    expect(st.locked).toBe(false);
    expect(st.schema.ok).toBe(true);
    expect(st.limits.max_rows).toBeGreaterThan(1000);
  });

  it('rejects unknown bundle formats', async () => {
    const res = await api('/begin', { method: 'POST', body: JSON.stringify({ manifest: { ...bundle.manifest, format_version: 99 } }) });
    expect(res.status).toBe(400);
  });
});

describe('full import', () => {
  it('imports a bundle', async () => {
    await importFull();

    // Show, theme, timezone and the feed artwork version
    const p = (await env.DB.prepare('SELECT * FROM podcast WHERE id = 1').first<Row>())!;
    expect(p.title).toBe('Test Show');
    expect(p.base_url).toBe('https://show.example');
    expect(p.guid).toBe('show-guid');
    expect(p.timezone).toBe('Europe/London');
    expect(p.setup_completed).toBe(1);
    expect(JSON.parse(p.theme as string)).toEqual(legacyThemeConfig('riffology'));
    expect(JSON.parse(p.categories as string)).toEqual([{ category: 'Music' }]);
    expect(await getSetting(env.DB, 'feed', {})).toEqual({ artwork_version: bundle.podcast.artwork_version });

    // Episodes keep ids, GUIDs and the verbatim pubDate instant
    const ep1 = (await env.DB.prepare('SELECT * FROM episodes WHERE id = 1').first<Row>())!;
    expect(ep1.guid).toBe('g-1');
    expect(ep1.audio_key).toBe('one.mp3');
    expect(ep1.published_at).toBe('2026-07-01T13:00:00Z');
    expect(JSON.parse(ep1.meta as string)).toEqual({ artwork_version: 1700000000 });
    expect(JSON.parse(ep1.transcript_speakers as string)).toEqual({ mapping: { A: 'Neil' } });
    const ep2 = (await env.DB.prepare('SELECT guid, transcript_speakers FROM episodes WHERE id = 2').first<Row>())!;
    expect(ep2.guid).toBe('https://show.example/episode/two');
    // Old {names: [...]} becomes the {mapping: {letter: name}} the new app reads
    expect(JSON.parse(ep2.transcript_speakers as string)).toEqual({
      detected: ['A', 'B'], names: ['Chris', 'Neil'], utterance_count: 9, mapping: { A: 'Chris', B: 'Neil' },
    });

    // Downloads: UTC timestamps, show-local day buckets, YouTube views weighted
    expect(await count("SELECT COUNT(*) AS n FROM downloads WHERE source = 'media'")).toBe(9);
    expect(await count("SELECT COALESCE(SUM(views), 0) AS n FROM downloads WHERE source = 'youtube'")).toBe(4);
    const summer = (await env.DB.prepare("SELECT ts, date, hour, episode_id FROM downloads WHERE ts = '2026-06-30T23:30:00Z'").first<Row>())!;
    expect(summer).toEqual({ ts: '2026-06-30T23:30:00Z', date: '2026-07-01', hour: 0, episode_id: 1 });

    // Other tables
    expect(await count('SELECT COUNT(*) AS n FROM zen_prompts')).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM zen_responses')).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM youtube_videos')).toBe(1);
    const post1 = (await env.DB.prepare('SELECT scheduled_at, posted_at, status FROM social_posts WHERE id = 1').first<Row>())!;
    expect(post1).toEqual({ scheduled_at: '2026-07-01T13:00:00Z', posted_at: '2026-07-01T13:01:00Z', status: 'posted' });
  });

  it('re-encrypts secrets under the new names and drops Cloudflare cache settings', async () => {
    const ai = await getSetting<Record<string, unknown>>(env.DB, 'ai_settings', {});
    expect(ai.provider).toBe('anthropic');
    expect(ai).not.toHaveProperty('anthropic_api_key_enc');
    expect(ai).not.toHaveProperty('openai_api_key_enc');
    const enc = ai.anthropic_api_key as { $enc: string };
    expect(await decryptString(env.SECRET_KEY, enc.$enc)).toBe('sk-ant-test');

    const yt = await getSetting<Record<string, unknown>>(env.DB, 'youtube', {});
    // youtube, social and vault keep their old *_enc field names (what those modules read)
    expect(await decryptString(env.SECRET_KEY, (yt.client_secret_enc as { $enc: string }).$enc)).toBe('yt-secret');
    expect(await decryptString(env.SECRET_KEY, (yt.refresh_token_enc as { $enc: string }).$enc)).toBe('yt-refresh');
    expect(yt.last_sync_at).toBe('2026-07-01T11:00:00Z');
    const social = await getSetting<{ omnipost: Record<string, unknown>; backfill_enabled: boolean }>(env.DB, 'social_settings', {} as never);
    expect(await decryptString(env.SECRET_KEY, (social.omnipost.api_token_enc as { $enc: string }).$enc)).toBe('omni-token');
    const vault = await getSetting<Record<string, unknown>>(env.DB, 'vault', {});
    expect(await decryptString(env.SECRET_KEY, (vault.api_key_enc as { $enc: string }).$enc)).toBe('vault-key');
    // Flat podcastindex_* keys become one `podcastindex` document
    const pi = await getSetting<{ api_key: { $enc: string }; api_secret: { $enc: string }; feed_id: number }>(env.DB, 'podcastindex', {} as never);
    expect(await decryptString(env.SECRET_KEY, pi.api_key.$enc)).toBe('PIKEY');
    expect(await decryptString(env.SECRET_KEY, pi.api_secret.$enc)).toBe('PISECRET');
    expect(pi.feed_id).toBe(7);
    expect(await env.DB.prepare("SELECT 1 FROM settings WHERE key LIKE 'podcastindex_%'").first()).toBeNull();
    expect(await getSetting(env.DB, 'distribution_spotify_url', '')).toBe('https://open.spotify.com/show/x');

    // No plaintext secret anywhere in D1
    const all = (await env.DB.prepare('SELECT value FROM settings').all()).results.map((r) => r.value).join('\n');
    for (const plain of ['sk-ant-test', 'yt-secret', 'yt-refresh', 'omni-token', 'vault-key', 'PIKEY', 'PISECRET', 'cf-token']) {
      expect(all).not.toContain(plain);
    }
    expect(await env.DB.prepare("SELECT 1 FROM settings WHERE key = 'cloudflare'").first()).toBeNull();

    // The old code-level transcript glossary, seeded because the show used the riffology theme
    expect(await getSetting(env.DB, 'transcript_glossary', {})).toEqual(LEGACY_RIFFOLOGY_GLOSSARY);

    // Scheduled integrations are paused until finish --lock
    expect(social.omnipost.enabled).toBe(false);
    expect(social.backfill_enabled).toBe(false);
    expect(yt.enabled).toBe(false);
  });

  it('maps users without passwords and keeps the running admin as they are', async () => {
    const me = (await env.DB.prepare('SELECT username, role, password_hash FROM users WHERE id = ?').bind(adminId).first<Row>())!;
    expect(me).toEqual({ username: 'neil', role: 'admin', password_hash: 'pbkdf2-sha256$1$x$y' });
    const reporter = (await env.DB.prepare("SELECT * FROM users WHERE username = 'reporter'").first<Row>())!;
    expect(reporter.password_hash).toBeNull();
    expect(reporter.role).toBe('report');
    expect(reporter.is_active).toBe(0);
    expect(reporter.created_by).toBe(adminId);
  });

  it('keeps old MCP tokens working (same SHA-256 hashing)', async () => {
    const row = (await env.DB.prepare('SELECT user_id, token_prefix, last_used_at FROM api_tokens WHERE token_hash = ?')
      .bind(await sha256Hex(LEGACY_TOKEN)).first<Row>())!;
    expect(row.user_id).toBe(adminId); // old user 1 has the same email as the running admin
    expect(row.token_prefix).toBe(LEGACY_TOKEN.slice(0, 10));
    const res = await api('/status', { token: LEGACY_TOKEN });
    expect(res.status).toBe(200);
  });

  it('is idempotent: importing twice gives the same state', async () => {
    const before = await snapshot();
    await importFull();
    const after = await snapshot();
    expect(after).toEqual(before);
    const st = (await (await api('/status')).json()) as { empty: boolean; downloads_watermark: number; import_state: { runs: number } };
    expect(st.empty).toBe(false);
    expect(st.import_state.runs).toBe(2);
    expect(st.downloads_watermark).toBe(Math.max(...bundle.downloads.filter((d) => d.lid).map((d) => d.lid as number)));
  });

  it('seeds the transcript glossary only for the Riffology theme unless asked', async () => {
    await env.DB.prepare("DELETE FROM settings WHERE key = 'transcript_glossary'").run();
    const state = await getSetting<Record<string, unknown>>(env.DB, 'import_state', {});
    await env.DB.prepare("UPDATE settings SET value = ? WHERE key = 'import_state'")
      .bind(JSON.stringify({ ...state, legacy_website_theme: 'classic' })).run();
    expect((await post<{ glossary: number }>('/records/settings', bundle.settings)).glossary).toBe(0);
    expect(await env.DB.prepare("SELECT 1 FROM settings WHERE key = 'transcript_glossary'").first()).toBeNull();
    expect((await post<{ glossary: number }>('/records/settings', { ...bundle.settings, glossary_mode: 'on' })).glossary).toBe(LEGACY_RIFFOLOGY_GLOSSARY.corrections.length);
    await env.DB.prepare("UPDATE settings SET value = ? WHERE key = 'import_state'").bind(JSON.stringify(state)).run();
    expect((await post<{ glossary: number }>('/records/settings', { ...bundle.settings, glossary_mode: 'off' })).glossary).toBe(0);
    await post('/records/settings', bundle.settings);
  });

  it('refuses a different show unless forced', async () => {
    const other = { ...bundle.manifest, show: { title: 'Other', base_url: 'https://other.example', guid: 'other-guid' } };
    expect((await api('/begin', { method: 'POST', body: JSON.stringify({ manifest: other }) })).status).toBe(409);
    expect((await api('/begin', { method: 'POST', body: JSON.stringify({ manifest: other, force: true }) })).status).toBe(200);
    await post('/begin', { manifest: bundle.manifest }); // restore the source record
  });

  it('rejects download rows out of order', async () => {
    const rows = bundle.downloads.filter((d) => d.lid).slice(0, 2).reverse();
    expect((await api('/records/downloads', { method: 'POST', body: JSON.stringify({ rows }) })).status).toBe(400);
  });
});

describe('invites', () => {
  it('issues one-time links for imported users without a password', async () => {
    await post('/records/users', { rows: [{ id: 3, username: 'guest', email: 'guest@example.com', role: 'editor', is_active: 1 }] });
    const first = await post<{ invites: { username: string; url: string; expires_at: string }[] }>('/invites', {});
    expect(first.invites.map((i) => i.username)).toEqual(['guest']); // reporter is inactive, the admin has a password
    const url = new URL(first.invites[0].url);
    expect(url.origin).toBe('https://podkit.test');
    const token = url.pathname.replace('/admin/password/', '');
    const row = (await env.DB.prepare('SELECT purpose, expires_at, used_at FROM user_tokens WHERE token_hash = ?')
      .bind(await sha256Hex(token)).first<Row>())!;
    expect(row.purpose).toBe('invite');
    expect(Date.parse(row.expires_at as string) - Date.now()).toBeGreaterThan(6.9 * 86400_000);

    // A second call replaces the link
    await post('/invites', {});
    expect(await env.DB.prepare('SELECT 1 FROM user_tokens WHERE token_hash = ?').bind(await sha256Hex(token)).first()).toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM user_tokens WHERE purpose = 'invite' AND used_at IS NULL")).toBe(1);
  });
});

describe('media', () => {
  it('uploads small files with checksum metadata and lists them', async () => {
    const body = new TextEncoder().encode('hello audio');
    const sha = await sha256Hex('hello audio');
    const res = await api('/media/object?key=one.mp3', {
      method: 'PUT',
      body,
      headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': String(body.byteLength), 'X-Sha256': sha, 'X-Mtime': '1700000000' },
    });
    expect(res.status).toBe(200);
    const obj = (await env.MEDIA.head('one.mp3'))!;
    expect(obj.httpMetadata?.contentType).toBe('audio/mpeg');
    expect(obj.customMetadata).toMatchObject({ sha256: sha, mtime: '1700000000' });
    const list = (await (await api('/media/list')).json()) as { objects: { key: string; size: number; sha256: string }[] };
    expect(list.objects.find((o) => o.key === 'one.mp3')).toMatchObject({ size: body.byteLength, sha256: sha });
  });

  it('rejects a wrong checksum', async () => {
    const body = new TextEncoder().encode('corrupted');
    const res = await api('/media/object?key=bad.mp3', {
      method: 'PUT', body, headers: { 'Content-Length': String(body.byteLength), 'X-Sha256': await sha256Hex('original') },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await env.MEDIA.head('bad.mp3')).toBeNull();
  });

  it('uploads big files in parts and can resume', async () => {
    const key = 'episodes/big.mp3';
    const part1 = new Uint8Array(5 * 1024 * 1024).fill(7);
    const part2 = new Uint8Array(1234).fill(9);
    const { upload_id } = await post<{ upload_id: string }>('/media/multipart/create', { key, content_type: 'audio/mpeg', mtime: 1, size: part1.length + part2.length });
    const put = async (n: number, data: Uint8Array) => {
      const r = await api(`/media/multipart/part?key=${encodeURIComponent(key)}&upload_id=${encodeURIComponent(upload_id)}&part=${n}`,
        { method: 'PUT', body: data, headers: { 'Content-Length': String(data.byteLength) } });
      expect(r.status).toBe(200);
      return ((await r.json()) as { etag: string }).etag;
    };
    const e1 = await put(1, part1);
    // ...the importer is interrupted here and resumes with the saved upload id and part 1's etag...
    const e2 = await put(2, part2);
    const done = await post<{ size: number }>('/media/multipart/complete', {
      key, upload_id, size: part1.length + part2.length, parts: [{ part_number: 2, etag: e2 }, { part_number: 1, etag: e1 }],
    });
    expect(done.size).toBe(part1.length + part2.length);
    expect((await env.MEDIA.head(key))!.size).toBe(part1.length + part2.length);
  });

  it('refuses unsafe keys', async () => {
    for (const key of ['../etc/passwd', '/abs.mp3', 'a//b.mp3', 'tmp/x.mp3', 'backups/db.sql']) {
      const res = await api(`/media/object?key=${encodeURIComponent(key)}`, { method: 'PUT', body: 'x', headers: { 'Content-Length': '1' } });
      expect(res.status, key).toBe(400);
    }
  });
});

describe('delta import and lock', () => {
  it('catches up downloads, social posts and YouTube without duplicates', async () => {
    const before = await snapshot();
    const extra = { ...delta.downloads.find((d) => d.source === 'media')!, lid: 1000, ts: '2026-11-27T13:00:00Z', date: '2026-11-27', hour: 13 };
    await post('/begin', { manifest: delta.manifest });
    await post('/records/youtube_videos', { rows: delta.youtube_videos });
    await post('/records/social_posts', { rows: delta.social_posts.map((p) => ({ ...p, status: 'cancelled' })) });
    await post('/downloads/youtube-reset', { from: delta.manifest.youtube_from });
    const r = await post<{ written: number; skipped: number }>('/records/downloads', { rows: [...delta.downloads.filter((d) => d.source === 'media'), extra, ...delta.downloads.filter((d) => d.source === 'youtube')] });
    expect(r.skipped).toBe(1); // already imported by the full run
    const after = await snapshot();
    expect(after.media).toBe(before.media + 1);
    expect(after.youtube).toBe(before.youtube); // replaced, not doubled
    expect(after.social).toBe(before.social);
    expect((await env.DB.prepare('SELECT status FROM social_posts WHERE id = 2').first<Row>())!.status).toBe('cancelled');
  });

  it('finish --lock restores paused integrations and closes the API', async () => {
    const r = await post<{ restored: string[]; locked: boolean; missing_media: string[]; scheduled_episodes: Row[] }>('/finish', { lock: true });
    expect(r.locked).toBe(true);
    expect(r.restored.sort()).toEqual(['social_settings.backfill_enabled', 'social_settings.omnipost.enabled', 'youtube.enabled']);
    expect(r.missing_media).toContain('two.mp3');
    expect(r.scheduled_episodes.map((e) => e.slug)).toEqual(['three']);
    const social = await getSetting<{ omnipost: { enabled: boolean }; backfill_enabled: boolean }>(env.DB, 'social_settings', {} as never);
    expect(social.omnipost.enabled).toBe(true);
    expect(social.backfill_enabled).toBe(true);
    expect((await getSetting<{ enabled: boolean }>(env.DB, 'youtube', {} as never)).enabled).toBe(true);

    expect((await api('/records/episodes', { method: 'POST', body: JSON.stringify({ rows: [] }) })).status).toBe(410);
    expect((await api('/media/list')).status).toBe(410);
    const st = (await (await api('/status')).json()) as { locked: boolean };
    expect(st.locked).toBe(true);
  });
});

describe('helpers', () => {
  it('maps legacy settings', async () => {
    const seal = async (s: string) => ({ $enc: `sealed:${s}` });
    const m = await mapLegacySettings({
      settings: {
        ai_settings: { provider: 'openai', openai_api_key_enc: 'gAAAA-undecryptable' }, cloudflare: { api_token: 'x', zone_id: 'z' }, import_state: {},
        podcastindex_feed_id: 9, podcastindex_last_ping: { status: 'true' },
        social_settings: { x: { token: 't' }, bluesky: { password: 'p' }, omnipost: { api_url: 'https://o' } },
      },
      secrets: [
        { path: ['ai_settings', 'openai_api_key_enc'], value: 'sk-1' },
        { path: ['podcastindex_api_secret'], value: 'pis' },
        { path: ['cloudflare', 'api_token'], value: 'cf' },
        { path: ['social_settings', 'omnipost', 'api_token_enc'], value: 'omni' },
        { path: ['vault', 'api_key_enc'], value: 'vk' },
      ],
    }, seal);
    expect(m.docs.ai_settings).toEqual({ provider: 'openai', openai_api_key: { $enc: 'sealed:sk-1' } });
    expect(m.docs.podcastindex).toEqual({ api_secret: { $enc: 'sealed:pis' }, feed_id: 9 });
    expect(m.docs).not.toHaveProperty('cloudflare');
    expect(m.docs).not.toHaveProperty('import_state');
    expect(m.dropped).toEqual({ cloudflare: { zone_id: 'z' } });
    expect(m.docs.podcastindex_last_ping).toEqual({ status: 'true' });
    expect(m.docs.social_settings).toEqual({ omnipost: { api_url: 'https://o', api_token_enc: { $enc: 'sealed:omni' } } });
    expect(m.docs.vault).toEqual({ api_key_enc: { $enc: 'sealed:vk' } });
    expect(m.sealed.sort()).toEqual(['ai_settings.openai_api_key', 'podcastindex.api_secret', 'social_settings.omnipost.api_token_enc', 'vault.api_key_enc']);
    expect(m.docs).not.toHaveProperty('analytics_qwa_script_url');
  });

  it('keeps an imported show on its old QWA script when it never set one', async () => {
    const seal = async (s: string) => ({ $enc: s });
    const old = await mapLegacySettings({ settings: { analytics_qwa_enabled: true, analytics_qwa_site: 'riffology.co' } }, seal);
    expect(old.docs.analytics_qwa_script_url).toBe(LEGACY_QWA_SCRIPT_URL);
    const own = await mapLegacySettings({ settings: { analytics_qwa_enabled: true, analytics_qwa_script_url: 'https://qwa.example.com/t.js' } }, seal);
    expect(own.docs.analytics_qwa_script_url).toBe('https://qwa.example.com/t.js');
  });

  const feed = (items: string, image = 'https://s.example/cdn/podcast/cover.jpg?v=1') => `<?xml version="1.0"?>
<rss><channel><title>Show &amp; Co</title><image><url>${image}</url><title>Show &amp; Co</title></image>
<itunes:image href="${image}" /><podcast:guid>pg</podcast:guid>${items}</channel></rss>`;
  const item = (guid: string, o: { len?: number; date?: string; img?: string; title?: string } = {}) =>
    `<item><title><![CDATA[${o.title ?? 'Ep ' + guid}]]></title><guid isPermaLink="false">${guid}</guid>` +
    `<pubDate>${o.date ?? 'Mon, 19 Oct 2026 05:00:00 +0000'}</pubDate>` +
    `<enclosure url="https://s.example/media/${guid}.mp3" length="${o.len ?? 100}" type="audio/mpeg" />` +
    `<itunes:image href="${o.img ?? `https://s.example/cdn/${guid}.jpg?v=5`}" /></item>`;

  it('compares feeds the way podcast apps see them', () => {
    const old = parseFeed(feed(item('a') + item('b')));
    expect(old.title).toBe('Show & Co');
    expect(old.items[0]).toMatchObject({ guid: 'a', title: 'Ep a', enclosureLength: '100', itunesImage: 'https://s.example/cdn/a.jpg?v=5' });
    expect(compareFeeds(old, parseFeed(feed(item('a') + item('b')))).errors).toEqual([]);

    const changed = parseFeed(feed(item('a', { len: 101, img: 'https://s.example/cdn/a.jpg?v=6' }) + item('c'), 'https://s.example/cdn/podcast/cover.jpg?v=2'));
    const d = compareFeeds(old, changed);
    expect(d.errors.join('\n')).toMatch(/enclosure length/);
    expect(d.errors.join('\n')).toMatch(/item a itunes:image/);
    expect(d.errors.join('\n')).toMatch(/channel itunes:image/);
    expect(d.errors.join('\n')).toMatch(/item b .* missing/);
    expect(d.errors.join('\n')).toMatch(/item c .* not the old one/);

    const sameTime = compareFeeds(old, parseFeed(feed(item('a', { date: 'Mon, 19 Oct 2026 05:00:00 GMT' }) + item('b'))));
    expect(sameTime.errors).toEqual([]);
    expect(sameTime.notes.join()).toMatch(/pubDate written differently/);
    const shifted = compareFeeds(old, parseFeed(feed(item('a', { date: 'Mon, 19 Oct 2026 04:00:00 +0000' }) + item('b'))));
    expect(shifted.errors.join()).toMatch(/pubDate/);
  });

  it('converts old speaker names to a mapping', () => {
    expect(speakersFromLegacy({})).toEqual({});
    expect(speakersFromLegacy(null)).toEqual({});
    expect(speakersFromLegacy({ names: ['Chris', '', 'Neil'], detected: [], utterance_count: 0 }))
      .toEqual({ names: ['Chris', '', 'Neil'], detected: [], utterance_count: 0, mapping: { A: 'Chris', C: 'Neil' } });
    expect(speakersFromLegacy({ names: ['Chris'], mapping: { A: 'Christopher' } }).mapping).toEqual({ A: 'Christopher' });
  });

  it('batches by rows and bytes and splits files into equal parts', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ i, pad: 'x'.repeat(100) }));
    const out: number[] = [];
    for await (const b of batches(rows, { maxRows: 4, maxBytes: 1_000_000 })) out.push(b.length);
    expect(out).toEqual([4, 4, 2]);
    const small: number[] = [];
    for await (const b of batches(rows, { maxRows: 100, maxBytes: 300 })) small.push(b.length);
    expect(small.every((n) => n <= 2)).toBe(true);
    expect(partRanges(10, 4)).toEqual([{ part: 1, start: 0, end: 4 }, { part: 2, start: 4, end: 8 }, { part: 3, start: 8, end: 10 }]);
  });
});
