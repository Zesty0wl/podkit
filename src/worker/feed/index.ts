/**
 * The podcast feed: loads the show from D1 (one batched round trip) and renders it with the
 * Docker PodKit-compatible writer in generator.ts. This module is the port of `app/rss.py`
 * plus the data half of the old `/feed.xml` route.
 *
 * Output is deterministic for a given database state: <lastBuildDate> is the time the feed's
 * data last changed (not the request time), so the content hash makes a stable strong ETag.
 */
import { parseJson, stmt } from '../lib/db';
import { LIVE_EPISODES_WHERE, type Person } from '../lib/podcast';
import { parseUtc, toIso, zonedParts } from '../lib/time';
import { toHex } from '../lib/crypto';
import { validateItem, writeFeed, type FeedChannel, type FeedItem, type FeedSoundbite, type PlatformId } from './generator';
import { parseJsonKeepNumbers } from './xml';

/** Settings documents the feed reads (same top-level keys as Docker PodKit's podcast.settings). */
export const FEED_SETTING_KEYS = [
  'distribution_apple_url',
  'distribution_spotify_url',
  'itunes_show_id',
  // Grouped form, if a settings page stores distribution links as one document.
  'distribution',
  // Feed extras: { artwork_version?: number, locked?: boolean }
  'feed',
] as const;

const PODCAST_COLUMNS = `title, description, author, email, website_url, language, copyright, artwork_key, explicit,
  categories, base_url, guid, podcast_type, podtrac_enabled, podtrac_prefix, op3_enabled, op3_prefix,
  description_footer, feed_redirect_enabled, feed_redirect_url, feed_redirect_type, new_feed_url_enabled,
  new_feed_url, funding_url, funding_text, location_name, location_geo, location_osm, persons, timezone, updated_at`;

// transcript_speakers is deliberately not selected: it can hold a whole transcript.
const EPISODE_COLUMNS = `id, title, slug, guid, description, audio_key, audio_size, audio_mime_type, duration_seconds,
  artwork_key, transcript_key, episode_number, season_number, episode_type, explicit, status, published_at,
  soundbites, persons, location_name, location_geo, location_osm, meta, created_at, updated_at`;

type Row = Record<string, unknown>;

export interface FeedData {
  podcast: Row;
  settings: Record<string, unknown>;
  episodes: Row[];
  /** When anything that feeds the XML last changed. */
  lastModified: Date;
}

export interface FeedRedirect {
  url: string;
  status: 301 | 302 | 307 | 308;
}

export interface RenderFeedOptions {
  /** Origin to use when the show has no base URL configured (e.g. the request origin). */
  origin?: string;
  /** Evaluate scheduled episodes as of this time (default: now). */
  now?: Date;
}

export interface RenderedFeed {
  xml: string;
  body: Uint8Array;
  /** Strong ETag (quoted) derived from the XML bytes. */
  etag: string;
  lastModified: Date;
  /** Set when the feed is configured to redirect elsewhere; `xml` is still rendered. */
  redirect: FeedRedirect | null;
  episodeCount: number;
}

const bool = (v: unknown) => v === 1 || v === true || v === '1';
const s = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

/** One D1 round trip: podcast row, settings, live episodes and the newest episode edit. */
export async function loadFeedData(db: D1Database, now: Date = new Date()): Promise<FeedData> {
  const nowIso = toIso(now);
  const keys = [...FEED_SETTING_KEYS];
  const [p, st, eps, latest] = await db.batch([
    stmt(db, `SELECT ${PODCAST_COLUMNS} FROM podcast WHERE id = 1`),
    stmt(db, `SELECT key, value, updated_at FROM settings WHERE key IN (${keys.map(() => '?').join(',')})`, ...keys),
    stmt(db, `SELECT ${EPISODE_COLUMNS} FROM episodes WHERE ${LIVE_EPISODES_WHERE} ORDER BY published_at DESC, id DESC`, nowIso),
    // Includes drafts and archived rows so un-publishing an episode also moves Last-Modified on.
    stmt(db, 'SELECT MAX(updated_at) AS m FROM episodes'),
  ]);
  const podcast = (p.results[0] as Row | undefined) ?? null;
  if (!podcast) throw new Error('podcast row missing; run migrations');

  let last = 0;
  const bump = (v: unknown) => {
    const d = parseUtc(typeof v === 'string' ? v : null);
    if (d && d.getTime() > last) last = d.getTime();
  };
  bump(podcast.updated_at);

  const settings: Record<string, unknown> = {};
  for (const r of st.results as { key: string; value: string; updated_at: string }[]) {
    settings[r.key] = parseJson(r.value, null);
    bump(r.updated_at);
  }
  const episodes = eps.results as Row[];
  for (const e of episodes) {
    bump(e.updated_at);
    // A scheduled episode that has just gone live changes the feed without an edit.
    bump(e.published_at);
  }
  bump((latest.results[0] as Row | undefined)?.m);
  // Whole seconds, as HTTP dates and RSS dates carry no fraction.
  const lastModified = new Date(Math.floor((last || 0) / 1000) * 1000);
  return { podcast, settings, episodes, lastModified };
}

