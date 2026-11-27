/**
 * Podcast-aware social copy rules (port of the text half of social_service.py).
 * Everything here is pure and deterministic, so it is unit-tested directly.
 */

export const PLATFORM_NAMES: Record<string, string> = {
  x: 'X (Twitter)',
  twitter: 'X (Twitter)',
  bluesky: 'Bluesky',
  threads: 'Threads',
  facebook: 'Facebook',
  instagram: 'Instagram',
};

/** Networks Omnipost can publish to, in display order. */
export const OMNIPOST_PLATFORMS = ['twitter', 'bluesky', 'threads', 'facebook', 'instagram'] as const;
export type SocialPlatform = (typeof OMNIPOST_PLATFORMS)[number];

/**
 * Platform hard limits for a whole post. X counts any URL as 23 chars against 280;
 * Bluesky counts the full URL against its 300 graphemes.
 */
export const PLATFORM_LIMITS: Record<string, number> = {
  shared: 260,
  x: 280,
  twitter: 280,
  bluesky: 300,
  threads: 500,
  facebook: 63206,
  instagram: 2200,
};

export const DEFAULT_BLUESKY_COMMENT = 'Listen to the full episode: {url}';
export const blueskyComment = (url: string) => DEFAULT_BLUESKY_COMMENT.replace('{url}', url);

export const SOCIAL_NEW_RELEASE_WINDOW_MS = 7 * 86400_000;

/** Length in code points (what Python's len() counted). */
export function cpLen(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]+/gu;

/** Remove emoji and tidy any whitespace they leave behind. */
export function stripEmoji(text: string): string {
  let cleaned = text.replace(EMOJI_RE, '');
  cleaned = cleaned.replace(/ {2,}/g, ' ');
  return cleaned.replace(/^ +| +$/gm, '');
}

/** House style bans em dashes: spaced dashes become commas, unspaced ones hyphens. */
export function normaliseDashes(text: string): string {
  return text.replace(/\s+[—–]\s+/g, ', ').replace(/[—–]/g, '-');
}

/** Post length as the platform counts it (X: every link is 23 chars). */
export function effectiveLength(platform: string, text: string): number {
  if (platform === 'x' || platform === 'twitter') return cpLen(text.replace(/https?:\/\/\S+/g, 'x'.repeat(23)));
  return cpLen(text);
}

function rstripChars(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1])) end--;
  return s.slice(0, end);
}

/**
 * Trim text into a character budget, preferring a complete-sentence ending, then a word
 * boundary with an ellipsis.
 */
export function trimText(platform: string, body: string, budget: number): string {
  if (effectiveLength(platform, body) <= budget) return body;
  const chars = [...body];
  // Reserve one character for a possible ellipsis.
  while (chars.length && effectiveLength(platform, chars.join('')) > budget - 1) chars.pop();
  body = chars.join('');
  const sentenceEnd = Math.max(body.lastIndexOf('. '), body.lastIndexOf('! '), body.lastIndexOf('? '));
  if (sentenceEnd > body.length * 0.5) return body.slice(0, sentenceEnd + 1);
  if (body.includes(' ')) body = body.slice(0, body.lastIndexOf(' '));
  body = rstripChars(body.trimEnd(), '.,;:');
  return body ? `${body}…` : '';
}

/**
 * Trim an over-limit post. A trailing link is preserved; for the hook + "what this is"
 * two-paragraph structure, the hook is trimmed and the final paragraph kept whole.
 */
export function fitToLimit(platform: string, text: string, url?: string): string {
  const limit = PLATFORM_LIMITS[platform] ?? 280;
  if (effectiveLength(platform, text) <= limit) return text;
  const stripped = text.trimEnd();

  if (url && stripped.endsWith(url)) {
    const body = stripped.slice(0, -url.length).trimEnd();
    const linkCost = platform === 'x' || platform === 'twitter' ? 23 : cpLen(url);
    const trimmed = trimText(platform, body, limit - linkCost - 2);
    return trimmed ? `${trimmed}\n\n${url}` : url;
  }

  // Two-paragraph post: cut the hook, never the closing explainer line.
  const paras = stripped.split('\n\n');
  if (paras.length >= 2) {
    const tail = paras.slice(1).join('\n\n');
    const hookBudget = limit - effectiveLength(platform, tail) - 2;
    if (hookBudget >= 40) {
      const hook = trimText(platform, paras[0], hookBudget);
      if (hook) return `${hook}\n\n${tail}`;
    }
  }
  const trimmed = trimText(platform, stripped, limit);
  return trimmed || [...stripped].slice(0, limit).join('');
}

/** Append PodKit's verified episode URL where the platform profile uses it. */
export function appendEpisodeLink(platform: string, text: string, url: string): string {
  if (platform !== 'threads' && platform !== 'facebook' && platform !== 'instagram') return text;
  const label = platform === 'instagram' ? 'Episode URL:' : 'Listen to the full episode:';
  const suffix = `${label} ${url}`;
  const budget = PLATFORM_LIMITS[platform] - effectiveLength(platform, suffix) - 2;
  const body = trimText(platform, text.trimEnd(), budget);
  return body ? `${body}\n\n${suffix}` : suffix;
}

