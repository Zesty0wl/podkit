/**
 * Website-related settings stored in the `settings` table, shared by the admin API (writes them)
 * and the public site (reads them). Comments (Remark42) are theme tokens in src/shared/theme.ts. Keys match Docker PodKit's podcast.settings so a migrated show
 * keeps its values: each key is its own `settings` row holding a JSON value.
 */

// ---------------------------------------------------------------------------
// Web analytics (one row per key; values are booleans or strings)
// ---------------------------------------------------------------------------

export const QWA_DEFAULT_SCRIPT_URL = 'https://analytics.bzwrd.co.uk/t.js';

export const ANALYTICS_KEYS = {
  qwa_enabled: 'analytics_qwa_enabled',
  qwa_site: 'analytics_qwa_site',
  qwa_script_url: 'analytics_qwa_script_url',
  plausible_enabled: 'analytics_plausible_enabled',
  plausible_domain: 'analytics_plausible_domain',
  plausible_script_url: 'analytics_plausible_script_url',
  ga_enabled: 'analytics_ga_enabled',
  ga_measurement_id: 'analytics_ga_measurement_id',
} as const;

export interface WebsiteAnalytics {
  /** Quick Web Analytics. Takes over from Plausible when both are enabled. */
  qwa_enabled: boolean;
  qwa_site: string;
  qwa_script_url: string;
  plausible_enabled: boolean;
  plausible_domain: string;
  plausible_script_url: string;
  ga_enabled: boolean;
  ga_measurement_id: string;
}

/** Build the analytics config from a map of settings rows (key -> parsed JSON value). */
export function analyticsFromSettings(rows: Record<string, unknown>): WebsiteAnalytics {
  const b = (k: string) => rows[k] === true || rows[k] === 1 || rows[k] === '1' || rows[k] === 'true';
  const s = (k: string) => (typeof rows[k] === 'string' ? (rows[k] as string).trim() : '');
  return {
    qwa_enabled: b(ANALYTICS_KEYS.qwa_enabled),
    qwa_site: s(ANALYTICS_KEYS.qwa_site),
    qwa_script_url: s(ANALYTICS_KEYS.qwa_script_url) || QWA_DEFAULT_SCRIPT_URL,
    plausible_enabled: b(ANALYTICS_KEYS.plausible_enabled),
    plausible_domain: s(ANALYTICS_KEYS.plausible_domain),
    plausible_script_url: s(ANALYTICS_KEYS.plausible_script_url),
    ga_enabled: b(ANALYTICS_KEYS.ga_enabled),
    ga_measurement_id: s(ANALYTICS_KEYS.ga_measurement_id),
  };
}

// ---------------------------------------------------------------------------
// Distribution ("listen on" links). Keys: distribution_<id>_url, distribution_<id>_show, itunes_show_id
// ---------------------------------------------------------------------------

export interface DirectoryDef {
  id: string;
  name: string;
  /** Where to submit the show, shown in the admin console. */
  submitUrl?: string;
}

export const DISTRIBUTION_DIRECTORIES: DirectoryDef[] = [
  { id: 'apple', name: 'Apple Podcasts', submitUrl: 'https://podcastsconnect.apple.com/' },
  { id: 'spotify', name: 'Spotify', submitUrl: 'https://podcasters.spotify.com/' },
  { id: 'amazon', name: 'Amazon Music', submitUrl: 'https://podcasters.amazon.com/' },
  { id: 'youtube', name: 'YouTube', submitUrl: 'https://studio.youtube.com/' },
  { id: 'iheart', name: 'iHeartRadio', submitUrl: 'https://www.iheart.com/content/submit-your-podcast/' },
  { id: 'podcastindex', name: 'Podcast Index', submitUrl: 'https://podcastindex.org/add' },
  { id: 'pocketcasts', name: 'Pocket Casts', submitUrl: 'https://pocketcasts.com/submit/' },
  { id: 'overcast', name: 'Overcast' },
  { id: 'castbox', name: 'Castbox', submitUrl: 'https://castbox.fm/creator/channels' },
  { id: 'deezer', name: 'Deezer', submitUrl: 'https://podcasters.deezer.com/' },
  { id: 'pandora', name: 'Pandora', submitUrl: 'https://amp.pandora.com/podcasts' },
  { id: 'podchaser', name: 'Podchaser', submitUrl: 'https://www.podchaser.com/creators' },
];

export const distributionUrlKey = (id: string) => `distribution_${id}_url`;
export const distributionShowKey = (id: string) => `distribution_${id}_show`;
export const ITUNES_SHOW_ID_KEY = 'itunes_show_id';

/** Every settings key the distribution page reads or writes. */
export function distributionKeys(): string[] {
  return [
    ...DISTRIBUTION_DIRECTORIES.flatMap((d) => [distributionUrlKey(d.id), distributionShowKey(d.id)]),
    ITUNES_SHOW_ID_KEY,
  ];
}

export interface DistributionLink {
  id: string;
  name: string;
  url: string;
  /** Show this link on the public website. */
  show: boolean;
}

export function distributionFromSettings(rows: Record<string, unknown>): DistributionLink[] {
  return DISTRIBUTION_DIRECTORIES.map((d) => {
    const url = typeof rows[distributionUrlKey(d.id)] === 'string' ? (rows[distributionUrlKey(d.id)] as string) : '';
    return { id: d.id, name: d.name, url, show: !!url && rows[distributionShowKey(d.id)] === true };
  });
}

/** Apple show ID from an Apple Podcasts URL (".../id1691556696"). */
export function extractItunesId(url: string): string | null {
  const m = /\/id(\d{5,})/.exec(url) ?? /[?&]id=(\d{5,})/.exec(url);
  return m ? m[1] : null;
}
