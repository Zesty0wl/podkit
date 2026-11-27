import type { Person } from '../../../components/PersonsEditor';
import type { EpisodeStatus } from '../../../components/StatusBadge';

export interface Soundbite {
  startTime: number;
  duration: number;
  title?: string;
}

/** GET /api/episodes/:id `episode` shape. */
export interface AdminEpisode {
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
  status: EpisodeStatus;
  published_at: string | null;
  soundbites: Soundbite[];
  persons: Person[];
  location_name: string;
  location_geo: string;
  location_osm: string;
  meta: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  audio_url: string | null;
  artwork_url: string | null;
  artwork_thumb_url: string | null;
  transcript_url: string | null;
  public_url: string;
  published_local: string | null;
  is_live: boolean;
}

export interface EpisodeResponse {
  episode: AdminEpisode;
  warnings: string[];
  audio_job: { id: string; status: string; progress: number; message: string } | null;
  publish_deferred?: boolean;
  artwork?: { warnings?: string[] };
}

/** Fields edited in the form and sent with Save. */
export interface EpisodeForm {
  title: string;
  slug: string;
  description: string;
  episode_number: string;
  season_number: string;
  episode_type: 'full' | 'trailer' | 'bonus';
  explicit: boolean;
  persons: Person[];
  soundbites: Soundbite[];
  location_name: string;
  location_geo: string;
  location_osm: string;
}

export function toForm(e: AdminEpisode): EpisodeForm {
  return {
    title: e.title,
    slug: e.slug,
    description: e.description,
    episode_number: e.episode_number === null ? '' : String(e.episode_number),
    season_number: e.season_number === null ? '' : String(e.season_number),
    episode_type: e.episode_type,
    explicit: e.explicit,
    persons: e.persons,
    soundbites: e.soundbites,
    location_name: e.location_name,
    location_geo: e.location_geo,
    location_osm: e.location_osm,
  };
}

/** PATCH body with only the fields that differ from the saved episode. */
export function formPatch(e: AdminEpisode, f: EpisodeForm): Record<string, unknown> {
  const base = toForm(e);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(f) as (keyof EpisodeForm)[]) {
    if (JSON.stringify(f[k]) === JSON.stringify(base[k])) continue;
    if (k === 'episode_number' || k === 'season_number') out[k] = f[k] === '' ? null : Number(f[k]);
    else if (k === 'persons') out[k] = f.persons.filter((p) => p.name.trim());
    else out[k] = f[k];
  }
  return out;
}