/** app.utils.normalize_base_url: force https, strip trailing slashes. */
export function normalizeBaseUrl(url: string | null | undefined): string {
  if (!url) return '';
  let u = url.trim();
  if (!u.startsWith('http://') && !u.startsWith('https://')) u = 'https://' + u;
  else if (u.startsWith('http://')) u = 'https://' + u.slice(7);
  return u.replace(/\/+$/, '');
}

/** Redirect configured on the show (Docker PodKit: feed_redirect_* columns). */
export function feedRedirect(podcast: Row): FeedRedirect | null {
  if (!bool(podcast.feed_redirect_enabled) || !s(podcast.feed_redirect_url)) return null;
  const t = Number(podcast.feed_redirect_type);
  const status = t === 302 || t === 307 || t === 308 ? t : 301;
  return { url: s(podcast.feed_redirect_url), status };
}

function versionSuffix(v: unknown): string {
  if (typeof v === 'number' && Number.isFinite(v)) return `?v=${Math.trunc(v)}`;
  if (typeof v === 'string' && /^\w+$/.test(v)) return `?v=${v}`;
  return '';
}

/**
 * rss._artwork_url_with_version. Docker PodKit appended the file's mtime (?v=...) so podcast
 * apps re-fetch replaced artwork; that number is kept as `artwork_version` (episode `meta`,
 * or the `feed` settings document for the show cover) so migrated URLs stay identical.
 */
function artworkUrl(base: string, key: string, version: unknown): string {
  if (!key) return '';
  return `${base}/cdn/${key}${versionSuffix(version)}`;
}

/** rss._parse_categories. */
export function parseCategories(raw: unknown): [string, string | null][] {
  const cats = typeof raw === 'string' ? parseJson<unknown>(raw, []) : raw;
  if (!Array.isArray(cats) || !cats.length) return [['Music', null]];
  const out: [string, string | null][] = [];
  for (const c of cats) {
    if (c && typeof c === 'object' && !Array.isArray(c)) {
      const { category, subcategory } = c as { category?: unknown; subcategory?: unknown };
      if (category) out.push([String(category), subcategory ? String(subcategory) : null]);
    } else if (typeof c === 'string') {
      out.push([c, null]);
    }
  }
  return out.length ? out : [['Music', null]];
}

function platformIds(settings: Record<string, unknown>): PlatformId[] {
  const group = (settings.distribution && typeof settings.distribution === 'object' ? settings.distribution : {}) as Record<string, unknown>;
  const pick = (k: string, short: string) => settings[k] ?? group[k] ?? group[short];
  const apple = pick('distribution_apple_url', 'apple_url');
  const spotify = pick('distribution_spotify_url', 'spotify_url');
  const itunesId = pick('itunes_show_id', 'itunes_show_id');
  const out: PlatformId[] = [];
  if (apple) {
    const e: PlatformId = { platform: 'apple', url: String(apple) };
    if (itunesId) e.id = String(itunesId);
    out.push(e);
  }
  if (spotify) out.push({ platform: 'spotify', url: String(spotify) });
  return out;
}

function list<T>(raw: unknown, keepNumbers = false): T[] {
  const v = typeof raw === 'string' ? (keepNumbers ? parseJsonKeepNumbers(raw) : parseJson<unknown>(raw, [])) : raw;
  return Array.isArray(v) ? (v as T[]) : [];
}

