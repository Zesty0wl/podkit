/**
 * Minimal RSS reader and comparer for `podkit-import verify`. No dependencies and no Node APIs,
 * so the Worker tests can run it too. It only reads the parts a podcast app keys on.
 */

export interface FeedItemInfo {
  guid: string;
  title: string;
  pubDate: string;
  enclosureUrl: string;
  enclosureLength: string;
  enclosureType: string;
  itunesImage: string;
}

export interface FeedInfo {
  title: string;
  podcastGuid: string;
  itunesImage: string;
  imageUrl: string;
  newFeedUrl: string;
  items: FeedItemInfo[];
}

export interface FeedDiff {
  errors: string[];
  notes: string[];
  compared: number;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, t: string) => t)
    .replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e] ?? m;
    });
}

function tagText(xml: string, tag: string): string {
  const re = new RegExp(`<${tag.replace(':', '\\:')}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag.replace(':', '\\:')}>`);
  const m = re.exec(xml);
  return m ? decodeXml(m[1]).trim() : '';
}

function attrs(tagSource: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tagSource.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = decodeXml(m[2] ?? m[3] ?? '');
  return out;
}

function tagAttr(xml: string, tag: string, attr: string): string {
  const m = new RegExp(`<${tag.replace(':', '\\:')}\\b([^>]*?)/?>`).exec(xml);
  return m ? (attrs(m[1])[attr] ?? '') : '';
}

export function parseFeed(xml: string): FeedInfo {
  const firstItem = xml.search(/<item[\s>]/);
  const channel = firstItem >= 0 ? xml.slice(0, firstItem) : xml;
  const imageBlock = /<image>([\s\S]*?)<\/image>/.exec(channel)?.[1] ?? '';
  const channelNoImage = channel.replace(/<image>[\s\S]*?<\/image>/, '');
  const items: FeedItemInfo[] = [];
  for (const m of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/g)) {
    const it = m[1];
    const enc = /<enclosure\b([^>]*?)\/?>/.exec(it);
    const ea = enc ? attrs(enc[1]) : {};
    items.push({
      guid: tagText(it, 'guid'),
      title: tagText(it, 'title'),
      pubDate: tagText(it, 'pubDate'),
      enclosureUrl: ea.url ?? '',
      enclosureLength: ea.length ?? '',
      enclosureType: ea.type ?? '',
      itunesImage: tagAttr(it, 'itunes:image', 'href'),
    });
  }
  return {
    title: tagText(channelNoImage, 'title'),
    podcastGuid: tagText(channel, 'podcast:guid'),
    itunesImage: tagAttr(channel, 'itunes:image', 'href'),
    imageUrl: tagText(imageBlock, 'url'),
    newFeedUrl: tagText(channel, 'itunes:new-feed-url'),
    items,
  };
}

function sameInstant(a: string, b: string): boolean {
  const x = Date.parse(a);
  const y = Date.parse(b);
  return Number.isFinite(x) && x === y;
}

/** Everything a podcast app keys on must match; anything else is a note. */
export function compareFeeds(oldFeed: FeedInfo, newFeed: FeedInfo): FeedDiff {
  const errors: string[] = [];
  const notes: string[] = [];
  const ch = (label: string, a: string, b: string) => {
    if (a !== b) errors.push(`channel ${label}: old "${a}" / new "${b}"`);
  };
  ch('title', oldFeed.title, newFeed.title);
  ch('podcast:guid', oldFeed.podcastGuid, newFeed.podcastGuid);
  ch('itunes:image', oldFeed.itunesImage, newFeed.itunesImage);
  ch('image url', oldFeed.imageUrl, newFeed.imageUrl);
  ch('itunes:new-feed-url', oldFeed.newFeedUrl, newFeed.newFeedUrl);

  const byGuid = new Map(newFeed.items.map((i) => [i.guid, i]));
  const oldGuids = new Set<string>();
  let compared = 0;
  for (const o of oldFeed.items) {
    oldGuids.add(o.guid);
    const n = byGuid.get(o.guid);
    if (!n) {
      errors.push(`item ${o.guid} ("${o.title}") is missing from the new feed`);
      continue;
    }
    compared++;
    const it = (label: string, a: string, b: string) => {
      if (a !== b) errors.push(`item ${o.guid} ${label}: old "${a}" / new "${b}"`);
    };
    it('title', o.title, n.title);
    it('enclosure url', o.enclosureUrl, n.enclosureUrl);
    it('enclosure length', o.enclosureLength, n.enclosureLength);
    it('itunes:image', o.itunesImage, n.itunesImage);
    if (o.pubDate !== n.pubDate) {
      if (sameInstant(o.pubDate, n.pubDate)) notes.push(`item ${o.guid} pubDate written differently (same time): "${o.pubDate}" / "${n.pubDate}"`);
      else errors.push(`item ${o.guid} pubDate: old "${o.pubDate}" / new "${n.pubDate}"`);
    }
    if (o.enclosureType !== n.enclosureType) notes.push(`item ${o.guid} enclosure type: old "${o.enclosureType}" / new "${n.enclosureType}"`);
  }
  for (const n of newFeed.items) {
    if (!oldGuids.has(n.guid)) errors.push(`item ${n.guid} ("${n.title}") is in the new feed but not the old one`);
  }
  const oldOrder = oldFeed.items.map((i) => i.guid).filter((g) => byGuid.has(g));
  const newOrder = newFeed.items.map((i) => i.guid).filter((g) => oldGuids.has(g));
  if (oldOrder.join('\n') !== newOrder.join('\n')) notes.push('items are in a different order');
  return { errors, notes, compared };
}
