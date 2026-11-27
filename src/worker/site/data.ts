/**
 * Data loading for the public site: the show, episode lists, neighbours and the settings the site
 * reads (distribution links, web analytics, transcript glossary).
 *
 * Settings shapes (all optional). Each group may be stored as one document or, as in Docker
 * PodKit, as flat keys; both are accepted:
 *   distribution: { apple_url, apple_show, spotify_url, spotify_show, ... }
 *                 or rows/fields named distribution_apple_url, distribution_apple_show, ...
 *   analytics:    { qwa_enabled, qwa_site, qwa_script_url, plausible_enabled, plausible_domain,
 *                   plausible_script_url, ga_enabled, ga_measurement_id }
 *                 or analytics_qwa_enabled, ... (Docker PodKit names)
 *   transcript_glossary: { corrections: [["Rifology", "Riffology"], ...] }
 */
import { all } from '../lib/db';
import { LIVE_EPISODES_WHERE, type Person } from '../lib/podcast';
import { nowIso } from '../lib/time';
import type { GlossaryPair } from './transcript';
import { normaliseGlossary } from '../integrations/assemblyai/glossary';

export interface EpisodeSummary {
  id: number;
  title: string;
  slug: string;
  description: string;
  audio_key: string | null;
  audio_mime_type: string;
  duration_seconds: number;
  artwork_key: string | null;
  episode_number: number | null;
  season_number: number | null;
  episode_type: 'full' | 'trailer' | 'bonus';
  explicit: number | boolean;
  published_at: string | null;
  artwork_version: string | number | null;
}

const SUMMARY_COLS =
  "id, title, slug, description, audio_key, audio_mime_type, duration_seconds, artwork_key, episode_number, season_number, episode_type, explicit, published_at, json_extract(meta, '$.artwork_version') AS artwork_version";

export interface ListQuery {
  page: number;
  perPage: number;
  q: string;
  season: number | null;
  order: 'newest' | 'oldest';
}

export interface ListResult {
  episodes: EpisodeSummary[];
  /** Matches for the current filters. */
  matched: number;
  /** All live episodes. */
  total: number;
  firstPublished: string | null;
  latest: EpisodeSummary | null;
  seasons: number[];
}

function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (m) => '\\' + m);
}

