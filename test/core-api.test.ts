import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { bufferReader, readAudioInfo } from '../src/worker/api/core/audio-meta';
import { correctDescriptionMeta, resolveSchedule } from '../src/worker/api/core/episodes';
import { slugify } from '../src/worker/api/core/text';
import { parseFeed, podcastGuidFor } from '../src/worker/api/import-feed';
import { sniffImage } from '../src/worker/api/core/images';
import { toVtt } from '../src/worker/api/core/transcripts';

const BASE = 'https://podkit.test';

/** Minimal cookie-jar client that passes the same-origin CSRF check. */
function client() {
  let cookie = '';
  return async (path: string, init: RequestInit & { json?: unknown } = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Sec-Fetch-Site', 'same-origin');
    headers.set('CF-Connecting-IP', '203.0.113.9');
    if (cookie) headers.set('Cookie', cookie);
    let body = init.body;
    if (init.json !== undefined) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(init.json);
    }
    const res = await exports.default.fetch(`${BASE}${path}`, { ...init, headers, body });
    const set = res.headers.get('Set-Cookie');
    if (set) {
      const m = /pk_session=([^;]*)/.exec(set);
      if (m) cookie = m[1] ? `pk_session=${m[1]}` : '';
    }
    return res;
  };
}

/** A CBR MPEG-1 Layer III file: 128 kbps, 44.1 kHz, `frames` frames of 417 bytes. */
function fakeMp3(frames: number): Uint8Array {
  const id3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 10, ...new Array(10).fill(0)]);
  const frame = new Uint8Array(417);
  frame.set([0xff, 0xfb, 0x90, 0x00]);
  const out = new Uint8Array(id3.length + frames * 417);
  out.set(id3);
  for (let i = 0; i < frames; i++) out.set(frame, id3.length + i * 417);
  return out;
}

