import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import {
  LEGACY_THEME_MAP, THEME_PRESETS, THEME_TOKENS, googleFontsUrl, legacyThemeConfig, parseNavLinks, resolveTheme,
  sanitizeCustomCss, themeCss,
} from '../src/shared/theme';
import { cleanEpisodeTitle, correctMetadataBlock, iso8601Duration, metaDescription } from '../src/worker/site/seo';
import { correctText, parseVtt } from '../src/worker/site/transcript';
import { sanitizeHtml } from '../src/worker/site/sanitize';
import { sha256Base64 } from '../src/worker/site/headers';
import { INLINE_JS } from '../src/worker/site/assets';
import { statsContact } from '../src/worker/site/stats-page';

const BASE = 'https://riffology.test';
const get = (path: string, init?: RequestInit) => exports.default.fetch(new Request(BASE + path, init));

const VTT = `WEBVTT

1
00:00:00.000 --> 00:00:04.000
<v A Speaker A>Welcome to Rifology, the show about albums.

2
00:00:04.000 --> 00:00:08.000
<v A Speaker A>Today it is The Downward Spiral.

3
00:00:08.500 --> 00:00:12.000
<v B Speaker B>Great record. <b>Huge</b> drums.
`;

async function seed() {
  const db = env.DB;
  await db.prepare(
    `UPDATE podcast SET title = ?, description = ?, author = ?, base_url = ?, artwork_key = ?, persons = ?,
       funding_url = ?, funding_text = ?, theme = ?, description_footer = ? WHERE id = 1`,
  ).bind(
    'Riffology <Test>',
    '<p>Iconic rock albums, <strong>one by one</strong>.</p><script>alert("show")</script>',
    'Neil & Chris',
    'https://riffology.co/',
    'podcast_cover.jpg',
    JSON.stringify([{ name: 'Neil', role: 'host', img: 'https://example.com/neil.jpg' }, { name: 'Chris', role: 'host' }]),
    'https://example.com/support',
    'Buy us a coffee',
    JSON.stringify(legacyThemeConfig('riffology')),
    '<p>Footer <a href="javascript:alert(1)">bad</a> <a href="https://riffology.co/">good</a></p>',
  ).run();

  const ins = db.prepare(
    `INSERT INTO episodes (id, title, slug, guid, description, audio_key, audio_size, duration_seconds, artwork_key,
       transcript_key, episode_number, season_number, status, published_at, transcript_speakers, soundbites, meta, persons)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  await db.batch([
    ins.bind(1, 'RIFF001 - Metallica - Master of Puppets', 'riff001-metallica', 'g1',
      '<h2>Episode Description</h2><p>Thrash at its peak.</p>', 'episodes/riff001.mp3', 1000, 3600, null, null,
      1, 1, 'published', '2025-01-10T12:00:00Z', '{}', '[]', '{}', '[]'),
    ins.bind(2, 'RIFF096 - NIN - The Downward Spiral <script>alert(1)</script>', 'riff096-nin', 'g2',
      '<p><strong>Hosts:</strong> Neil &amp; Chris<br><strong>Duration:</strong> ~1 minutes<br><strong>Release:</strong> Not scheduled</p>' +
      '<h2>Episode Description</h2><p>Industrial <em>masterpiece</em>.</p><img src="x" onerror="alert(1)"><iframe src="https://evil.test"></iframe></div></main>',
      'episodes/riff096.mp3', 2000, 5640, 'episodes/riff096.jpg', 'transcripts/riff096.vtt',
      96, 2, 'published', '2026-06-22T12:00:00Z',
      JSON.stringify({ mapping: { A: 'Neil', B: 'Chris' } }),
      JSON.stringify([{ startTime: 75, duration: 30, title: 'The drum sound' }]),
      JSON.stringify({ chapters: [{ startTime: 0, title: 'Intro' }, { startTime: 600, title: 'Side two' }] }),
      JSON.stringify([{ name: 'Guest Person', role: 'guest' }])),
    ins.bind(3, 'Draft episode', 'draft-ep', 'g3', '', 'episodes/draft.mp3', 0, 0, null, null,
      null, null, 'draft', null, '{}', '[]', '{}', '[]'),
    ins.bind(4, 'Future episode', 'future-ep', 'g4', '', 'episodes/future.mp3', 0, 0, null, null,
      null, null, 'scheduled', '2099-01-01T00:00:00Z', '{}', '[]', '{}', '[]'),
    ins.bind(5, 'Due scheduled episode', 'due-ep', 'g5', '<p>Went live on schedule.</p>', 'episodes/due.mp3', 0, 120, null, null,
      2, 1, 'scheduled', '2025-06-01T00:00:00Z', '{}', '[]', '{}', '[]'),
  ]);
  await db.batch([
    db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).bind('distribution', JSON.stringify({
      apple_url: 'https://podcasts.apple.com/podcast/id1', apple_show: true,
      spotify_url: 'https://open.spotify.com/show/x', spotify_show: false,
    })),
    db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).bind('distribution_overcast_url', JSON.stringify('https://overcast.fm/x')),
    db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).bind('distribution_overcast_show', 'true'),
    db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).bind('analytics', JSON.stringify({
      qwa_enabled: true, qwa_site: 'riffology.co', qwa_script_url: 'https://analytics.example.com/t.js',
      plausible_enabled: true, plausible_domain: 'x', plausible_script_url: 'https://plausible.example.com/s.js',
    })),
    db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).bind('transcript_glossary', JSON.stringify({ corrections: [{ from: 'Rifology', to: 'Riffology' }] })),
  ]);
  await env.MEDIA.put('transcripts/riff096.vtt', VTT);
}

beforeAll(seed);

describe('theme', () => {
  it('has a default preset and every preset only uses known, valid tokens', () => {
    expect(THEME_PRESETS[0].id).toBe('default');
    const keys = new Set(THEME_TOKENS.map((t) => t.key));
    for (const p of THEME_PRESETS) {
      for (const k of Object.keys(p.tokens)) expect(keys.has(k), `${p.id}.${k}`).toBe(true);
      const r = resolveTheme({ preset: p.id });
      expect(r.preset).toBe(p.id);
      for (const k of keys) expect(r.tokens[k], `${p.id} resolves ${k}`).toBeTypeOf('string');
      for (const [k, v] of Object.entries(p.tokens)) expect(r.tokens[k], `${p.id}.${k} is valid`).toBe(v);
    }
    for (const id of ['riffology', 'sonicboom', 'circularity']) expect(THEME_PRESETS.some((p) => p.id === id)).toBe(true);
  });

  it('applies overrides on top of the preset and rejects invalid values', () => {
    const r = resolveTheme({
      preset: 'riffology',
      tokens: { accent: '#00ff00', dark_accent: 'red;}</style><script>', radius: '999', heading_font: 'comic-sans', list_style: 'cards' },
      options: { show_search: false },
    });
    expect(r.tokens.accent).toBe('#00ff00');
    expect(r.tokens.dark_accent).toBe('#e63946');
    expect(r.tokens.radius).toBe('28');
    expect(r.tokens.heading_font).toBe('playfair-display');
    expect(r.tokens.list_style).toBe('cards');
    expect(r.tokens.show_search).toBe('false');
    expect(resolveTheme({ preset: 'nope' }).preset).toBe('default');
    expect(resolveTheme(null).preset).toBe('default');
  });

  it('builds CSS variables for light, dark and automatic modes', () => {
    const auto = themeCss(resolveTheme({ preset: 'default' }));
    expect(auto).toContain('--pk-accent:#4b4fd6');
    expect(auto).toContain('prefers-color-scheme:dark');
    const dark = themeCss(resolveTheme({ preset: 'riffology' }));
    expect(dark).toContain('--pk-bg:#0a0a0c');
    expect(dark).not.toContain('prefers-color-scheme');
    expect(googleFontsUrl(resolveTheme({ preset: 'riffology' }))).toContain('family=Playfair+Display:wght@700;900');
    expect(googleFontsUrl(resolveTheme({ preset: 'default', tokens: { heading_font: 'system', body_font: 'system' } }))).toBeNull();
  });

  it('maps legacy website_theme values to presets', () => {
    expect(LEGACY_THEME_MAP).toMatchObject({ classic: 'default', modern: 'studio', elegant: 'editorial', terminal: 'terminal', sonicboom: 'sonicboom', riffology: 'riffology' });
    expect(legacyThemeConfig('classic')).toEqual({ preset: 'default' });
    expect(legacyThemeConfig(undefined)).toEqual({ preset: 'default' });
    expect(legacyThemeConfig('SonicBoom').preset).toBe('sonicboom');
    const riff = legacyThemeConfig('riffology');
    expect(riff.tokens?.comments_remark42_site_id).toBe('riffology-podcast');
    expect(parseNavLinks(riff.tokens!.nav_links).map((l) => l.label)).toEqual(['Home', 'Stories', 'About', 'Podcast']);
    expect(parseNavLinks('Bad = javascript:alert(1)\nOk = /podcast')).toEqual([{ label: 'Ok', href: '/podcast' }]);
  });

  it('sanitises custom CSS', () => {
    const css = sanitizeCustomCss('body{color:red}</style><script>alert(1)</script><!--');
    expect(css).not.toContain('<');
    expect(css).toContain('body{color:red}');
    expect(sanitizeCustomCss(42)).toBe('');
  });
});

describe('helpers', () => {
  it('ports the SEO helpers', () => {
    expect(cleanEpisodeTitle('RIFF090 - Blink 182 - Enema')).toBe('Blink 182 - Enema');
    expect(cleanEpisodeTitle('Blink 182')).toBe('Blink 182');
    expect(iso8601Duration(5633)).toBe('PT1H33M53S');
    expect(iso8601Duration(0)).toBeNull();
    expect(metaDescription('<p><strong>Hosts:</strong> A</p><h2>Episode Description</h2><p>The real text.</p>')).toBe('The real text.');
    expect(metaDescription('<p>' + 'word '.repeat(60) + '</p>').endsWith('…')).toBe(true);
    expect(correctMetadataBlock('<strong>Duration:</strong> ~1 minutes<br><strong>Release:</strong> Not scheduled', { duration: '~94 minutes', release: '22 June 2026' }))
      .toBe('<strong>Duration:</strong> ~94 minutes<br><strong>Release:</strong> 22 June 2026');
  });

  it('parses VTT with speaker mapping and glossary', () => {
    const t = parseVtt(VTT, { A: 'Neil' }, [['Rifology', 'Riffology']])!;
    expect(t.cues).toHaveLength(3);
    expect(t.segments).toHaveLength(2);
    expect(t.segments[0].speaker).toBe('Neil');
    expect(t.segments[0].text).toContain('Welcome to Riffology');
    expect(t.segments[1].text).toBe('Great record. Huge drums.');
    expect(t.segments[1].startLabel).toBe('0:08');
    expect(t.speakers).toEqual({ A: 'Neil', B: 'Speaker B' });
    expect(parseVtt('WEBVTT\n\n')).toBeNull();
    expect(correctText('stephen wilson', [['Stephen Wilson', 'Steven Wilson']])).toBe('Steven Wilson');
  });

  it('sanitises show notes', async () => {
    const out = await sanitizeHtml(
      '<h1>Title</h1><p onclick="x()">Hi <a href="javascript:alert(1)">x</a> <a href="https://ok.test">ok</a></p>' +
      '<script>alert(1)</script><style>p{}</style><xmp><script>alert(2)</script></xmp><img src="javascript:x">' +
      '<custom-el>kept text</custom-el></div></main><p>unclosed',
    );
    expect(out).not.toMatch(/script|onclick|javascript|<style|xmp|<\/main>|<\/div>|<img/i);
    expect(out).toContain('<h2>Title</h2>');
    expect(out).toContain('<a href="https://ok.test" rel="noopener nofollow ugc">ok</a>');
    expect(out).toContain('kept text');
    expect(out.endsWith('<p>unclosed</p>')).toBe(true);
  });

  it('allows the inline script by hash', async () => {
    const res = await get('/podcast');
    const csp = res.headers.get('Content-Security-Policy')!;
    expect(csp).toContain(`'sha256-${await sha256Base64(INLINE_JS)}'`);
  });
});

describe('show page', () => {
  it('redirects / to /podcast', async () => {
    const res = await get('/', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/podcast');
  });

  it('renders the show with live episodes only', async () => {
    const res = await get('/podcast');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(res.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");
    expect(res.headers.get('Content-Security-Policy')).toContain('https://analytics.example.com');
    expect(res.headers.get('Strict-Transport-Security')).toContain('max-age=63072000');
    expect(res.headers.get('Cache-Control')).toContain('max-age=60');
    const html = await res.text();
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('Riffology &lt;Test&gt;');
    expect(html).not.toContain('Riffology <Test>');
    expect(html).toContain('riff096-nin');
    expect(html).toContain('due-ep');
    expect(html).not.toContain('draft-ep');
    expect(html).not.toContain('future-ep');
    // Titles are escaped; descriptions are sanitised.
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert');
    // Canonical, feed discovery, structured data.
    expect(html).toContain('<link rel="canonical" href="https://riffology.co/podcast"');
    expect(html).toContain('type="application/rss+xml"');
    expect(html).toContain('href="https://riffology.co/feed.xml"');
    expect(html).toContain('"@type":"PodcastSeries"');
    // Theme: Riffology preset with its imported masthead and navigation.
    expect(html).toContain('--pk-bg:#0a0a0c');
    expect(html).toContain('RIFFOLOGY');
    expect(html).toContain('href="https://riffology.co/posts/"');
    // Distribution: grouped document and flat keys both work; hidden ones stay hidden.
    expect(html).toContain('https://podcasts.apple.com/podcast/id1');
    expect(html).toContain('https://overcast.fm/x');
    expect(html).not.toContain('open.spotify.com');
    // QWA replaces Plausible.
    expect(html).toContain('src="https://analytics.example.com/t.js" data-site="riffology.co"');
    expect(html).not.toContain('plausible.example.com');
    // Media links use /media and the player audio has no preload.
    expect(html).toContain('data-src="/media/episodes/riff096.mp3"');
    expect(html).toContain('/media/episodes/riff096_thumb.webp');
    expect(html).toContain('Neil &amp; Chris');
    expect(html).toContain('Buy us a coffee');
  });

  it('answers If-None-Match with 304', async () => {
    const first = await get('/podcast');
    const etag = first.headers.get('ETag');
    await first.text();
    expect(etag).toBeTruthy();
    const second = await get('/podcast', { headers: { 'If-None-Match': etag! } });
    expect(second.status).toBe(304);
  });

  it('searches, filters by season and paginates without JavaScript', async () => {
    let html = await (await get('/podcast?q=downward')).text();
    expect(html).toContain('riff096-nin');
    expect(html).not.toContain('riff001-metallica"');
    expect(html).toContain('noindex');
    html = await (await get('/podcast?season=1')).text();
    expect(html).toContain('riff001-metallica');
    expect(html).not.toContain('<h3><a href="/episode/riff096-nin"');
    html = await (await get('/podcast?q=%25')).text();
    expect(html).toContain('No episodes match');
  });

  it('serves a partial list for progressive loading', async () => {
    const res = await get('/podcast?partial=1&q=thrash');
    const html = await res.text();
    expect(html).not.toContain('<html');
    expect(html).toContain('riff001-metallica');
  });

  it('redirects /podcast/ to /podcast', async () => {
    const res = await get('/podcast/?page=2', { redirect: 'manual' });
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('/podcast?page=2');
  });
});

describe('episode page', () => {
  it('renders an episode with notes, chapters, transcript and comments', async () => {
    const res = await get('/episode/riff096-nin');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<title>NIN - The Downward Spiral &lt;script&gt;alert(1)&lt;/script&gt; · Riffology &lt;Test&gt;</title>');
    expect(html).toContain('<link rel="canonical" href="https://riffology.co/episode/riff096-nin"');
    expect(html).toContain('application/json+oembed');
    expect(html).toContain('"@type":"PodcastEpisode"');
    expect(html).toContain('"duration":"PT1H34M"');
    expect(html).toContain('<meta name="description" content="Industrial masterpiece.');
    // Show notes: sanitised, metadata block corrected, footer appended with bad link removed.
    expect(html).toContain('<em>masterpiece</em>');
    expect(html).toContain('~94 minutes');
    expect(html).toContain('22 June 2026');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('evil.test');
    expect(html).not.toContain('javascript:alert');
    expect(html).toContain('href="https://riffology.co/" rel="noopener nofollow ugc"');
    // Player uses the same /media URL as the feed enclosure.
    expect(html).toContain('src="/media/episodes/riff096.mp3"');
    expect(html).toContain('preload="none"');
    // Chapters and soundbites.
    expect(html).toContain('Side two');
    expect(html).toContain('data-seek="600"');
    expect(html).toContain('The drum sound');
    // Transcript with speaker names and glossary.
    expect(html).toContain('<b>Neil</b>');
    expect(html).toContain('<b>Chris</b>');
    expect(html).toContain('Welcome to Riffology');
    expect(html).toContain('Huge drums');
    // Guests and hosts.
    expect(html).toContain('Guest Person');
    // Remark42 configured by the legacy Riffology theme.
    expect(html).toContain('id="remark42"');
    expect(html).toContain('"site_id":"riffology-podcast"');
    expect(res.headers.get('Content-Security-Policy')).toContain('frame-src https://comments.riffology.co');
    // Neighbours.
    expect(html).toContain('href="/episode/due-ep"');
  });

  it('redirects numeric ids to the slug and 404s for unpublished episodes', async () => {
    const res = await get('/episode/2', { redirect: 'manual' });
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('/episode/riff096-nin');
    expect((await get('/episode/3', { redirect: 'manual' })).status).toBe(404);
    expect((await get('/episode/draft-ep')).status).toBe(404);
    expect((await get('/episode/future-ep')).status).toBe(404);
    expect((await get('/episode/due-ep')).status).toBe(200);
    const slash = await get('/episode/riff096-nin/', { redirect: 'manual' });
    expect(slash.status).toBe(301);
    expect(slash.headers.get('Location')).toBe('/episode/riff096-nin');
  });

  it('shows a styled 404 page', async () => {
    const res = await get('/episode/nope');
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain('We can’t find that episode');
    expect(html).toContain('noindex');
    expect(html).toContain('href="/episode/riff096-nin"');
    const other = await get('/no/such/page');
    expect(other.status).toBe(404);
    expect(await other.text()).toContain('We can’t find that page');
    const api = await get('/api/nothing-here');
    expect(api.status).toBe(404);
  });
});

describe('embed and oEmbed', () => {
  it('renders a frameable embed player', async () => {
    const res = await get('/embed/riff096-nin?theme=light');
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Frame-Options')).toBeNull();
    expect(res.headers.get('Content-Security-Policy')).toContain('frame-ancestors *');
    const html = await res.text();
    expect(html).toContain('class="pk ');
    expect(html).toContain(' embed"');
    expect(html).toContain('src="/media/episodes/riff096.mp3"');
    expect(html).toContain('noindex');
    expect(html).toContain('--pk-bg:#f6f3ee');
    expect(html).not.toContain('analytics.example.com');
    expect((await get('/embed/draft-ep')).status).toBe(404);
  });

  it('answers oEmbed in JSON and XML', async () => {
    const url = encodeURIComponent('https://riffology.co/episode/riff096-nin');
    const res = await get(`/oembed?url=${url}&maxwidth=400`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const data = await res.json<Record<string, unknown>>();
    expect(data).toMatchObject({ version: '1.0', type: 'rich', width: 400, height: 152, provider_name: 'Riffology <Test>' });
    expect(data.html).toContain('src="https://riffology.co/embed/riff096-nin"');
    expect(data.html).toContain('&lt;script&gt;');
    expect(data.thumbnail_url).toBe('https://riffology.co/media/episodes/riff096.jpg');

    const xml = await (await get(`/oembed?url=${url}&format=xml`)).text();
    expect(xml).toContain('<oembed>');
    expect(xml).toContain('<provider_name>Riffology &lt;Test&gt;</provider_name>');
    expect(xml).not.toContain('<script>');

    expect((await get('/oembed?url=https://riffology.co/about')).status).toBe(404);
    expect((await get(`/oembed?url=${encodeURIComponent('https://riffology.co/episode/draft-ep')}`)).status).toBe(404);
    expect((await get(`/oembed?url=${url}&format=yaml`)).status).toBe(501);
  });
});

describe('sitemap and robots', () => {
  it('lists live episodes', async () => {
    const xml = await (await get('/podcast/sitemap.xml')).text();
    expect(xml).toContain('<loc>https://riffology.co/podcast</loc>');
    expect(xml).toContain('<loc>https://riffology.co/episode/riff096-nin</loc>');
    expect(xml).not.toContain('draft-ep');
    expect(xml).not.toContain('future-ep');
    const robots = await (await get('/robots.txt')).text();
    expect(robots).toContain('Sitemap: https://riffology.co/podcast/sitemap.xml');
    expect(robots).toContain('Disallow: /admin');
  });
});

describe('legacy redirects', () => {
  it('redirects configured old paths and leaves others as 404', async () => {
    await env.DB.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('legacy_redirects', ?)`)
      .bind(JSON.stringify({ '/@oldshow/feed.xml': 'https://podcast.example.com/feed.xml', '/evil': '//evil.example' }))
      .run();
    const r = await exports.default.fetch('https://podkit.test/@oldshow/feed.xml', { redirect: 'manual' });
    expect(r.status).toBe(301);
    expect(r.headers.get('Location')).toBe('https://podcast.example.com/feed.xml');
    const bad = await exports.default.fetch('https://podkit.test/evil', { redirect: 'manual' });
    expect(bad.status).toBe(404);
  });
});

