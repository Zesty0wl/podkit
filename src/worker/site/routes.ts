/**
 * Public website: show page, episode pages, embed player, oEmbed, sitemap/robots and the 404 page.
 *
 * Every page and asset link stays inside this path set, so the Worker can run on a shared zone
 * (e.g. riffology.co, whose other pages are a separate site) with routes for only:
 *   /podcast*  /episode/*  /embed/*  /oembed  /feed.xml  /media/*  /cdn/*  /static/*
 * `/`, `/robots.txt` and `/sitemap.xml` are served too, for shows on their own host name.
 */
import { getSetting } from '../lib/settings';
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types';
import {
  getEpisode, getEpisodeBySlug, getPodcast, isPublished, mediaUrl, publicOrigin, type Episode, type Podcast,
} from '../lib/podcast';
import { googleFontsUrl, resolveTheme, isOn, type ThemeConfig } from '../../shared/theme';
import { image, type Head, type PageConfig, type Site } from './components';
import {
  cleanPersons, episodeNeighbours, listEpisodes, loadSiteSettings, recentEpisodes, sitemapEpisodes, versionOf,
  type ListQuery,
} from './data';
import { buildCsp, emptySources, originOf, pageResponse, sha256Base64, type CspSources } from './headers';
import { INLINE_JS } from './assets';
import { EmbedPage, EpisodeItems, EpisodePage, NotFoundPage, ShowPage, type Chapter } from './pages';
import { EpisodeStatsPage } from './stats-page';
import { publicEpisodeCounts, publicEpisodeStats } from '../stats/public';
import { sanitizeHtml } from './sanitize';
import { cleanEpisodeTitle, correctMetadataBlock, durationLabel, iso8601Duration, metaDescription, releaseLabel } from './seo';
import { xmlEscape } from './text';
import { parseVtt, type Transcript } from './transcript';

export const siteRoutes = new Hono<AppEnv>();

type C = Context<AppEnv>;

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

async function loadSite(c: C, themeOverride?: Partial<Record<string, string>>): Promise<Site> {
  const [podcast, settings] = await Promise.all([getPodcast(c.env.DB), loadSiteSettings(c.env.DB)]);
  podcast.persons = cleanPersons(podcast.persons);
  const cfg: ThemeConfig = { ...(podcast.theme as ThemeConfig) };
  if (themeOverride) cfg.options = { ...(cfg.options ?? {}), ...themeOverride };
  const theme = resolveTheme(cfg);
  const origin = publicOrigin(podcast, c.req.url);
  return {
    podcast,
    theme,
    settings,
    origin,
    feedUrl: feedUrl(podcast, origin),
    showArt: image(origin, podcast.artwork_key, settings.artworkVersion),
    lang: /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(podcast.language || '') ? podcast.language : 'en',
  };
}

