/** Shapes of the /api/stats responses (see src/worker/stats/queries.ts). */

export type Dimension = 'platform' | 'country' | 'city' | 'device_type' | 'device_name' | 'episode' | 'referrer' | 'hour' | 'dow';

export interface Totals {
  downloads: number;
  unique_ips: number;
  episodes: number;
  youtube: number;
  complete: number;
  per_day: number;
}

export interface SeriesPoint {
  t: string;
  downloads: number;
  platforms: Record<string, number>;
}

export interface BreakdownRow {
  key: string | number;
  label: string;
  downloads: number;
  unique_ips: number;
  share: number;
  slot?: number;
  country?: string;
  slug?: string | null;
  guid?: string;
  published_at?: string | null;
  own_site?: boolean;
}

export interface Breakdown {
  dimension: Dimension;
  total: number;
  rows: BreakdownRow[];
  with_value?: number;
}

export interface Release {
  id: number;
  title: string;
  slug: string;
  published_at: string;
  date: string;
}

export interface StatsEvent {
  id: number;
  time: string;
  date: string;
  hour: number;
  episode_id: number | null;
  episode: string;
  slug: string | null;
  platform: string;
  platform_key: string;
  device: string;
  device_name: string;
  country: string;
  country_name: string;
  region: string;
  city: string;
  as_org: string;
  referrer: string;
  /** Listener ID ("L-3f9a2c1e04b7"), '' for YouTube rows. */
  listener: string;
  /** The IP address is still held (under 24 hours old), so an admin can reveal it. */
  ip_held: boolean;
  user_agent: string;
  range: string;
  complete: boolean;
  source: string;
  views: number;
  category: 'listen' | 'duplicate' | 'bot' | 'metadata' | 'filtered' | string;
  bot_name: string;
  synthetic_time: boolean;
  file?: string;
  asn?: number | null;
}

export interface ExploreResponse {
  filters: { start: string; end: string; episodes: number[]; platforms: string[]; countries: string[]; device_types: string[]; source: string; days: number };
  granularity: 'hour' | 'day' | 'week' | 'month';
  totals: Totals;
  previous: Totals & { start: string; end: string };
  change: Record<'downloads' | 'unique_ips' | 'per_day' | 'youtube', number | null>;
  peak: { t: string; downloads: number } | null;
  series: SeriesPoint[];
  previous_series: number[];
  releases: Release[];
  breakdowns: Record<Dimension, Breakdown>;
  heatmap: { days: string[]; grid: number[][]; max: number };
  events: StatsEvent[] | null;
  data_start: string | null;
  timezone: string;
  /** Admin signed in to the console: may reveal held IP addresses (audited). */
  can_reveal_ip: boolean;
}

export interface ExplainRow {
  key: string | number;
  label: string;
  downloads: number;
  typical: number;
  excess: number;
  slug?: string | null;
  slot?: number;
}

export interface ExplainResponse {
  date: string;
  baseline_days: number;
  downloads: number;
  typical: number;
  excess: number;
  ratio: number | null;
  dimensions: Record<string, ExplainRow[]>;
  hourly: { hour: number; downloads: number; typical: number }[];
  releases: Release[];
}

export interface LaunchRow {
  id: number;
  guid: string;
  slug: string;
  title: string;
  published_at: string;
  age_days: number;
  total: number;
  youtube: number;
  last_7_days: number;
  day_1: number | null;
  day_3: number | null;
  day_7: number | null;
  day_30: number | null;
  day_90: number | null;
  rank_day_1?: number | null;
  rank_day_7?: number | null;
  rank_day_30?: number | null;
  rank_total?: number | null;
  of_day_1?: number;
  of_day_7?: number;
  of_day_30?: number;
  of_total?: number;
}

export interface Benchmark {
  median: (number | null)[];
  p25: (number | null)[];
  p75: (number | null)[];
  episodes: number[];
}

export interface LaunchStatus {
  at: number;
  value: number;
  typical: number;
  vs_typical_percent: number | null;
  above_p75: boolean;
  below_p25: boolean;
}

export interface LaunchComparison {
  unit: 'hour' | 'day';
  horizon: number;
  episode: (number | null)[];
  benchmark: Benchmark | null;
  benchmark_size: number;
  status: LaunchStatus | null;
}

export interface LaunchResponse {
  unit: 'hour' | 'day';
  horizon: number;
  benchmark: Benchmark | null;
  benchmark_size: number;
  benchmark_from: string | null;
  episodes: { id: number; guid: string; slug: string; title: string; published_at: string; curve: (number | null)[] | null }[];
}

export interface Insight {
  level: 'critical' | 'serious' | 'warning' | 'good' | 'info';
  icon: string;
  text: string;
  meta: string;
  link?: string;
  link_text?: string;
}

