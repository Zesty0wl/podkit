/** Podcast and episode records: types, row mapping and the common queries. */
import { all, first, parseJson } from './db';
import { nowIso } from './time';

export interface Person {
  name: string;
  role?: string;
  group?: string;
  url?: string;
  img?: string;
}

export interface Podcast {
  id: 1;
  title: string;
  description: string;
  author: string;
  email: string;
  website_url: string;
  language: string;
  copyright: string;
  artwork_key: string | null;
  explicit: boolean;
  categories: string[] | { category: string; subcategory?: string }[];
  base_url: string;
  guid: string | null;
  podcast_type: 'episodic' | 'serial';
  podtrac_enabled: boolean;
  podtrac_prefix: string;
  op3_enabled: boolean;
  op3_prefix: string;
  setup_completed: boolean;
  description_footer: string;
  feed_redirect_enabled: boolean;
  feed_redirect_url: string;
  feed_redirect_type: number;
  new_feed_url_enabled: boolean;
  new_feed_url: string;
  funding_url: string;
  funding_text: string;
  location_name: string;
  location_geo: string;
  location_osm: string;
  persons: Person[];
  timezone: string;
  theme: ThemeConfig;
  created_at: string;
  updated_at: string;
}

export interface ThemeConfig {
  preset?: string;
  tokens?: Record<string, string>;
  options?: Record<string, unknown>;
  custom_css?: string;
}

export interface Soundbite {
  startTime: number;
  duration: number;
  title?: string;
}

export interface Episode {
  id: number;
  title: string;
  slug: string;
  guid: string;
  description: string;
  audio_key: string | null;
  audio_size: number;
  audio_mime_type: string;
  duration_seconds: number;
  artwork_key: string | null;
  transcript_key: string | null;
  episode_number: number | null;
  season_number: number | null;
  episode_type: 'full' | 'trailer' | 'bonus';
  explicit: boolean;
  status: 'draft' | 'scheduled' | 'published' | 'archived';
  published_at: string | null;
  transcript_job_id: string | null;
  transcript_job_status: string;
  transcript_speakers: { detected?: string[]; mapping?: Record<string, string>; utterances?: unknown[] };
  soundbites: Soundbite[];
  persons: Person[];
  location_name: string;
  location_geo: string;
  location_osm: string;
  meta: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

type Row = Record<string, unknown>;
const bool = (v: unknown) => v === 1 || v === true || v === '1';

export function mapPodcast(r: Row): Podcast {
  return {
    ...(r as unknown as Podcast),
    explicit: bool(r.explicit),
    podtrac_enabled: bool(r.podtrac_enabled),
    op3_enabled: bool(r.op3_enabled),
    setup_completed: bool(r.setup_completed),
    feed_redirect_enabled: bool(r.feed_redirect_enabled),
    new_feed_url_enabled: bool(r.new_feed_url_enabled),
    categories: parseJson(r.categories as string, []),
    persons: parseJson(r.persons as string, []),
    theme: parseJson(r.theme as string, { preset: 'default' }),
  };
}

export function mapEpisode(r: Row): Episode {
  return {
    ...(r as unknown as Episode),
    explicit: bool(r.explicit),
    transcript_speakers: parseJson(r.transcript_speakers as string, {}),
    soundbites: parseJson(r.soundbites as string, []),
    persons: parseJson(r.persons as string, []),
    meta: parseJson(r.meta as string, {}),
  };
}

export async function getPodcast(db: D1Database): Promise<Podcast> {
  const r = await first<Row>(db, 'SELECT * FROM podcast WHERE id = 1');
  if (!r) throw new Error('podcast row missing; run migrations');
  return mapPodcast(r);
}

export function isPublished(e: Pick<Episode, 'status' | 'published_at'>, now = nowIso()): boolean {
  if (e.status === 'published') return true;
  return e.status === 'scheduled' && !!e.published_at && e.published_at <= now;
}

/** SQL fragment selecting live episodes (published, or scheduled and due). Bind nowIso() once. */
export const LIVE_EPISODES_WHERE = `(status = 'published' OR (status = 'scheduled' AND published_at <= ?))`;

export async function listLiveEpisodes(db: D1Database): Promise<Episode[]> {
  const rows = await all<Row>(
    db,
    `SELECT * FROM episodes WHERE ${LIVE_EPISODES_WHERE} ORDER BY published_at DESC, id DESC`,
    nowIso(),
  );
  return rows.map(mapEpisode);
}

export async function getEpisodeBySlug(db: D1Database, slug: string): Promise<Episode | null> {
  const r = await first<Row>(db, 'SELECT * FROM episodes WHERE slug = ?', slug);
  return r ? mapEpisode(r) : null;
}

export async function getEpisode(db: D1Database, id: number): Promise<Episode | null> {
  const r = await first<Row>(db, 'SELECT * FROM episodes WHERE id = ?', id);
  return r ? mapEpisode(r) : null;
}

/** Public origin for links, without a trailing slash. Falls back to the request origin. */
export function publicOrigin(podcast: Pick<Podcast, 'base_url'>, requestUrl?: string): string {
  const base = (podcast.base_url || '').trim().replace(/\/+$/, '');
  if (base) return base;
  return requestUrl ? new URL(requestUrl).origin : '';
}

/** Public URL for an R2 media key. */
export function mediaUrl(origin: string, key: string | null | undefined): string | null {
  if (!key) return null;
  return `${origin}/media/${key.split('/').map(encodeURIComponent).join('/')}`;
}

/** Key of the thumbnail generated next to an image (foo.jpg -> foo_thumb.webp). */
export function thumbKey(key: string): string {
  return key.replace(/\.[^./]+$/, '') + '_thumb.webp';
}
