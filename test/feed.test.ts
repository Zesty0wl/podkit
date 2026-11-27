import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { renderFeed } from '../src/worker/feed/index';
import { buildAnalyticsUrl } from '../src/worker/feed/generator';
import { pyFloatRepr, stripHtml } from '../src/worker/feed/xml';
import riffology from './fixtures/feed/riffology.json';
import riffologyXml from './fixtures/feed/riffology.xml?raw';
import synthetic from './fixtures/feed/synthetic.json';
import syntheticXml from './fixtures/feed/synthetic.xml?raw';
import minimal from './fixtures/feed/minimal.json';
import minimalXml from './fixtures/feed/minimal.xml?raw';

// Expected XML files are the live Riffology feed (Docker PodKit, 18 Nov 2026) and, for the
// synthetic fixtures, the output of Docker PodKit's own Python generator on the same data.

type Fixture = { podcast: Record<string, unknown>; settings: Record<string, unknown>; episodes: Record<string, unknown>[] };

const FEED = 'https://podkit.test/feed.xml';

async function load(fx: Fixture) {
  const db = env.DB;
  const p = Object.entries(fx.podcast);
  const stmts = [
    db.prepare('DELETE FROM episodes'),
    db.prepare('DELETE FROM settings'),
    db.prepare(`UPDATE podcast SET ${p.map(([k]) => `${k} = ?`).join(', ')} WHERE id = 1`).bind(...p.map(([, v]) => v as never)),
    ...Object.entries(fx.settings).map(([k, v]) =>
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, '2026-01-01T00:00:00Z')").bind(k, JSON.stringify(v)),
    ),
    ...fx.episodes.map((e) => {
      const cols = Object.keys(e);
      return db
        .prepare(`INSERT INTO episodes (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .bind(...cols.map((c) => e[c] as never));
    }),
  ];
  await db.batch(stmts);
}

/** Only time-dependent values differ between runs. */
function normalise(xml: string): string {
  return xml
    .replace(/<lastBuildDate>[^<]*<\/lastBuildDate>/, '<lastBuildDate />')
    .replace(/<copyright>© \d{4} /, '<copyright>© YEAR ');
}

function firstDifference(a: string, b: string): string {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `at ${i}:\n  got:  ${JSON.stringify(a.slice(Math.max(0, i - 120), i + 120))}\n  want: ${JSON.stringify(b.slice(Math.max(0, i - 120), i + 120))}`;
}

function expectSameFeed(got: string, want: string) {
  const g = normalise(got);
  const w = normalise(want);
  if (g !== w) expect.fail(`feed differs ${firstDifference(g, w)}`);
}

describe('feed parity with Docker PodKit', () => {
  it('reproduces the live Riffology feed byte for byte', async () => {
    await load(riffology as Fixture);
    const res = await exports.default.fetch(FEED);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/xml; charset=utf-8');
    const body = await res.text();
    expectSameFeed(body, riffologyXml);
    // lastBuildDate is the newest data change, and matches Last-Modified.
    expect(res.headers.get('Last-Modified')).toBe('Fri, 27 Nov 2026 11:43:02 GMT');
    expect(body).toContain('<lastBuildDate>Fri, 27 Nov 2026 11:43:02 +0000</lastBuildDate>');
  });

  it('matches the Python generator on a synthetic show (P2.0 tags, prefixes, filters, escaping)', async () => {
    await load(synthetic as Fixture);
    const res = await exports.default.fetch(FEED);
    const body = await res.text();
    expectSameFeed(body, syntheticXml);
    // Drafts, archived, future-scheduled and audio-less episodes are left out.
    for (const slug of ['ep-4', 'ep-5', 'ep-6', 'ep-7']) expect(body).not.toContain(`/episode/${slug}<`);
  });

  it('matches the Python generator on a bare show (only the namespaces in use are declared)', async () => {
    await load(minimal as Fixture);
    const body = await (await exports.default.fetch(FEED)).text();
    expectSameFeed(body, minimalXml);
    expect(body).not.toContain('xmlns:podcast');
    expect(body).not.toContain('xmlns:content');
  });
});

describe('feed HTTP behaviour', () => {
  beforeEach(async () => {
    await load(synthetic as Fixture);
  });

  it('sends a stable strong ETag, Last-Modified and Cache-Control', async () => {
    const a = await exports.default.fetch(FEED);
    const b = await exports.default.fetch(FEED);
    expect(a.headers.get('ETag')).toMatch(/^"[0-9a-f]{32}"$/);
    expect(a.headers.get('ETag')).toBe(b.headers.get('ETag'));
    expect(await a.text()).toBe(await b.text());
    expect(a.headers.get('Cache-Control')).toBe('public, max-age=300');
    // Newest change: the show settings edit on 1 March.
    expect(a.headers.get('Last-Modified')).toBe('Sun, 01 Mar 2026 10:00:00 GMT');
  });

  it('answers conditional requests with 304', async () => {
    const first = await exports.default.fetch(FEED);
    const etag = first.headers.get('ETag')!;
    const lm = first.headers.get('Last-Modified')!;
    await first.arrayBuffer();

    const r1 = await exports.default.fetch(FEED, { headers: { 'If-None-Match': `"nope", W/${etag}` } });
    expect(r1.status).toBe(304);
    expect(r1.headers.get('ETag')).toBe(etag);
    expect(await r1.text()).toBe('');

    const r2 = await exports.default.fetch(FEED, { headers: { 'If-Modified-Since': lm } });
    expect(r2.status).toBe(304);

    // If-None-Match wins over If-Modified-Since.
    const r3 = await exports.default.fetch(FEED, { headers: { 'If-None-Match': '"stale"', 'If-Modified-Since': lm } });
    expect(r3.status).toBe(200);
    await r3.arrayBuffer();

    const r4 = await exports.default.fetch(FEED, { headers: { 'If-Modified-Since': 'Sat, 31 Jan 2026 00:00:00 GMT' } });
    expect(r4.status).toBe(200);
    await r4.arrayBuffer();
  });

  it('supports HEAD', async () => {
    const get = await exports.default.fetch(FEED);
    await get.arrayBuffer();
    const head = await exports.default.fetch(FEED, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('ETag')).toBe(get.headers.get('ETag'));
    expect(await head.text()).toBe('');
  });

  it('shows an edit straight away with a new ETag and Last-Modified', async () => {
    const before = await exports.default.fetch(FEED);
    await before.arrayBuffer();
    await env.DB.prepare("UPDATE episodes SET title = 'Renamed', updated_at = '2026-11-01T09:30:00Z' WHERE id = 2").run();
    const after = await exports.default.fetch(FEED);
    expect(after.headers.get('ETag')).not.toBe(before.headers.get('ETag'));
    expect(after.headers.get('Last-Modified')).toBe('Sun, 01 Nov 2026 09:30:00 GMT');
    expect(await after.text()).toContain('<title>Renamed</title>');
  });

  it('redirects when the feed has moved', async () => {
    await env.DB.prepare(
      "UPDATE podcast SET feed_redirect_enabled = 1, feed_redirect_url = 'https://elsewhere.example/rss', feed_redirect_type = 302",
    ).run();
    const r = await exports.default.fetch(FEED, { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.get('Location')).toBe('https://elsewhere.example/rss');

    await env.DB.prepare('UPDATE podcast SET feed_redirect_type = 999').run();
    const r2 = await exports.default.fetch(FEED, { redirect: 'manual' });
    expect(r2.status).toBe(301);

    // A redirect with no URL is ignored, as in Docker PodKit.
    await env.DB.prepare("UPDATE podcast SET feed_redirect_url = ''").run();
    const r3 = await exports.default.fetch(FEED, { redirect: 'manual' });
    expect(r3.status).toBe(200);
    await r3.arrayBuffer();
  });

  it('falls back to the request origin when no base URL is set', async () => {
    await env.DB.prepare("UPDATE podcast SET base_url = ''").run();
    const body = await (await exports.default.fetch('https://show.example.net/feed.xml')).text();
    expect(body).toContain('<atom:link href="https://show.example.net/feed.xml"');
    expect(body).toContain('/show.example.net/media/ep-2.mp3"');
  });
});

describe('renderFeed', () => {
  it('evaluates scheduled episodes at the given time', async () => {
    await load(synthetic as Fixture);
    const now = await renderFeed(env);
    expect(now.episodeCount).toBe(4);
    expect(now.lastModified.toISOString()).toBe('2026-03-01T10:00:00.000Z');
    const later = await renderFeed(env, { now: new Date('2100-01-01T00:00:00Z') });
    expect(later.episodeCount).toBe(5);
    expect(later.xml).toContain('<guid isPermaLink="false">guid-4</guid>');
    expect(later.lastModified.toISOString()).toBe('2099-01-01T05:00:00.000Z');
    expect(later.etag).not.toBe(now.etag);
  });

  it('reports a configured redirect without following it', async () => {
    await load(synthetic as Fixture);
    await env.DB.prepare("UPDATE podcast SET feed_redirect_enabled = 1, feed_redirect_url = 'https://x.example/feed'").run();
    const f = await renderFeed(env);
    expect(f.redirect).toEqual({ url: 'https://x.example/feed', status: 301 });
    expect(f.xml.startsWith("<?xml version='1.0' encoding='utf-8'?>\n<rss")).toBe(true);
  });
});

describe('feed helpers', () => {
  it('builds analytics prefixes like Docker PodKit', () => {
    const media = 'https://show.example/media/ep.mp3';
    expect(buildAnalyticsUrl(media, false, '', false, '')).toBe('https://show.example/media/ep.mp3');
    expect(buildAnalyticsUrl('http://show.example/media/ep.mp3', false, '', false, '')).toBe('https://show.example/media/ep.mp3');
    expect(buildAnalyticsUrl(media, true, 'https://op3.dev/e/', false, '')).toBe('https://op3.dev/e/show.example/media/ep.mp3');
    expect(buildAnalyticsUrl(media, false, '', true, 'https://dts.podtrac.com/redirect.mp3/')).toBe(
      'https://dts.podtrac.com/redirect.mp3/show.example/media/ep.mp3',
    );
    expect(buildAnalyticsUrl(media, true, 'op3.dev/e', true, 'dts.podtrac.com/redirect.mp3')).toBe(
      'https://op3.dev/e/dts.podtrac.com/redirect.mp3/show.example/media/ep.mp3',
    );
  });

  it('formats numbers like Python str()', () => {
    expect(pyFloatRepr(1394)).toBe('1394.0');
    expect(pyFloatRepr(81.3)).toBe('81.3');
    expect(pyFloatRepr(0.00001)).toBe('1e-05');
    expect(pyFloatRepr(1e16)).toBe('1e+16');
    expect(pyFloatRepr(123456789012345.6)).toBe('123456789012345.6');
  });

  it('strips HTML to at most 400 characters', () => {
    expect(stripHtml('<p>a &amp;&nbsp;b</p>\n\n<p>c</p>')).toBe('a & b c');
    const s = stripHtml('x'.repeat(500));
    expect(s.length).toBe(400);
    expect(s.endsWith('...')).toBe(true);
  });
});
