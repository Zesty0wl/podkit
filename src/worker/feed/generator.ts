/**
 * RSS 2.0 + iTunes + Podcasting 2.0 feed writer: a line-by-line port of Docker PodKit's
 * `podcast_feed` package (feed.py, episode.py, utils.py). Element order, escaping, empty-element
 * form, namespace declarations and CDATA handling all match the Python output exactly, because a
 * changed GUID, enclosure URL or structure can make podcast apps duplicate or re-download episodes.
 */
import { rfc2822 } from '../lib/time';
import { CDATA_END, CDATA_START, injectCdata, pyStr, pyTruthy, stripHtml, XmlWriter, type Attrs } from './xml';

const NAMESPACES: Record<string, string> = {
  atom: 'http://www.w3.org/2005/Atom',
  content: 'http://purl.org/rss/1.0/modules/content/',
  itunes: 'http://www.itunes.com/dtds/podcast-1.0.dtd',
  podcast: 'https://podcastindex.org/namespace/1.0',
};

export interface FeedPerson {
  name?: unknown;
  role?: unknown;
  url?: unknown;
  img?: unknown;
}

export interface FeedSoundbite {
  startTime?: unknown;
  duration?: unknown;
  title?: unknown;
}

export interface PlatformId {
  platform: string;
  url?: string;
  id?: string;
}

export interface FeedChannel {
  title: string;
  description: string;
  websiteUrl: string;
  feedUrl: string;
  language: string;
  author: string;
  email: string;
  artworkUrl: string;
  categories: [string, string | null][];
  explicit: boolean;
  podcastType: string;
  copyright: string;
  lastBuildDate: Date;
  podcastGuid?: string | null;
  podcastLocked?: boolean;
  newFeedUrl?: string | null;
  op3Enabled: boolean;
  op3Prefix: string;
  podtracEnabled: boolean;
  podtracPrefix: string;
  platformIds: PlatformId[];
  fundingUrl?: string | null;
  fundingText?: string | null;
  persons: FeedPerson[];
  locationName?: string | null;
  locationGeo?: string | null;
  locationOsm?: string | null;
}

export interface FeedItem {
  title: string;
  audioUrl: string;
  audioSize: number;
  audioType: string;
  publishedDate: Date;
  guid: string;
  description: string;
  websiteUrl?: string | null;
  duration?: number | null;
  episodeNumber?: number | null;
  seasonNumber?: number | null;
  episodeType: string;
  explicit: boolean;
  author?: string | null;
  artworkUrl?: string | null;
  transcriptUrl?: string | null;
  transcriptType?: string;
  contentEncoded?: string | null;
  soundbites: FeedSoundbite[];
  persons: FeedPerson[];
  locationName?: string | null;
  locationGeo?: string | null;
  locationOsm?: string | null;
}

/** Episode.validate(): reasons an item would have made Docker PodKit refuse to build the feed. */
export function validateItem(item: FeedItem): string[] {
  const errors: string[] = [];
  if (!item.title) errors.push('Episode title is required');
  if (!item.audioUrl) errors.push('Audio URL is required');
  if (!item.guid) errors.push('GUID is required');
  if (!(item.audioSize > 0)) errors.push('Audio size must be positive');
  if (!['full', 'trailer', 'bonus'].includes(item.episodeType)) errors.push("Episode type must be 'full', 'trailer', or 'bonus'");
  return errors;
}

/** utils.build_analytics_url: OP3 wraps Podtrac wraps the real URL. */
export function buildAnalyticsUrl(
  baseUrl: string,
  op3Enabled: boolean,
  op3Prefix: string,
  podtracEnabled: boolean,
  podtracPrefix: string,
): string {
  let url = stripScheme(baseUrl);
  if (podtracEnabled) {
    const prefix = stripScheme(podtracPrefix.replace(/\/+$/, ''));
    url = `${prefix}/${url}`;
  }
  if (op3Enabled) {
    let prefix = op3Prefix.replace(/\/+$/, '');
    if (!prefix.startsWith('http')) prefix = 'https://' + prefix;
    url = `${prefix}/${url}`;
  } else {
    url = 'https://' + url;
  }
  return url;
}

function stripScheme(u: string): string {
  if (u.startsWith('https://')) return u.slice(8);
  if (u.startsWith('http://')) return u.slice(7);
  return u;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : pyStr(v);
}

function personAttrs(p: FeedPerson): Attrs {
  const a: Attrs = [];
  if (pyTruthy(p.role)) a.push(['role', str(p.role)]);
  if (pyTruthy(p.url)) a.push(['href', str(p.url)]);
  if (pyTruthy(p.img)) a.push(['img', str(p.img)]);
  return a;
}

function writePersons(w: XmlWriter, persons: FeedPerson[]) {
  for (const p of persons) {
    if (!p || typeof p !== 'object' || !pyTruthy(p.name)) continue;
    w.leaf('podcast:person', str(p.name), personAttrs(p));
  }
}

function writeLocation(w: XmlWriter, name?: string | null, geo?: string | null, osm?: string | null) {
  if (!name) return;
  const a: Attrs = [];
  if (geo) a.push(['geo', `geo:${geo}`]);
  if (osm) a.push(['osm', osm]);
  w.leaf('podcast:location', name, a);
}