export interface PlatformSlice {
  key: string;
  label: string;
  slot: number;
  downloads: number;
  change?: number | null;
}

export interface OverviewResponse {
  today: string;
  timezone: string;
  podcast_title: string;
  artwork_key: string | null;
  kpis: {
    last_30: number;
    last_30_change: number | null;
    last_7: number;
    last_7_change: number | null;
    per_day_30: number;
    all_time: number;
    since: string;
    listeners_30: number;
    listeners_30_change: number | null;
    youtube_share_30: number;
    back_catalogue_share_30: number;
    complete_share_30: number;
    episodes_live: number;
  };
  trend: { labels: string[]; downloads: number[]; average: (number | null)[]; releases: Release[] };
  latest: (LaunchComparison & { id: number; title: string; slug: string; published_at: string; artwork_key: string | null; age_hours: number; stats: LaunchRow | null }) | null;
  recent: (LaunchRow & { day_1_vs_median: number | null; day_7_vs_median: number | null; day_30_vs_median: number | null })[];
  medians: { day_1: number | null; day_7: number | null; day_30: number | null };
  top_week: (BreakdownRow & { back_catalogue: boolean })[];
  top_week_back_share: number;
  platforms: PlatformSlice[];
  countries: BreakdownRow[];
  countries_total: number;
  insights: Insight[];
  scheduled: { id: number; title: string; published_at: string } | null;
  drafts: number;
}

export interface RecentListen {
  timestamp: string;
  episode: string;
  episode_slug: string | null;
  country: string;
  country_code: string;
  city: string;
  platform: string;
  platform_key: string;
  device: string;
  device_name: string;
  referrer: string;
  user_agent: string;
  download_type: 'listen' | 'duplicate' | 'bot';
  listener_id: string;
  byte_range: string;
  complete: boolean;
}

export interface EpisodesResponse {
  episodes: { id: number; guid: string; slug: string; title: string; published_at: string | null; episode_number: number | null }[];
  data_start: string | null;
  data_end: string | null;
  today: string;
  timezone: string;
}

export interface EpisodeSummaryResponse {
  episode: { id: number; guid: string; slug: string; title: string; status: string; published_at: string | null; artwork_key: string | null; live: boolean };
  launch_row: LaunchRow | null;
  neighbours: LaunchRow[];
  youtube_videos: { video_id: string; title: string; views: number }[];
  episodes_count: number;
  data_start: string | null;
  comparison: LaunchComparison | null;
}

export interface PipelineResponse {
  days: ({ date: string } & Partial<Record<'listen' | 'duplicate' | 'bot' | 'metadata' | 'filtered', number>>)[];
  totals: Partial<Record<string, number>>;
  top_bots: { label: string; count: number }[];
  recent: StatsEvent[];
}

export interface DownloadLogResponse {
  entries: StatsEvent[];
  next: string | null;
  /** Admin signed in to the console: may reveal held IP addresses (audited). */
  can_reveal_ip: boolean;
  ip_retention_hours: number;
  /** Past downloads still waiting for a listener ID (admins only; 0 otherwise). */
  listener_backlog: number;
}

export interface RevealIpResponse {
  ip: string;
  listener: string;
  requested_at: string;
  expires_at: string;
}

export interface ForensicsResponse {
  generated_at: string;
  timezone: string;
  summary: {
    downloads_30: number;
    downloads_prev_30: number;
    listeners_30: number;
    suspect_30: number;
    suspect_listeners_30: number;
    suspect_prev_30: number;
    unknown_country_30: number;
    anomalies: number;
    flagged_listeners: number;
    flagged_networks: number;
  };
  anomalies: {
    date: string;
    kind: 'spike' | 'dip';
    downloads: number;
    typical: number;
    releases: string[];
    listeners: number;
    per_listener: number;
    distinct_episodes: number;
    back_catalogue_share: number;
    sweeper_listeners: number;
    sweeper_downloads: number;
    top_listeners: { listener: string; downloads: number; episodes: number; country: string; first: string; last: string; user_agent: string }[];
  }[];
  listener_scan: {
    listener: string;
    country: string;
    total: number;
    peak_day_downloads: number;
    peak_day_episodes: number;
    active_days: number;
    user_agent: string;
    main_referrer: string;
    platform: string;
    whole_file_share: number;
    peak_window: { date: string; first: string; last: string; minutes: number } | null;
  }[];
  networks: { net: string; countries: string; downloads: number; listeners: number; user_agents: number; episodes: number; days: number; reasons: string[] }[];
  referrers: { referrer: string; downloads: number; listeners: number; user_agents: number; days: number; countries: string; notes: string[] }[];
  outdated_browsers: { downloads: number; listeners: number; example: string };
  listener_baseline: { median: number; p95: number; p99: number; listener_days: number } | null;
}