function fakeM4a(seconds: number): Uint8Array {
  const box = (type: string, payload: number[]) => {
    const size = 8 + payload.length;
    return [(size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255, ...[...type].map((ch) => ch.charCodeAt(0)), ...payload];
  };
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const ftyp = box('ftyp', [...'M4A '].map((ch) => ch.charCodeAt(0)).concat([0, 0, 0, 0]));
  const mdat = box('mdat', new Array(64).fill(0));
  const mvhd = box('mvhd', [0, 0, 0, 0, ...u32(0), ...u32(0), ...u32(1000), ...u32(seconds * 1000), ...new Array(80).fill(0)]);
  const moov = box('moov', mvhd);
  return new Uint8Array([...ftyp, ...mdat, ...moov]);
}

describe('core helpers', () => {
  it('slugifies like Docker PodKit', () => {
    expect(slugify('RIFF - 97 - Sepultura - Chaos A.D.')).toBe('riff-97-sepultura-chaos-ad');
    expect(slugify('Mötley Crüe: Dr. Feelgood!')).toBe('motley-crue-dr-feelgood');
  });

  it('reads MP3 and M4A durations', async () => {
    const mp3 = fakeMp3(1000);
    const a = await readAudioInfo(bufferReader(mp3), mp3.byteLength);
    expect(a.format).toBe('mp3');
    expect(a.duration).toBe(26); // 1000 * 1152 / 44100
    const m4a = fakeM4a(3723);
    const b = await readAudioInfo(bufferReader(m4a), m4a.byteLength);
    expect(b).toMatchObject({ format: 'mp4', duration: 3723, mime: 'audio/x-m4a' });
  });

  it('corrects the show-notes metadata block', () => {
    const html = '<p><strong>Duration:</strong> ~1 minutes<br><strong>Release:</strong> Not scheduled</p>';
    const out = correctDescriptionMeta(html, { duration_seconds: 5640, published_at: '2026-06-22T04:00:00Z', status: 'scheduled' }, 'Europe/London');
    expect(out).toBe('<p><strong>Duration:</strong> ~94 minutes<br><strong>Release:</strong> 22 June 2026</p>');
  });

  it('schedules in the show timezone and requires audio', () => {
    const ep = { status: 'draft' as const, published_at: null, audio_key: 'a.mp3' };
    const r = resolveSchedule(ep, { status: 'scheduled', published_at_local: '2030-07-01T09:00' }, 'Europe/London', { audioPending: false, now: '2026-11-27T00:00:00Z' });
    expect(r).toEqual({ status: 'scheduled', published_at: '2030-07-01T08:00:00Z' });
    expect(() => resolveSchedule({ ...ep, audio_key: null }, { status: 'published' }, 'Europe/London', { audioPending: false })).toThrow(/audio/);
    const d = resolveSchedule({ ...ep, audio_key: null }, { status: 'published' }, 'Europe/London', { audioPending: true, now: '2026-11-27T00:00:00Z' });
    expect(d.status).toBe('draft');
    expect(d.deferred).toEqual({ status: 'published', published_at: '2026-11-27T00:00:00Z' });
  });

  it('parses RSS feeds for import', async () => {
    const xml = `<?xml version="1.0"?>
      <rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:pod="https://podcastindex.org/namespace/1.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
      <channel><title>Test &amp; Show</title><link>https://example.com</link><language>en-gb</language>
        <itunes:author>Neil</itunes:author><itunes:image href="https://example.com/art.jpg"/>
        <itunes:category text="Music"><itunes:category text="Music History"/></itunes:category>
        <pod:guid>abc-123</pod:guid>
        <item><title>Ep 1</title><guid isPermaLink="false">guid-1</guid><pubDate>Mon, 19 Oct 2026 05:00:00 GMT</pubDate>
          <content:encoded><![CDATA[<p>Hello <b>world</b></p>]]></content:encoded>
          <enclosure url="https://example.com/1.mp3" length="1234" type="audio/mpeg"/>
          <itunes:duration>01:02:03</itunes:duration><itunes:episode>7</itunes:episode>
          <pod:transcript url="https://example.com/1.vtt" type="text/vtt"/></item>
        <item><title>No audio</title><guid>guid-2</guid></item>
      </channel></rss>`;
    const f = parseFeed(xml);
    expect(f.podcast).toMatchObject({ title: 'Test & Show', guid: 'abc-123', author: 'Neil', artwork_url: 'https://example.com/art.jpg' });
    expect(f.podcast.categories).toEqual([{ category: 'Music', subcategory: 'Music History' }]);
    expect(f.episodes).toHaveLength(1);
    expect(f.episodes[0]).toMatchObject({
      guid: 'guid-1',
      description: '<p>Hello <b>world</b></p>',
      duration: 3723,
      episode_number: 7,
      published_at: '2026-10-19T05:00:00Z',
      transcript_url: 'https://example.com/1.vtt',
    });
    expect(await podcastGuidFor('https://mp3s.nashownotes.com/pc20rss.xml')).toBe('917393e3-1b1e-5cef-ace4-edaa54e1f810');
  });

  it('sniffs image sizes and converts SRT', () => {
    const png = new Uint8Array(32);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 5, 0x78, 0, 0, 5, 0x78]);
    expect(sniffImage(png)).toEqual({ format: 'image/png', width: 1400, height: 1400 });
    expect(toVtt('1\n00:00:01,000 --> 00:00:02,500\nHi\n', 'a.srt')).toBe('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\nHi\n');
  });
});