describe('public download stats', () => {
  it('builds the sponsorship contact from the setting, else the feed email', () => {
    expect(statsContact('', 'info@riffology.test', 'A & B', 'Ep')).toMatchObject({ email: 'info@riffology.test' });
    expect(statsContact('', 'info@riffology.test', 'A & B', 'Ep')!.href).toContain('mailto:info@riffology.test?subject=Sponsorship%20or%20collaboration%3A%20A%20%26%20B&body=');
    expect(statsContact('ads@x.test', 'info@riffology.test', 'S', 'E')!.email).toBe('ads@x.test');
    expect(statsContact('https://x.test/sponsor', 'info@riffology.test', 'S', 'E')).toEqual({ href: 'https://x.test/sponsor', email: null });
    expect(statsContact('javascript:alert(1)', '', 'S', 'E')).toBeNull();
  });

  const setOption = (on: boolean) =>
    env.DB.prepare('UPDATE podcast SET theme = ? WHERE id = 1')
      .bind(JSON.stringify({ ...legacyThemeConfig('riffology'), ...(on ? { options: { show_downloads: true } } : {}) })).run();

  it('is off by default in every preset', async () => {
    for (const p of THEME_PRESETS) expect(resolveTheme({ preset: p.id }).tokens.show_downloads).toBe('false');
    await setOption(false);
    expect(await (await get('/podcast')).text()).not.toContain('/stats"');
    expect((await get('/episode/riff096-nin/stats')).status).toBe(404);
  });

  it('shows counts in the list and a stats page with aggregates only', async () => {
    const ins = env.DB.prepare(
      `INSERT INTO downloads (ts, date, hour, episode_id, episode_slug, filename, ip, country_code, country_name, city, referrer, user_agent,
         platform, device_type, is_unique, is_bot, source, views, listener)
       VALUES (?, ?, 13, 2, 'riff096-nin', 'x.mp3', '', ?, '', 'Secretville', 'https://private.example/', 'UA', ?, 'Mobile', ?, ?, ?, ?, ?)`,
    );
    await env.DB.batch([
      ins.bind('2026-06-22T13:00:00Z', '2026-06-22', 'GB', 'overcast', 1, 0, 'media', 1, 'aaaaaaaaaaaa'),
      ins.bind('2026-06-24T13:00:00Z', '2026-06-24', 'US', 'web', 1, 0, 'media', 1, 'bbbbbbbbbbbb'),
      ins.bind('2026-06-24T14:00:00Z', '2026-06-24', '', 'youtube', 1, 0, 'youtube', 1500, 'youtube'),
      ins.bind('2026-06-24T15:00:00Z', '2026-06-24', 'FR', 'bot', 0, 1, 'media', 1, 'cccccccccccc'),
    ]);
    await setOption(true);
    await env.DB.prepare(`UPDATE podcast SET email = 'info@riffology.test' WHERE id = 1`).run();
    const list = await (await get('/podcast')).text();
    expect(list).toMatch(/href="\/episode\/riff096-nin\/stats"[^>]*>\s*1,502 downloads/);
    expect(await (await get('/podcast?partial=1')).text()).toContain('/episode/riff096-nin/stats');
    // The featured episode card has the counter too.
    await env.DB.prepare('UPDATE podcast SET theme = ? WHERE id = 1')
      .bind(JSON.stringify({ ...legacyThemeConfig('riffology'), options: { show_downloads: true, show_latest: true } })).run();
    const featured = await (await get('/podcast')).text();
    expect(featured.slice(featured.indexOf('class="feature"'), featured.indexOf('id="episodes"'))).toMatch(/riff096-nin\/stats"[^>]*>\s*1,502 downloads/);
    await setOption(true);

    const res = await get('/episode/riff096-nin/stats');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('noindex, nofollow');
    expect(html).toContain('Includes 1,500 YouTube views');
    expect(html).toContain('href="mailto:info@riffology.test?subject=');
    for (const s of ['Overcast', 'Web browsers', 'United Kingdom', 'About Riffology &lt;Test&gt;']) expect(html).toContain(s);
    expect(html.slice(html.indexOf('<h3>Podcast apps'), html.indexOf('<h3>Devices'))).toContain('YouTube');
    for (const s of ['Secretville', 'private.example', 'aaaaaaaaaaaa', 'France', '<script>alert', 'NaN', 'undefined']) expect(html).not.toContain(s);

    // An episode without downloads, unreleased episodes, and nothing linking here but the counter.
    expect(await (await get('/episode/riff001-metallica/stats')).text()).not.toContain('NaN');
    expect((await get('/episode/draft-ep/stats')).status).toBe(404);
    expect((await get('/episode/future-ep/stats')).status).toBe(404);
    expect(await (await get('/episode/riff096-nin')).text()).not.toContain('riff096-nin/stats');
    expect(await (await get('/podcast/sitemap.xml')).text()).not.toContain('/stats');
    await setOption(false);
    expect((await get('/episode/riff096-nin/stats')).status).toBe(404);
  });
});

describe('footer links', () => {
  it('links to the source and carries the bzwrd credit on every public page', async () => {
    for (const path of ['/podcast', '/episode/riff096-nin', '/no/such/page']) {
      const html = await (await get(path)).text();
      const footer = html.slice(html.indexOf('<footer'));
      expect(footer, path).toContain('href="https://github.com/Zesty0wl/podkit"');
      expect(footer, path).toContain('href="https://bzwrd.co.uk"');
      expect(html, path).toContain('.bzwrd-credit__caret{');
    }
  });
});