function feedUrl(p: Podcast, origin: string): string {
  if (p.feed_redirect_enabled && /^https?:\/\//i.test(p.feed_redirect_url)) return p.feed_redirect_url;
  if (p.new_feed_url_enabled && /^https?:\/\//i.test(p.new_feed_url)) return p.new_feed_url;
  return `${origin}/feed.xml`;
}

let inlineHash: Promise<string> | null = null;
function inlineScriptHash(): Promise<string> {
  // Deterministic (hash of a constant), so sharing it between requests is safe.
  inlineHash ??= sha256Base64(INLINE_JS).then((h) => `sha256-${h}`);
  return inlineHash;
}

function cspSources(site: Site, opts: { comments?: string | null; analytics?: boolean }): CspSources {
  const s = emptySources();
  const a = site.settings.analytics;
  if (opts.analytics !== false) {
    for (const url of [a.qwa?.script, a.plausible?.script]) {
      const o = originOf(url);
      if (o) {
        s.scripts.push(o);
        s.connect.push(o);
      }
    }
    if (a.ga) {
      s.scripts.push('https://www.googletagmanager.com');
      s.connect.push('https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://*.googletagmanager.com');
    }
  }
  if (opts.comments) {
    s.scripts.push(opts.comments);
    s.connect.push(opts.comments);
    s.frames.push(opts.comments);
  }
  if (googleFontsUrl(site.theme)) {
    s.styles.push('https://fonts.googleapis.com');
    s.fonts.push('https://fonts.gstatic.com');
  }
  return s;
}

async function render(c: C, el: unknown, opts: { site: Site; status?: number; embed?: boolean; comments?: string | null; analytics?: boolean }): Promise<Response> {
  const html = '<!doctype html>' + String(await (el as { toString(): string | Promise<string> }).toString());
  const csp = buildCsp(cspSources(opts.site, opts), { embed: !!opts.embed, scriptHashes: [await inlineScriptHash()] });
  return pageResponse(c.req.raw, html, { status: opts.status, embed: opts.embed, csp });
}

/**
 * Aggregated stats scan the whole downloads table, so public pages share a cached copy. Kept in
 * the data centre's cache under a path that no route serves.
 */
async function cachedStats<T>(c: C, name: string, seconds: number, load: () => Promise<T>): Promise<T> {
  const cache = (caches as unknown as { default: Cache }).default;
  const key = new URL(`/__podkit-cache/${name}`, c.req.url).href;
  const hit = await cache.match(key);
  if (hit) return hit.json<T>();
  const data = await load();
  c.executionCtx.waitUntil(cache.put(key, Response.json(data, { headers: { 'Cache-Control': `public, max-age=${seconds}` } })));
  return data;
}

// ---------------------------------------------------------------------------
// Show page
// ---------------------------------------------------------------------------

siteRoutes.get('/', (c) => {
  const res = c.redirect('/podcast', 302);
  res.headers.set('Cache-Control', 'public, max-age=300');
  return res;
});

siteRoutes.get('/podcast/', (c) => {
  const q = new URL(c.req.url).search;
  return c.redirect('/podcast' + q, 301);
});

function parseListQuery(c: C, perPage: number, order: 'newest' | 'oldest'): ListQuery {
  const page = Math.min(10_000, Math.max(1, Math.floor(Number(c.req.query('page')) || 1)));
  const q = (c.req.query('q') ?? '').trim().slice(0, 100);
  const s = c.req.query('season');
  const season = s && /^\d{1,4}$/.test(s) ? Number(s) : null;
  return { page, perPage, q, season, order };
}

siteRoutes.get('/podcast', async (c) => {
  const site = await loadSite(c);
  const t = site.theme.tokens;
  const order = t.episode_order === 'oldest' || (t.episode_order === 'auto' && site.podcast.podcast_type === 'serial') ? 'oldest' : 'newest';
  const query = parseListQuery(c, Number(t.per_page) || 20, order);
  const [list, counts] = await Promise.all([
    listEpisodes(c.env.DB, query),
    isOn(site.theme, 'show_downloads') ? cachedStats(c, 'episode-counts', 300, () => publicEpisodeCounts(c.env.DB)) : null,
  ]);

  if (c.req.query('partial') === '1') {
    const el = EpisodeItems({ site, list, query, counts });
    const html = String(await (el as unknown as { toString(): string | Promise<string> }).toString());
    return pageResponse(c.req.raw, html, { csp: `default-src 'none'; frame-ancestors 'none'`, extraHeaders: { 'X-Robots-Tag': 'noindex' } });
  }

  const p = site.podcast;
  const filtered = !!query.q || query.season !== null;
  const canonical = `${site.origin}/podcast${query.page > 1 && !filtered ? `?page=${query.page}` : ''}`;
  const head: Head = {
    title: query.page > 1 ? `${p.title} · Page ${query.page}` : p.title,
    description: metaDescription(p.description),
    canonical,
    robots: filtered ? 'noindex, follow' : undefined,
    image: site.showArt?.abs ?? null,
    imageAlt: site.showArt ? `${p.title} artwork` : undefined,
    jsonLd: {
      '@context': 'https://schema.org',
      '@graph': [
        seriesNode(site),
        {
          '@type': 'WebPage',
          '@id': `${site.origin}/podcast`,
          url: `${site.origin}/podcast`,
          name: p.title,
          isPartOf: { '@id': `${site.origin}/#podcast` },
        },
      ],
    },
  };
  const aboutHtml = isOn(site.theme, 'show_about') ? await sanitizeHtml(p.description) : '';
  return render(c, ShowPage({ site, head, list, query, counts, aboutHtml }), { site });
});

function seriesNode(site: Site): Record<string, unknown> {
  const p = site.podcast;
  const node: Record<string, unknown> = {
    '@type': 'PodcastSeries',
    '@id': `${site.origin}/#podcast`,
    name: p.title,
    url: `${site.origin}/podcast`,
    webFeed: site.feedUrl,
    inLanguage: site.lang,
  };
  const desc = metaDescription(p.description, '', 300);
  if (desc) node.description = desc;
  if (site.showArt) node.image = site.showArt.abs;
  if (p.author) node.author = { '@type': 'Person', name: p.author };
  return node;
}

// ---------------------------------------------------------------------------
// Episode page
// ---------------------------------------------------------------------------

/** Find a live episode by slug; a numeric id answers with a redirect (old /episode/<id> URLs). */
async function findEpisode(c: C, slugOrId: string): Promise<Episode | Response | null> {
  const ep = await getEpisodeBySlug(c.env.DB, slugOrId);
  if (ep && isPublished(ep)) return ep;
  if (/^\d{1,9}$/.test(slugOrId)) {
    const byId = await getEpisode(c.env.DB, Number(slugOrId));
    if (byId && isPublished(byId)) {
      const prefix = c.req.path.startsWith('/embed/') ? '/embed/' : '/episode/';
      return c.redirect(prefix + encodeURIComponent(byId.slug), 301);
    }
  }
  return null;
}

function chaptersFrom(meta: Record<string, unknown>): Chapter[] {
  const raw = meta?.chapters;
  if (!Array.isArray(raw)) return [];
  const out: Chapter[] = [];
  for (const ch of raw) {
    if (!ch || typeof ch !== 'object') continue;
    const o = ch as Record<string, unknown>;
    const start = Number(o.startTime ?? o.start_time ?? o.start);
    const title = typeof o.title === 'string' ? o.title.trim() : '';
    if (Number.isFinite(start) && start >= 0 && title) out.push({ start, title });
  }
  return out.sort((a, b) => a.start - b.start).slice(0, 200);
}

function highlightsFrom(ep: Episode): Chapter[] {
  if (!Array.isArray(ep.soundbites)) return [];
  return ep.soundbites
    .map((s) => ({ start: Number(s?.startTime), title: (typeof s?.title === 'string' && s.title.trim()) || 'Highlight' }))
    .filter((s) => Number.isFinite(s.start) && s.start >= 0)
    .sort((a, b) => a.start - b.start)
    .slice(0, 50);
}

async function loadTranscript(c: C, site: Site, ep: Episode): Promise<Transcript | null> {
  if (!isOn(site.theme, 'show_transcript') || !ep.transcript_key) return null;
  try {
    const obj = await c.env.MEDIA.get(ep.transcript_key);
    if (!obj) return null;
    if (obj.size > 4_000_000) {
      await obj.body.cancel();
      return null;
    }
    const mapping = ep.transcript_speakers?.mapping && typeof ep.transcript_speakers.mapping === 'object' ? ep.transcript_speakers.mapping : {};
    return parseVtt(await obj.text(), mapping, site.settings.glossary);
  } catch (err) {
    console.error(JSON.stringify({ source: 'site', message: 'transcript read failed', key: ep.transcript_key, error: String(err) }));
    return null;
  }
}

function remarkConfig(site: Site, url: string): PageConfig['remark42'] | undefined {
  const host = originOf(site.theme.tokens.comments_remark42_host);
  const siteId = site.theme.tokens.comments_remark42_site_id.trim();
  if (!host || !/^[\w.-]{1,64}$/.test(siteId)) return undefined;
  return { host, site_id: siteId, url, theme: site.theme.tokens.color_mode, locale: site.lang.slice(0, 2).toLowerCase() };
}

const stripSlash = (c: C) => c.redirect(c.req.path.replace(/\/+$/, ''), 301);
siteRoutes.get('/episode/:slug/', stripSlash);
siteRoutes.get('/embed/:slug/', stripSlash);

siteRoutes.get('/episode/:slug', async (c) => {
  const found = await findEpisode(c, c.req.param('slug'));
  if (found instanceof Response) return found;
  if (!found) return notFound(c, 'episode');
  const ep = found;
  const site = await loadSite(c);
  const p = site.podcast;
  const canonical = `${site.origin}/episode/${encodeURIComponent(ep.slug)}`;

  const corrected = correctMetadataBlock(ep.description || '', {
    duration: durationLabel(ep.duration_seconds),
    release: releaseLabel(ep.published_at, ep.status, p.timezone),
  });
  const [notesHtml, transcript, neighbours] = await Promise.all([
    sanitizeHtml(corrected + (p.description_footer || '')),
    loadTranscript(c, site, ep),
    isOn(site.theme, 'show_more') ? episodeNeighbours(c.env.DB, ep) : Promise.resolve({ older: null, newer: null }),
  ]);

  const clean = cleanEpisodeTitle(ep.title);
  const description = metaDescription(ep.description, p.description);
  const art = image(site.origin, ep.artwork_key, versionOf(ep.meta?.artwork_version)) ?? site.showArt;
  const audioAbs = ep.audio_key ? mediaUrl(site.origin, ep.audio_key) : null;
  const iso = iso8601Duration(ep.duration_seconds);

  const episodeNode: Record<string, unknown> = {
    '@type': 'PodcastEpisode',
    '@id': `${canonical}#episode`,
    url: canonical,
    name: clean,
    partOfSeries: { '@id': `${site.origin}/#podcast` },
  };
  if (description) episodeNode.description = description;
  if (ep.published_at) episodeNode.datePublished = ep.published_at;
  if (ep.episode_number) episodeNode.episodeNumber = ep.episode_number;
  if (ep.season_number) episodeNode.partOfSeason = { '@type': 'PodcastSeason', seasonNumber: ep.season_number };
  if (art) episodeNode.image = art.abs;
  if (iso) episodeNode.duration = iso;
  if (audioAbs) {
    const audio: Record<string, unknown> = { '@type': 'AudioObject', contentUrl: audioAbs, encodingFormat: ep.audio_mime_type || 'audio/mpeg' };
    if (iso) audio.duration = iso;
    if (ep.audio_size) audio.contentSize = String(ep.audio_size);
    episodeNode.associatedMedia = audio;
  }
  if (transcript) episodeNode.transcript = transcript.segments.map((s) => s.text).join(' ').slice(0, 5000);

  const head: Head = {
    title: `${clean} · ${p.title}`,
    description,
    canonical,
    ogType: 'music.song',
    image: art?.abs ?? null,
    imageAlt: art ? `${clean} artwork` : undefined,
    audio: audioAbs ? { url: audioAbs, type: ep.audio_mime_type || 'audio/mpeg' } : null,
    oembed: { url: canonical, title: clean },
    jsonLd: {
      '@context': 'https://schema.org',
      '@graph': [
        seriesNode(site),
        episodeNode,
        {
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: p.title, item: `${site.origin}/podcast` },
            { '@type': 'ListItem', position: 2, name: clean, item: canonical },
          ],
        },
      ],
    },
  };
  const remark = remarkConfig(site, canonical);
  const config: PageConfig = remark ? { remark42: remark } : {};
  return render(
    c,
    EpisodePage({
      site, head, ep, notesHtml, transcript, neighbours, canonical, config,
      chapters: chaptersFrom(ep.meta), highlights: highlightsFrom(ep),
    }),
    { site, comments: remark?.host ?? null },
  );
});