export async function listEpisodes(db: D1Database, q: ListQuery): Promise<ListResult> {
  const now = nowIso();
  const where = [LIVE_EPISODES_WHERE];
  const params: (string | number)[] = [now];
  if (q.season !== null) {
    where.push('season_number = ?');
    params.push(q.season);
  }
  if (q.q) {
    const like = `%${likeEscape(q.q)}%`;
    where.push(`(title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')`);
    params.push(like, like);
  }
  const order = q.order === 'oldest' ? 'published_at ASC, id ASC' : 'published_at DESC, id DESC';
  const w = where.join(' AND ');
  const [page, matched, stats, latest, seasons] = await db.batch([
    db.prepare(`SELECT ${SUMMARY_COLS} FROM episodes WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .bind(...params, q.perPage, (q.page - 1) * q.perPage),
    db.prepare(`SELECT COUNT(*) AS n FROM episodes WHERE ${w}`).bind(...params),
    db.prepare(`SELECT COUNT(*) AS n, MIN(published_at) AS first FROM episodes WHERE ${LIVE_EPISODES_WHERE}`).bind(now),
    db.prepare(`SELECT ${SUMMARY_COLS} FROM episodes WHERE ${LIVE_EPISODES_WHERE} AND audio_key IS NOT NULL ORDER BY published_at DESC, id DESC LIMIT 1`).bind(now),
    db.prepare(`SELECT DISTINCT season_number AS s FROM episodes WHERE ${LIVE_EPISODES_WHERE} AND season_number IS NOT NULL ORDER BY season_number`).bind(now),
  ]);
  const st = (stats.results[0] ?? {}) as { n?: number; first?: string | null };
  return {
    episodes: page.results as unknown as EpisodeSummary[],
    matched: Number((matched.results[0] as { n?: number } | undefined)?.n ?? 0),
    total: Number(st.n ?? 0),
    firstPublished: st.first ?? null,
    latest: (latest.results[0] as unknown as EpisodeSummary | undefined) ?? null,
    seasons: (seasons.results as { s: number }[]).map((r) => r.s),
  };
}

export interface Neighbours {
  older: Pick<EpisodeSummary, 'slug' | 'title'> | null;
  newer: Pick<EpisodeSummary, 'slug' | 'title'> | null;
}

export async function episodeNeighbours(db: D1Database, ep: { id: number; published_at: string | null }): Promise<Neighbours> {
  if (!ep.published_at) return { older: null, newer: null };
  const now = nowIso();
  const [older, newer] = await db.batch([
    db.prepare(
      `SELECT slug, title FROM episodes WHERE ${LIVE_EPISODES_WHERE} AND (published_at < ? OR (published_at = ? AND id < ?))
       ORDER BY published_at DESC, id DESC LIMIT 1`,
    ).bind(now, ep.published_at, ep.published_at, ep.id),
    db.prepare(
      `SELECT slug, title FROM episodes WHERE ${LIVE_EPISODES_WHERE} AND (published_at > ? OR (published_at = ? AND id > ?))
       ORDER BY published_at ASC, id ASC LIMIT 1`,
    ).bind(now, ep.published_at, ep.published_at, ep.id),
  ]);
  return {
    older: (older.results[0] as Neighbours['older']) ?? null,
    newer: (newer.results[0] as Neighbours['newer']) ?? null,
  };
}

export async function recentEpisodes(db: D1Database, limit = 3): Promise<Pick<EpisodeSummary, 'slug' | 'title' | 'published_at'>[]> {
  return all(db, `SELECT slug, title, published_at FROM episodes WHERE ${LIVE_EPISODES_WHERE} ORDER BY published_at DESC, id DESC LIMIT ?`, nowIso(), limit);
}

/** Every live episode (slug + dates) for the sitemap. */
export async function sitemapEpisodes(db: D1Database): Promise<{ slug: string; published_at: string | null; updated_at: string | null }[]> {
  return all(db, `SELECT slug, published_at, updated_at FROM episodes WHERE ${LIVE_EPISODES_WHERE} ORDER BY published_at DESC, id DESC`, nowIso());
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface SiteSettings {
  distribution: { key: string; name: string; url: string }[];
  analytics: Analytics;
  glossary: GlossaryPair[];
  /** Cache-busting version for the show cover (`feed` settings document, as the feed uses). */
  artworkVersion: string | null;
  /** A YouTube API client is configured, so Google requires a link to /yt-privacy. */
  youtubePrivacy: boolean;
}

export interface Analytics {
  qwa: { site: string; script: string } | null;
  plausible: { domain: string; script: string } | null;
  ga: string | null;
}

export const PLATFORMS: { key: string; name: string; icon: string }[] = [
  { key: 'apple', name: 'Apple Podcasts', icon: 'apple.png' },
  { key: 'spotify', name: 'Spotify', icon: 'spotify.png' },
  { key: 'amazon', name: 'Amazon Music', icon: 'amazon.png' },
  { key: 'youtube', name: 'YouTube Music', icon: 'youtube_music.png' },
  { key: 'overcast', name: 'Overcast', icon: 'overcast.png' },
  { key: 'pocketcasts', name: 'Pocket Casts', icon: 'pocketcasts.png' },
  { key: 'deezer', name: 'Deezer', icon: 'deezer.png' },
  { key: 'iheart', name: 'iHeartRadio', icon: 'iheart.png' },
  { key: 'castbox', name: 'Castbox', icon: 'castbox.png' },
  { key: 'pandora', name: 'Pandora', icon: 'pandora.png' },
  { key: 'podchaser', name: 'Podchaser', icon: 'podchaser.png' },
  { key: 'podcastindex', name: 'Podcast Index', icon: 'podcastindex.svg' },
];

const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true' || v === 'on';
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const httpsUrl = (v: unknown) => {
  const s = str(v);
  return /^https:\/\/[^\s"'<>]+$/i.test(s) ? s : '';
};

export async function loadSiteSettings(db: D1Database): Promise<SiteSettings> {
  const rows = await all<{ key: string; value: string }>(
    db,
    `SELECT key, value FROM settings
     WHERE key IN ('distribution', 'analytics', 'transcript_glossary', 'feed', 'youtube')
        OR key LIKE 'distribution\\_%' ESCAPE '\\' OR key LIKE 'analytics\\_%' ESCAPE '\\'`,
  );
  // Flatten everything into Docker-style names: distribution_apple_url, analytics_qwa_site, ...
  const flat: Record<string, unknown> = {};
  let glossary: GlossaryPair[] = [];
  let artworkVersion: string | null = null;
  let youtubePrivacy = false;
  for (const r of rows) {
    let v: unknown;
    try {
      v = JSON.parse(r.value);
    } catch {
      continue;
    }
    if (r.key === 'distribution' || r.key === 'analytics') {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          flat[k.startsWith(r.key + '_') ? k : `${r.key}_${k}`] = val;
        }
      }
    } else if (r.key === 'youtube') {
      youtubePrivacy = !!str((v as { client_id?: unknown })?.client_id);
    } else if (r.key === 'feed') {
      artworkVersion = versionOf((v as { artwork_version?: unknown })?.artwork_version);
    } else if (r.key === 'transcript_glossary') {
      // Same document the transcription module edits: {corrections: [{from, to}], boost_terms}.
      glossary = normaliseGlossary(v).corrections.map((c): GlossaryPair => [c.from, c.to]);
    } else {
      flat[r.key] = v;
    }
  }

  const distribution = PLATFORMS.flatMap((p) => {
    const url = str(flat[`distribution_${p.key}_url`]);
    const show = truthy(flat[`distribution_${p.key}_show`]);
    return url && show && /^https?:\/\//i.test(url) ? [{ key: p.key, name: p.name, url }] : [];
  });

  // QWA replaces Plausible when both are on (it understands plausible() calls; both would double count).
  const qwaSite = str(flat.analytics_qwa_site);
  // No built-in instance: QWA only runs with a script URL of the show's own choosing.
  const qwaScript = httpsUrl(flat.analytics_qwa_script_url);
  const qwa = truthy(flat.analytics_qwa_enabled) && qwaSite && qwaScript ? { site: qwaSite, script: qwaScript } : null;
  const pDomain = str(flat.analytics_plausible_domain);
  const pScript = httpsUrl(flat.analytics_plausible_script_url);
  const plausible = !qwa && truthy(flat.analytics_plausible_enabled) && pDomain && pScript ? { domain: pDomain, script: pScript } : null;
  const gaId = str(flat.analytics_ga_measurement_id);
  const ga = truthy(flat.analytics_ga_enabled) && /^[A-Z0-9-]{4,30}$/i.test(gaId) ? gaId : null;

  return { distribution, analytics: { qwa, plausible, ga }, glossary, artworkVersion, youtubePrivacy };
}

/** `artwork_version` (number or word) as a query-string value, or null. */
export function versionOf(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(Math.trunc(v));
  if (typeof v === 'string' && /^\w{1,40}$/.test(v)) return v;
  return null;
}

/** Clean persons list (drop entries without a name). */
export function cleanPersons(list: unknown): Person[] {
  if (!Array.isArray(list)) return [];
  return list.filter((p): p is Person => !!p && typeof p === 'object' && typeof (p as Person).name === 'string' && !!(p as Person).name.trim());
}