/** Build the XML from loaded data (pure; no I/O). Port of rss.generate_rss_feed. */
export function buildFeedXml(data: FeedData, opts: RenderFeedOptions = {}): { xml: string; episodeCount: number } {
  const { podcast: p, settings } = data;
  const now = opts.now ?? new Date();
  const base = normalizeBaseUrl(s(p.base_url)) || (opts.origin ?? '').replace(/\/+$/, '');
  const feedSettings = (settings.feed && typeof settings.feed === 'object' ? settings.feed : {}) as Record<string, unknown>;
  const title = s(p.title);
  const footer = s(p.description_footer);

  let year: number;
  try {
    year = zonedParts(now, s(p.timezone) || 'Europe/London').year;
  } catch {
    year = now.getUTCFullYear();
  }

  const op3 = bool(p.op3_enabled);
  const podtrac = bool(p.podtrac_enabled);
  const channel: FeedChannel = {
    title,
    description: s(p.description),
    websiteUrl: s(p.website_url) || base,
    feedUrl: `${base}/feed.xml`,
    language: s(p.language) || 'en',
    author: s(p.author),
    email: s(p.email) || 'podcast@example.com',
    artworkUrl: artworkUrl(base, s(p.artwork_key), feedSettings.artwork_version),
    categories: parseCategories(p.categories),
    explicit: bool(p.explicit),
    podcastType: s(p.podcast_type) || 'episodic',
    copyright: s(p.copyright) || `© ${year} ${title}`,
    lastBuildDate: data.lastModified,
    podcastGuid: s(p.guid) || null,
    podcastLocked: feedSettings.locked === true,
    newFeedUrl: bool(p.new_feed_url_enabled) && s(p.new_feed_url) ? s(p.new_feed_url) : null,
    op3Enabled: op3,
    op3Prefix: op3 ? s(p.op3_prefix) : '',
    podtracEnabled: podtrac,
    podtracPrefix: podtrac ? s(p.podtrac_prefix) : '',
    platformIds: platformIds(settings),
    fundingUrl: s(p.funding_url) || null,
    fundingText: s(p.funding_text) || null,
    persons: list<Person>(p.persons),
    locationName: s(p.location_name) || null,
    locationGeo: s(p.location_geo) || null,
    locationOsm: s(p.location_osm) || null,
  };

  const items: FeedItem[] = [];
  for (const e of data.episodes) {
    const audioKey = s(e.audio_key);
    if (!audioKey) continue;
    const episodeUrl = `${base}/episode/${s(e.slug)}`;
    let description = s(e.description);
    if (footer) description = description + footer;
    const meta = parseJson<Record<string, unknown>>(s(e.meta), {});
    const published = parseUtc(s(e.published_at)) ?? parseUtc(s(e.created_at)) ?? now;
    const item: FeedItem = {
      title: s(e.title),
      audioUrl: `${base}/media/${audioKey}`,
      audioSize: Number(e.audio_size) || 0,
      audioType: s(e.audio_mime_type) || 'audio/mpeg',
      publishedDate: published,
      guid: s(e.guid) || episodeUrl,
      description,
      websiteUrl: episodeUrl,
      duration: e.duration_seconds == null ? null : Number(e.duration_seconds),
      episodeNumber: e.episode_number == null ? null : Number(e.episode_number),
      seasonNumber: e.season_number == null ? null : Number(e.season_number),
      episodeType: s(e.episode_type) || 'full',
      explicit: bool(e.explicit),
      author: s(p.author),
      artworkUrl: e.artwork_key ? artworkUrl(base, s(e.artwork_key), meta?.artwork_version) : null,
      transcriptUrl: e.transcript_key ? `${base}/cdn/${s(e.transcript_key)}` : null,
      transcriptType: 'text/vtt',
      contentEncoded: description,
      soundbites: list<FeedSoundbite>(e.soundbites, true),
      persons: list<Person>(e.persons),
      locationName: s(e.location_name) || null,
      locationGeo: s(e.location_geo) || null,
      locationOsm: s(e.location_osm) || null,
    };
    // Docker PodKit failed the whole feed on an invalid episode; leave just that one out instead.
    const errors = validateItem(item);
    if (errors.length) {
      console.warn(JSON.stringify({ source: 'feed', message: 'episode left out of feed', episode_id: e.id, errors }));
      continue;
    }
    items.push(item);
  }
  return { xml: writeFeed(channel, items), episodeCount: items.length };
}

/** Hash and package rendered XML. */
export async function finishFeed(data: FeedData, opts: RenderFeedOptions = {}): Promise<RenderedFeed> {
  const { xml, episodeCount } = buildFeedXml(data, opts);
  const body = new TextEncoder().encode(xml);
  const digest = await crypto.subtle.digest('SHA-256', body);
  return {
    xml,
    body,
    etag: `"${toHex(digest).slice(0, 32)}"`,
    lastModified: data.lastModified,
    redirect: feedRedirect(data.podcast),
    episodeCount,
  };
}

/** Render the public feed exactly as /feed.xml serves it (the redirect setting is reported, not followed). */
export async function renderFeed(env: Pick<Env, 'DB'>, opts: RenderFeedOptions = {}): Promise<RenderedFeed> {
  const now = opts.now ?? new Date();
  return finishFeed(await loadFeedData(env.DB, now), { ...opts, now });
}