/**
 * Public stats for one episode. Only linked from the download counter on the show page (theme
 * option `show_downloads`): a 404 while that is off, never indexed and not in the sitemap.
 */
siteRoutes.get('/episode/:slug/stats', async (c) => {
  const site = await loadSite(c);
  if (!isOn(site.theme, 'show_downloads')) return notFound(c, 'page');
  const ep = await findEpisode(c, c.req.param('slug'));
  if (ep instanceof Response) return ep;
  const stats = ep && (await cachedStats(c, `episode-stats-2/${ep.id}`, 600, () => publicEpisodeStats(c.env.DB, ep.id)));
  if (!ep || !stats) return notFound(c, 'episode');
  const clean = cleanEpisodeTitle(ep.title);
  const head: Head = {
    title: `${clean} stats · ${site.podcast.title}`,
    description: `Downloads, podcast apps and audience for ${clean}.`,
    canonical: `${site.origin}/episode/${encodeURIComponent(ep.slug)}/stats`,
    robots: 'noindex, nofollow',
  };
  return render(c, EpisodeStatsPage({ site, head, ep, stats }), { site });
});

// ---------------------------------------------------------------------------
// Embed player and oEmbed
// ---------------------------------------------------------------------------

siteRoutes.get('/embed/:slug', async (c) => {
  const found = await findEpisode(c, c.req.param('slug'));
  if (found instanceof Response) return found;
  if (!found) return notFound(c, 'episode', true);
  const ep = found;
  const mode = c.req.query('theme');
  const site = await loadSite(c, mode === 'light' || mode === 'dark' ? { color_mode: mode } : undefined);
  const canonical = `${site.origin}/episode/${encodeURIComponent(ep.slug)}`;
  const embedUrl = `${site.origin}/embed/${encodeURIComponent(ep.slug)}`;
  const clean = cleanEpisodeTitle(ep.title);
  const head: Head = {
    title: `${ep.title} · ${site.podcast.title}`,
    description: metaDescription(ep.description, site.podcast.description),
    canonical,
    robots: 'noindex',
    oembed: { url: embedUrl, title: clean },
  };
  return render(c, EmbedPage({ site, head, ep, canonical }), { site, embed: true, analytics: false });
});

