/**
 * SEO helpers, ported from Docker PodKit's seo_utils.py and description_meta.py.
 */
import { clip, htmlToText, showDate } from './text';

// A leading episode-code segment such as "RIFF090 - " or "RIFF090: ". The token must contain a
// digit and no space, so band names like "Blink 182" or "U2" on their own are not stripped.
const CODE_PREFIX = /^\s*[A-Za-z]*\d[A-Za-z0-9]*\s*[-–—:]\s*/;
// The auto-generated show-notes heading that precedes the real prose.
const DESC_MARKER = /episode description\s*<\/h\d>/i;

/** ISO-8601 duration (PT1H33M53S); null for a missing or zero duration. */
export function iso8601Duration(seconds: number | null | undefined): string | null {
  const total = Math.floor(Number(seconds) || 0);
  if (total <= 0) return null;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  let out = 'PT';
  if (h) out += `${h}H`;
  if (m) out += `${m}M`;
  if (s || out === 'PT') out += `${s}S`;
  return out;
}

/**
 * Strip a leading episode code ("RIFF090 - ") from a title for <title>, og:title and schema names,
 * so search results lead with the band and album. The visible <h1> keeps the original title.
 */
export function cleanEpisodeTitle(title: string | null | undefined): string {
  if (!title) return '';
  const cleaned = title.replace(CODE_PREFIX, '').trim();
  return cleaned || title.trim();
}

/**
 * Meta/OG description from an episode's HTML description. Prefers the prose after the generated
 * "Episode Description" heading so the Hosts/Duration/Release preamble never lands in a snippet.
 */
export function metaDescription(descriptionHtml: string | null | undefined, fallbackHtml = '', limit = 155): string {
  const raw = descriptionHtml || '';
  const parts = raw.split(DESC_MARKER);
  const body = parts.length > 1 ? parts.slice(1).join(' ') : raw;
  let text = htmlToText(body);
  if (!text) text = htmlToText(raw);
  if (!text) text = htmlToText(fallbackHtml);
  if (!text) return '';
  return clip(text, limit);
}

/** "~94 minutes" from seconds, or null. */
export function durationLabel(seconds: number | null | undefined): string | null {
  if (!seconds || seconds <= 0) return null;
  return `~${Math.max(1, Math.round(seconds / 60))} minutes`;
}

/** "22 June 2026" for a live or scheduled episode, else "Not scheduled". */
export function releaseLabel(publishedAt: string | null, status: string, tz: string): string {
  if (publishedAt && (status === 'published' || status === 'scheduled')) {
    const d = showDate(publishedAt, tz);
    if (d) return d;
  }
  return 'Not scheduled';
}

/**
 * Correct the Duration/Release values in the generated show-notes metadata block
 * (`<strong>Duration:</strong> ~94 minutes<br>`). Only the text after each label changes.
 */
export function correctMetadataBlock(html: string, values: { duration?: string | null; release?: string | null }): string {
  if (!html) return html;
  let out = html;
  for (const [label, value] of [['Duration', values.duration], ['Release', values.release]] as const) {
    if (!value) continue;
    const re = new RegExp(`(<strong>${label}:</strong>)[^<]*`, 'g');
    out = out.replace(re, (_m, tag: string) => `${tag} ${value.replace(/[<>&]/g, '')}`);
  }
  return out;
}