describe('core API', () => {
  const admin = client();
  let episodeId = 0;

  beforeAll(async () => {
    // Without the deployment's SECRET_KEY nobody can claim a fresh deployment.
    const anon = client();
    expect((await anon('/api/auth/setup', { method: 'POST', json: { email: 'evil@example.com', password: 'correct horse battery' } })).status).toBe(403);
    expect((await anon('/api/auth/setup', { method: 'POST', json: { email: 'evil@example.com', password: 'correct horse battery', secret_key: 'guess' } })).status).toBe(403);
    const res = await admin('/api/auth/setup', { method: 'POST', json: { email: 'admin@example.com', password: 'correct horse battery', secret_key: env.SECRET_KEY } });
    expect(res.status).toBe(200);
  });

  it('reports the session and refuses a second setup', async () => {
    const me = await (await admin('/api/auth/me')).json<{ user: { role: string }; needs_setup: boolean; podcast: { setup_completed: boolean } }>();
    expect(me.user.role).toBe('admin');
    expect(me.needs_setup).toBe(false);
    expect(me.podcast.setup_completed).toBe(false);
    const again = await client()('/api/auth/setup', { method: 'POST', json: { email: 'x@example.com', password: 'another password' } });
    expect(again.status).toBe(409);
  });

  it('refuses cross-site writes', async () => {
    const res = await exports.default.fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ email: 'admin@example.com', password: 'correct horse battery' }),
    });
    expect(res.status).toBe(403);
  });

  it('rate-limits failed sign-ins', async () => {
    const anon = client();
    let last = 0;
    for (let i = 0; i < 11; i++) {
      last = (await anon('/api/auth/login', { method: 'POST', json: { email: 'nobody@example.com', password: 'wrong password' } })).status;
    }
    expect(last).toBe(429);
    const ok = await anon('/api/auth/login', { method: 'POST', json: { email: 'admin@example.com', password: 'correct horse battery' } });
    expect(ok.status).toBe(200);
  });

  it('sets up the show', async () => {
    const res = await admin('/api/podcast/setup', {
      method: 'POST',
      json: { title: 'Riffs', author: 'Neil', categories: [{ category: 'Music', subcategory: 'Music History' }, 'Bogus'], timezone: 'Europe/London' },
    });
    expect(res.status).toBe(200);
    const { podcast } = await res.json<{ podcast: { title: string; setup_completed: boolean; categories: unknown; guid: string } }>();
    expect(podcast).toMatchObject({ title: 'Riffs', setup_completed: true, categories: [{ category: 'Music', subcategory: 'Music History' }] });
    expect(podcast.guid).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('invites a user who sets a password from the link', async () => {
    const res = await admin('/api/users', { method: 'POST', json: { username: 'Chris', email: 'chris@example.com', role: 'editor' } });
    expect(res.status).toBe(201);
    const { link, user } = await res.json<{ link: { url: string; purpose: string }; user: { id: number; has_password: boolean } }>();
    expect(link.purpose).toBe('invite');
    expect(user.has_password).toBe(false);
    const token = link.url.split('/').pop()!;
    const chris = client();
    expect(await (await chris(`/api/auth/password/${token}`)).json()).toMatchObject({ valid: true, purpose: 'invite', email: 'chris@example.com' });
    const set = await chris(`/api/auth/password/${token}`, { method: 'POST', json: { password: 'chris password 1' } });
    expect(set.status).toBe(200);
    expect((await (await chris('/api/auth/me')).json<{ user: { role: string } }>()).user.role).toBe('editor');
    // Single use.
    expect((await chris(`/api/auth/password/${token}`, { method: 'POST', json: { password: 'other password' } })).status).toBe(400);
    // Editors can't manage users.
    expect((await chris('/api/users')).status).toBe(403);
  });

  it('keeps the last admin', async () => {
    const { users, me } = await (await admin('/api/users')).json<{ users: { id: number }[]; me: number }>();
    expect(users.length).toBe(2);
    expect((await admin(`/api/users/${me}`, { method: 'PATCH', json: { role: 'editor' } })).status).toBe(400);
    expect((await admin(`/api/users/${me}`, { method: 'DELETE' })).status).toBe(400);
  });

  it('creates and edits an episode', async () => {
    const res = await admin('/api/episodes', { method: 'POST', json: { title: 'RIFF 1 - Pilot' } });
    expect(res.status).toBe(201);
    const { episode } = await res.json<{ episode: { id: number; slug: string; guid: string; status: string } }>();
    episodeId = episode.id;
    expect(episode).toMatchObject({ slug: 'riff-1-pilot', status: 'draft' });
    const dupe = await (await admin('/api/episodes', { method: 'POST', json: { title: 'RIFF 1 - Pilot' } })).json<{ episode: { slug: string; id: number } }>();
    expect(dupe.episode.slug).toBe('riff-1-pilot-2');
    expect((await admin(`/api/episodes/${dupe.episode.id}`, { method: 'DELETE' })).status).toBe(200);

    const noAudio = await admin(`/api/episodes/${episodeId}`, { method: 'PATCH', json: { status: 'published' } });
    expect(noAudio.status).toBe(400);
    const upd = await admin(`/api/episodes/${episodeId}`, {
      method: 'PATCH',
      json: { title: 'RIFF 1 - The Pilot', episode_number: 1, season_number: 1, persons: [{ name: 'Guest', role: 'guest' }], description: '<p>Hi</p>' },
    });
    const body = await upd.json<{ episode: { slug: string; guid: string; persons: unknown[] } }>();
    expect(body.episode.slug).toBe('riff-1-the-pilot');
    expect(body.episode.guid).toBe(episode.guid);
    expect(body.episode.persons).toEqual([{ name: 'Guest', role: 'guest' }]);
  });

  it('uploads audio in parts and reads its duration', async () => {
    const mp3 = fakeMp3(2000);
    const create = await admin('/api/uploads', { method: 'POST', json: { purpose: 'audio', episode_id: episodeId, filename: 'pilot.mp3', content_type: 'audio/mpeg', size: mp3.byteLength } });
    expect(create.status).toBe(201);
    const up = await create.json<{ id: string; key: string; part_size: number }>();
    // Unreleased audio gets an unguessable key.
    expect(up.key).toMatch(/^audio\/riff-1-the-pilot-[a-z2-9]{10}\.mp3$/);
    const put = await admin(`/api/uploads/${up.id}/parts/1`, { method: 'PUT', body: mp3 });
    expect(put.status).toBe(200);
    const status = await (await admin(`/api/uploads/${up.id}`)).json<{ parts: unknown[] }>();
    expect(status.parts).toHaveLength(1);
    const done = await admin(`/api/uploads/${up.id}/complete`, { method: 'POST', json: {} });
    expect(done.status).toBe(200);
    const { episode } = await done.json<{ episode: { audio_key: string; audio_size: number; duration_seconds: number; audio_mime_type: string } }>();
    expect(episode).toMatchObject({ audio_key: up.key, audio_size: mp3.byteLength, duration_seconds: 52, audio_mime_type: 'audio/mpeg' });
    expect(await env.MEDIA.head(up.key)).not.toBeNull();
  });

  it('schedules in show time and lists with counts', async () => {
    const res = await admin(`/api/episodes/${episodeId}`, { method: 'PATCH', json: { status: 'scheduled', published_at_local: '2030-07-01T09:00' } });
    expect(res.status).toBe(200);
    const { episode } = await res.json<{ episode: { status: string; published_at: string; published_local: string } }>();
    expect(episode).toMatchObject({ status: 'scheduled', published_at: '2030-07-01T08:00:00Z', published_local: '2030-07-01T09:00' });
    const list = await (await admin('/api/episodes?q=pilot')).json<{ episodes: { id: number }[]; counts: Record<string, number>; total: number }>();
    expect(list.total).toBe(1);
    expect(list.counts.scheduled).toBe(1);
  });

  it('stores transcripts and rejects small artwork', async () => {
    const vtt = await admin(`/api/episodes/${episodeId}/transcript`, { method: 'PUT', body: 'WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n', headers: { 'Content-Type': 'text/vtt' } });
    expect(vtt.status).toBe(200);
    expect(await (await admin(`/api/episodes/${episodeId}/transcript`)).text()).toContain('Hello');
    const png = new Uint8Array(64);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 100, 0, 0, 0, 100]);
    const art = await admin(`/api/episodes/${episodeId}/artwork`, { method: 'POST', body: png, headers: { 'Content-Type': 'image/png' } });
    expect(art.status).toBe(400);
    expect((await art.json<{ error: string }>()).error).toMatch(/1400/);
  });

  it('saves distribution and website settings', async () => {
    const d = await admin('/api/podcast/distribution', {
      method: 'PUT',
      json: { links: [{ id: 'apple', url: 'https://podcasts.apple.com/gb/podcast/x/id1691556696', show: true }, { id: 'spotify', url: '', show: true }] },
    });
    const dist = await d.json<{ itunes_show_id: string; links: { id: string; show: boolean }[] }>();
    expect(dist.itunes_show_id).toBe('1691556696');
    expect(dist.links.find((l) => l.id === 'spotify')!.show).toBe(false);
    // QWA has no default instance: the script URL is required.
    const noUrl = await admin('/api/podcast/website', { method: 'PUT', json: { analytics: { qwa_enabled: true, qwa_site: 'example.com' } } });
    expect(noUrl.status).toBe(400);
    const w = await admin('/api/podcast/website', {
      method: 'PUT',
      json: {
        theme: { preset: 'riffology', tokens: { accent: '#ff0000' } },
        analytics: { qwa_enabled: true, qwa_site: 'example.com', qwa_script_url: 'https://qwa.example.com/t.js' },
      },
    });
    expect(w.status).toBe(200);
    const site = await w.json<{ theme: { preset: string }; analytics: { qwa_enabled: boolean; qwa_script_url: string } }>();
    expect(site.theme.preset).toBe('riffology');
    expect(site.analytics.qwa_enabled).toBe(true);
    expect(site.analytics.qwa_script_url).toBe('https://qwa.example.com/t.js');
    // Clearing the URL while QWA is on is refused too.
    expect((await admin('/api/podcast/website', { method: 'PUT', json: { analytics: { qwa_script_url: '' } } })).status).toBe(400);
    const bad = await admin('/api/podcast/website', { method: 'PUT', json: { theme: { preset: 'default', tokens: { accent: 'red; } body {' } } } });
    expect(bad.status).toBe(400);
  });

  it('backs up and restores the database', async () => {
    const res = await admin('/api/backup', { method: 'POST', json: {} });
    expect(res.status).toBe(201);
    const { backup } = await res.json<{ backup: { key: string; counts: Record<string, number> } }>();
    expect(backup.counts.episodes).toBe(1);
    expect(backup.counts.users).toBe(2);
    await env.DB.prepare(`UPDATE episodes SET title = 'Changed'`).run();
    const bad = await admin('/api/backup/restore', { method: 'POST', json: { key: backup.key } });
    expect(bad.status).toBe(400);
    const r = await admin('/api/backup/restore', { method: 'POST', json: { key: backup.key, confirm: 'RESTORE' } });
    expect(r.status).toBe(200);
    const ep = await env.DB.prepare('SELECT title FROM episodes').first<{ title: string }>();
    expect(ep?.title).toBe('RIFF 1 - The Pilot');
    // Restoring replaces the users table, so everyone signs in again.
    expect((await admin('/api/backup')).status).toBe(401);
    await admin('/api/auth/login', { method: 'POST', json: { email: 'admin@example.com', password: 'correct horse battery' } });
    const list = await (await admin('/api/backup')).json<{ backups: unknown[] }>();
    expect(list.backups.length).toBe(2);
  });

  it('browses the activity log', async () => {
    const a = await client()('/api/activity');
    expect(a.status).toBe(401);
  });
});