siteRoutes.get('/oembed', async (c) => {
  const url = c.req.query('url') ?? '';
  const format = (c.req.query('format') ?? 'json').toLowerCase();
  const cors = { 'Access-Control-Allow-Origin': '*' };
  if (format !== 'json' && format !== 'xml') return c.json({ error: 'Unsupported format' }, 501, cors);
  const m = /\/(?:episode|embed)\/([^/?#]+)/.exec(url);
  if (!m) return c.json({ error: 'Invalid URL' }, 404, cors);
  let slug: string;
  try {
    slug = decodeURIComponent(m[1]);
  } catch {
    return c.json({ error: 'Invalid URL' }, 404, cors);
  }
  let ep = await getEpisodeBySlug(c.env.DB, slug);
  if ((!ep || !isPublished(ep)) && /^\d{1,9}$/.test(slug)) ep = await getEpisode(c.env.DB, Number(slug));
  if (!ep || !isPublished(ep)) return c.json({ error: 'Episode not found' }, 404, cors);
  const site = await loadSite(c);
  const p = site.podcast;
  const maxW = Number(c.req.query('maxwidth')) || 600;
  const maxH = Number(c.req.query('maxheight')) || 152;
  const width = Math.max(200, Math.min(600, Math.floor(maxW)));
  const height = Math.max(100, Math.min(152, Math.floor(maxH)));
  const embedUrl = `${site.origin}/embed/${encodeURIComponent(ep.slug)}`;
  const art = image(site.origin, ep.artwork_key, versionOf(ep.meta?.artwork_version)) ?? site.showArt;
  const title = ep.title;
  const iframeTitle = xmlEscape(title);
  const data: Record<string, string | number> = {
    version: '1.0',
    type: 'rich',
    provider_name: p.title,
    provider_url: `${site.origin}/podcast`,
    title,
    author_name: p.author || p.title,
    author_url: `${site.origin}/podcast`,
    html: `<iframe src="${embedUrl}" title="${iframeTitle}" width="${width}" height="${height}" frameborder="0" loading="lazy" allow="autoplay; encrypted-media" style="border-radius:12px"></iframe>`,
    width,
    height,
    cache_age: 3600,
  };
  if (art) {
    data.thumbnail_url = art.abs;
    data.thumbnail_width = 1400;
    data.thumbnail_height = 1400;
  }
  const headers = { ...cors, 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' };
  if (format === 'xml') {
    const body = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<oembed>\n${Object.entries(data)
      .map(([k, v]) => `  <${k}>${xmlEscape(String(v))}</${k}>`)
      .join('\n')}\n</oembed>`;
    return c.body(body, 200, { ...headers, 'Content-Type': 'text/xml; charset=utf-8' });
  }
  return c.json(data, 200, headers);
});

// ---------------------------------------------------------------------------
// Sitemap and robots
// ---------------------------------------------------------------------------

async function sitemap(c: C): Promise<Response> {
  const podcast = await getPodcast(c.env.DB);
  const origin = publicOrigin(podcast, c.req.url);
  const eps = await sitemapEpisodes(c.env.DB);
  const latest = eps[0]?.updated_at ?? podcast.updated_at;
  const urls = [
    `  <url><loc>${xmlEscape(`${origin}/podcast`)}</loc>${latest ? `<lastmod>${xmlEscape(latest)}</lastmod>` : ''}</url>`,
    ...eps.map((e) => {
      const mod = e.updated_at || e.published_at;
      return `  <url><loc>${xmlEscape(`${origin}/episode/${encodeURIComponent(e.slug)}`)}</loc>${mod ? `<lastmod>${xmlEscape(mod)}</lastmod>` : ''}</url>`;
    }),
  ];
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
  return c.body(body, 200, {
    'Content-Type': 'application/xml; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  });
}

siteRoutes.get('/podcast/sitemap.xml', sitemap);
siteRoutes.get('/sitemap.xml', sitemap);

siteRoutes.get('/robots.txt', async (c) => {
  const podcast = await getPodcast(c.env.DB);
  const origin = publicOrigin(podcast, c.req.url);
  const body = [
    'User-agent: *',
    'Disallow: /admin',
    'Disallow: /api/',
    'Disallow: /mcp',
    'Disallow: /embed/',
    'Allow: /',
    '',
    `Sitemap: ${origin}/podcast/sitemap.xml`,
    '',
  ].join('\n');
  return c.text(body, 200, { 'Cache-Control': 'public, max-age=86400' });
});

// ---------------------------------------------------------------------------
// 404
// ---------------------------------------------------------------------------

async function notFound(c: C, what: 'page' | 'episode', embed = false): Promise<Response> {
  const site = await loadSite(c);
  const recent = await recentEpisodes(c.env.DB, 3);
  const head: Head = {
    title: `Not found · ${site.podcast.title}`,
    description: '',
    canonical: `${site.origin}/podcast`,
    robots: 'noindex',
  };
  return render(c, NotFoundPage({ site, head, recent, what }), { site, status: 404, embed });
}

/**
 * Old URLs that should keep working, e.g. a previous host's feed path. Settings key
 * `legacy_redirects` = {"/old/path": "https://new/url" | "/new/path"}. Only consulted for paths
 * that would otherwise be a 404, so it costs nothing on normal requests.
 */
async function legacyRedirect(db: D1Database, path: string): Promise<string | null> {
  const map = await getSetting<Record<string, unknown>>(db, 'legacy_redirects', {});
  const to = map[path];
  if (typeof to !== 'string') return null;
  return /^https:\/\/[^\s]+$/i.test(to) || /^\/(?![\/\\])\S*$/.test(to) ? to : null;
}

siteRoutes.all('*', async (c) => {
  const path = c.req.path;
  if (path.startsWith('/api/') || path === '/mcp') return c.json({ error: 'Not found' }, 404);
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.text('Method not allowed', 405);
  // Unknown static files: a plain response, not a themed page.
  if (path.startsWith('/static/') || path.startsWith('/assets/')) return c.text('Not found', 404);
  const moved = await legacyRedirect(c.env.DB, path);
  if (moved) return c.redirect(moved, 301);
  return notFound(c, path.startsWith('/episode/') || path.startsWith('/embed/') ? 'episode' : 'page');
});