function writeItem(w: XmlWriter, ch: FeedChannel, ep: FeedItem) {
  const website = ep.websiteUrl || ep.guid;
  const content = ep.contentEncoded || ep.description;
  w.open('item');
  w.leaf('title', ep.title);
  w.leaf('link', website);
  w.leaf('guid', ep.guid, [['isPermaLink', 'false']]);
  w.leaf('pubDate', rfc2822(ep.publishedDate));
  w.leaf('description', ep.description ? stripHtml(ep.description) : '');
  if (content) w.leaf('content:encoded', `${CDATA_START}${content}${CDATA_END}`);
  w.leaf('enclosure', null, [
    ['url', buildAnalyticsUrl(ep.audioUrl, ch.op3Enabled, ch.op3Prefix, ch.podtracEnabled, ch.podtracPrefix)],
    ['length', String(ep.audioSize)],
    ['type', ep.audioType],
  ]);
  w.leaf('itunes:author', ep.author || ch.author);
  w.leaf('itunes:explicit', ep.explicit ? 'true' : 'false');
  w.leaf('itunes:episodeType', ep.episodeType);
  if (ep.duration) w.leaf('itunes:duration', String(ep.duration));
  if (ep.episodeNumber) w.leaf('itunes:episode', String(ep.episodeNumber));
  if (ep.seasonNumber) w.leaf('itunes:season', String(ep.seasonNumber));
  if (ep.artworkUrl) w.leaf('itunes:image', null, [['href', ep.artworkUrl]]);
  if (ep.transcriptUrl) {
    w.leaf('podcast:transcript', null, [
      ['url', ep.transcriptUrl],
      ['type', ep.transcriptType ?? 'text/vtt'],
    ]);
  }
  for (const sb of ep.soundbites) {
    if (!sb || typeof sb !== 'object') continue;
    const start = sb.startTime;
    if (start !== undefined && start !== null && pyTruthy(sb.duration)) {
      w.leaf('podcast:soundbite', pyTruthy(sb.title) ? str(sb.title) : null, [
        ['startTime', str(start)],
        ['duration', str(sb.duration)],
      ]);
    }
  }
  writePersons(w, ep.persons);
  writeLocation(w, ep.locationName, ep.locationGeo, ep.locationOsm);
  w.close('item');
}

/** PodcastFeed.to_xml(). */
export function writeFeed(ch: FeedChannel, items: FeedItem[]): string {
  const w = new XmlWriter();
  w.open('channel');
  w.leaf('title', ch.title);
  w.leaf('link', ch.websiteUrl);
  w.leaf('description', ch.description);
  w.leaf('language', ch.language);
  w.leaf('copyright', ch.copyright);
  w.leaf('lastBuildDate', rfc2822(ch.lastBuildDate));
  w.leaf('generator', 'PodKit Podcast Feed Generator');
  w.leaf('atom:link', null, [
    ['href', ch.feedUrl],
    ['rel', 'self'],
    ['type', 'application/rss+xml'],
  ]);
  w.open('image');
  w.leaf('url', ch.artworkUrl);
  w.leaf('title', ch.title);
  w.leaf('link', ch.websiteUrl);
  w.close('image');

  w.leaf('itunes:author', ch.author);
  w.leaf('itunes:explicit', ch.explicit ? 'true' : 'false');
  w.leaf('itunes:summary', stripHtml(ch.description));
  w.leaf('itunes:type', ch.podcastType);
  w.leaf('itunes:image', null, [['href', ch.artworkUrl]]);
  w.open('itunes:owner');
  w.leaf('itunes:name', ch.author);
  w.leaf('itunes:email', ch.email);
  w.close('itunes:owner');

  for (const [category, sub] of ch.categories) {
    if (sub) {
      w.open('itunes:category', [['text', category]]);
      w.leaf('itunes:category', null, [['text', sub]]);
      w.close('itunes:category');
    } else {
      w.leaf('itunes:category', null, [['text', category]]);
    }
  }

  if (ch.newFeedUrl) w.leaf('itunes:new-feed-url', ch.newFeedUrl);
  if (ch.podcastGuid) w.leaf('podcast:guid', ch.podcastGuid);
  if (ch.podcastLocked) w.leaf('podcast:locked', 'yes');
  for (const p of ch.platformIds) {
    if (!p.platform) continue;
    const a: Attrs = [['platform', p.platform]];
    if (p.url) a.push(['url', p.url]);
    if (p.id) a.push(['id', p.id]);
    w.leaf('podcast:id', null, a);
  }
  if (ch.fundingUrl) w.leaf('podcast:funding', ch.fundingText || 'Support the show', [['url', ch.fundingUrl]]);
  writePersons(w, ch.persons);
  writeLocation(w, ch.locationName, ch.locationGeo, ch.locationOsm);

  for (const item of items) writeItem(w, ch, item);
  w.close('channel');

  // ElementTree declares only the namespaces in use, sorted by prefix, before other attributes.
  const xmlns = [...w.prefixes]
    .filter((p) => NAMESPACES[p])
    .sort()
    .map((p) => ` xmlns:${p}="${NAMESPACES[p]}"`)
    .join('');
  const body = `<rss${xmlns} version="2.0">${w.toString()}</rss>`;
  return `<?xml version='1.0' encoding='utf-8'?>\n` + injectCdata(body);
}