/** Apply deterministic platform transport rules to verified shared copy. */
export function adaptSharedSocialText(platform: string, text: string, url: string): string {
  // Remove any transport URL from a previously adapted draft before reusing it.
  text = text.replace(/\s*(?:Listen to the full episode:|Episode URL:)?\s*https?:\/\/\S+/gi, '');
  // The shared prompt forbids hashtags; keep the strictest variant suitable anyway.
  text = text.replace(/(?<![\p{L}\p{N}_])#[\p{L}\p{N}_]+/gu, '');
  text = text.replace(/ +\n/g, '\n');
  text = text.replace(/ {2,}/g, ' ').trim();
  text = fitToLimit(platform, text);
  return appendEpisodeLink(platform, text, url);
}

export interface CopyPodcast {
  title: string;
  description?: string;
  base_url: string;
}
export interface CopyEpisode {
  title: string;
  slug: string;
  description?: string;
  episode_number?: number | null;
  published_at?: string | null;
}

export function showShortName(podcast: Pick<CopyPodcast, 'title'>): string {
  return ((podcast.title || 'the show').split(':')[0] ?? '').trim() || 'the show';
}

export function episodeUrl(episode: Pick<CopyEpisode, 'slug'>, podcast: Pick<CopyPodcast, 'base_url'>): string {
  const base = (podcast.base_url || '').trim().replace(/\/+$/, '');
  return `${base}/episode/${episode.slug}`;
}

/** Whether an episode is old enough that social copy must be a re-share. */
export function isArchiveEpisode(episode: Pick<CopyEpisode, 'published_at'>, now = new Date()): boolean {
  if (!episode.published_at) return false;
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(episode.published_at) ? episode.published_at : episode.published_at.replace(' ', 'T') + 'Z');
  if (Number.isNaN(t)) return false;
  return t < now.getTime() - SOCIAL_NEW_RELEASE_WINDOW_MS;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Keep the standard episode label consistent with release age. */
export function normaliseSocialFreshness(text: string, podcast: Pick<CopyPodcast, 'title'>, archive: boolean): string {
  const name = showShortName(podcast);
  const newLabel = `New ${name} episode:`;
  const archiveLabel = `From the ${name} archive:`;
  const source = archive ? archiveLabel : newLabel;
  const target = archive ? newLabel : archiveLabel;
  return text.replace(new RegExp(escapeRegExp(target), 'gi'), () => source);
}

export interface Draft {
  text: string;
  warning?: string;
  comment?: string;
}

/** Build platform variants from already generated or user-approved copy. */
export function buildSocialDrafts(
  episode: CopyEpisode,
  podcast: CopyPodcast,
  platforms: string[],
  sharedText: string,
  opts: { warning?: string; archive?: boolean; now?: Date } = {},
): Record<string, Draft> {
  const archive = opts.archive ?? isArchiveEpisode(episode, opts.now);
  sharedText = normaliseSocialFreshness(sharedText, podcast, archive);
  const url = episodeUrl(episode, podcast);
  const drafts: Record<string, Draft> = {};
  for (const platform of platforms) {
    const d: Draft = { text: adaptSharedSocialText(platform, sharedText, url) };
    if (opts.warning) d.warning = opts.warning;
    if (platform === 'bluesky') d.comment = blueskyComment(url);
    drafts[platform] = d;
  }
  return drafts;
}

/**
 * Non-AI fallback copy when no provider is configured (or, for unattended backfill posts,
 * when the AI copy can't be trusted).
 */
export function fallbackSocialText(
  episode: CopyEpisode,
  podcast: CopyPodcast,
  platform = 'twitter',
  opts: { archive?: boolean; now?: Date } = {},
): string {
  const archive = opts.archive ?? isArchiveEpisode(episode, opts.now);
  const name = showShortName(podcast);
  const num = episode.episode_number ? `Episode ${episode.episode_number}: ` : '';
  const prefix = archive ? `From the ${name} archive:` : `New ${name} episode:`;
  const copy = `${prefix} ${num}${episode.title}.`;
  return appendEpisodeLink(platform, fitToLimit(platform, copy), episodeUrl(episode, podcast));
}

// ---------------------------------------------------------------------------
// HTML flattening for prompts
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘',
  ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', hellip: '…', eacute: 'é', copy: '©',
};

export function unescapeHtml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/**
 * Flatten HTML to text while keeping structure: list items become '- ' lines and block ends
 * become line breaks, so the model never welds separate topics into one story.
 */
export function stripHtml(markup: string): string {
  let text = (markup || '').replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/(p|div|h[1-6]|ul|ol|li)>/gi, '\n');
  text = text.replace(/<li[^>]*>/gi, '\n- ');
  text = text.replace(/<[^>]+>/g, ' ');
  text = unescapeHtml(text);
  text = text.replace(/[ \t]+/g, ' ');
  text = text.replace(/ ?\n ?/g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}
