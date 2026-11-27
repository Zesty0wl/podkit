/**
 * import_feed job: the setup wizard's "move an existing show here" (port of rss_importer.py).
 * Reads the RSS feed, fills in the show, creates every episode with its original GUID and publish
 * date, then downloads each episode's audio, artwork and transcript into R2 (one durable step per
 * episode, so a long import survives restarts). Episodes whose audio cannot be downloaded stay as
 * drafts with the remote URL noted, so they can be retried from the editor.
 *
 * params: { feed_url: string }
 */
import type { JobHandler } from '../jobs/types';
import { first, run, type SqlValue } from '../lib/db';
import { logEvent } from '../lib/events';
import { getEpisode, getPodcast, type Person } from '../lib/podcast';
import { patchSetting } from '../lib/settings';
import { nowIso, parseUtc, toIso } from '../lib/time';
import { normaliseCategories, type ShowCategory } from '../../shared/podcast-categories';
import { correctDescriptionMeta, insertEpisode, writeEpisode } from './core/episodes';
import { storeArtwork } from './core/images';
import { fetchRemote, readCapped } from './core/r2-stream';
import { downloadAudio } from './core/remote-audio';
import { cleanLine, intOrNull, isHttpUrl, sanitizeText } from './core/text';
import { mediaSuffix } from '../lib/media-keys';
import { storeTranscript, toVtt } from './core/transcripts';
import { child, childText, children, parseXml, type XmlNode } from './core/xml-parse';

const MAX_FEED_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 20 * 1024 * 1024;

const NS: Record<string, string> = {
  'http://www.itunes.com/dtds/podcast-1.0.dtd': 'itunes',
  'https://podcastindex.org/namespace/1.0': 'podcast',
  'http://podcastindex.org/namespace/1.0': 'podcast',
  'https://github.com/Podcastindex-org/podcast-namespace/blob/main/docs/1.0.md': 'podcast',
  'http://purl.org/rss/1.0/modules/content/': 'content',
  'http://www.w3.org/2005/Atom': 'atom',
  'http://search.yahoo.com/mrss/': 'media',
};

/** Rename prefixed elements to canonical prefixes (itunes:, podcast:, content:) whatever the feed used. */
function canonicalise(node: XmlNode, map: Record<string, string>): void {
  const idx = node.name.indexOf(':');
  if (idx > 0) {
    const p = node.name.slice(0, idx);
    if (map[p]) node.name = `${map[p]}:${node.name.slice(idx + 1)}`;
  }
  node.children.forEach((c) => canonicalise(c, map));
}

export interface ParsedEpisode {
  title: string;
  description: string;
  guid: string;
  audio_url: string;
  audio_size: number;
  audio_type: string;
  duration: number;
  published_at: string | null;
  artwork_url: string | null;
  transcript_url: string | null;
  explicit: boolean;
  episode_number: number | null;
  season_number: number | null;
  episode_type: 'full' | 'trailer' | 'bonus';
  persons: Person[];
  location_name: string;
}

export interface ParsedFeed {
  podcast: {
    title: string;
    description: string;
    author: string;
    email: string;
    website_url: string;
    language: string;
    copyright: string;
    explicit: boolean;
    guid: string | null;
    categories: ShowCategory[];
    podcast_type: 'episodic' | 'serial';
    artwork_url: string | null;
    persons: Person[];
    funding_url: string;
    funding_text: string;
    location_name: string;
  };
  episodes: ParsedEpisode[];
}

const yes = (v: string) => ['yes', 'true', 'explicit'].includes(v.trim().toLowerCase());

function parseDuration(v: string): number {
  const t = v.trim();
  if (!t) return 0;
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t));
  const parts = t.split(':').map(Number);
  if (parts.some((p) => !Number.isFinite(p))) return 0;
  return Math.round(parts.reduce((acc, p) => acc * 60 + p, 0));
}

function persons(node: XmlNode | undefined): Person[] {
  return children(node, 'podcast:person')
    .map((p) => {
      const person: Person = { name: cleanLine(p.text, 200) };
      if (p.attrs.role) person.role = p.attrs.role.toLowerCase();
      if (p.attrs.group) person.group = p.attrs.group.toLowerCase();
      if (isHttpUrl(p.attrs.href)) person.url = p.attrs.href;
      if (isHttpUrl(p.attrs.img)) person.img = p.attrs.img;
      return person;
    })
    .filter((p) => p.name);
}

function imageOf(node: XmlNode | undefined): string | null {
  const it = child(node, 'itunes:image')?.attrs.href;
  if (isHttpUrl(it)) return it;
  const rss = childText(child(node, 'image'), 'url');
  if (isHttpUrl(rss)) return rss;
  const media = child(node, 'media:thumbnail')?.attrs.url;
  return isHttpUrl(media) ? media : null;
}

export function parseFeed(xml: string): ParsedFeed {
  const doc = parseXml(xml);
  const rss = doc.children.find((c) => c.name === 'rss');
  if (!rss) throw new Error('That URL is not an RSS feed');
  const map: Record<string, string> = {};
  for (const [k, v] of Object.entries(rss.attrs)) if (k.startsWith('xmlns:') && NS[v]) map[k.slice(6)] = NS[v];
  canonicalise(rss, map);
  const ch = child(rss, 'channel');
  if (!ch) throw new Error('The feed has no <channel>');

  const cats: ShowCategory[] = [];
  for (const c of children(ch, 'itunes:category')) {
    const sub = child(c, 'itunes:category');
    cats.push(sub ? { category: c.attrs.text ?? '', subcategory: sub.attrs.text } : { category: c.attrs.text ?? '' });
  }
  const owner = child(ch, 'itunes:owner');
  const funding = child(ch, 'podcast:funding');
  const podcast: ParsedFeed['podcast'] = {
    title: cleanLine(childText(ch, 'title'), 300) || 'Imported podcast',
    description: sanitizeText(childText(ch, 'description') || childText(ch, 'itunes:summary') || childText(ch, 'itunes:subtitle')),
    author: cleanLine(childText(ch, 'itunes:author') || childText(owner, 'itunes:name'), 300),
    email: cleanLine(childText(owner, 'itunes:email'), 254),
    website_url: isHttpUrl(childText(ch, 'link')) ? childText(ch, 'link') : '',
    language: cleanLine(childText(ch, 'language'), 20) || 'en',
    copyright: cleanLine(childText(ch, 'copyright'), 300),
    explicit: yes(childText(ch, 'itunes:explicit')),
    guid: cleanLine(childText(ch, 'podcast:guid'), 100) || null,
    categories: normaliseCategories(cats),
    podcast_type: childText(ch, 'itunes:type').toLowerCase() === 'serial' ? 'serial' : 'episodic',
    artwork_url: imageOf(ch),
    persons: persons(ch),
    funding_url: isHttpUrl(funding?.attrs.url) ? funding!.attrs.url : '',
    funding_text: cleanLine(funding?.text ?? '', 128),
    location_name: cleanLine(childText(ch, 'podcast:location'), 128),
  };

  const episodes: ParsedEpisode[] = [];
  for (const item of children(ch, 'item')) {
    const enc = children(item, 'enclosure').find((e) => (e.attrs.type ?? '').startsWith('audio/') || /\.(mp3|m4a)(\?|$)/i.test(e.attrs.url ?? ''));
    if (!enc || !isHttpUrl(enc.attrs.url)) continue; // like the old importer: skip entries without audio
    const transcripts = children(item, 'podcast:transcript');
    const vtt = transcripts.find((t) => /vtt/i.test(t.attrs.type ?? '')) ?? transcripts.find((t) => /srt|subrip/i.test(t.attrs.type ?? ''));
    const pub = parseUtc(childText(item, 'pubDate')) ?? (childText(item, 'pubDate') ? new Date(childText(item, 'pubDate')) : null);
    const type = childText(item, 'itunes:episodeType').toLowerCase();
    const title = cleanLine(childText(item, 'title') || childText(item, 'itunes:title'), 500) || 'Untitled episode';
    episodes.push({
      title,
      description: sanitizeText(childText(item, 'content:encoded') || childText(item, 'description') || childText(item, 'itunes:summary')),
      guid: cleanLine(childText(item, 'guid'), 500) || enc.attrs.url,
      audio_url: enc.attrs.url,
      audio_size: Number(enc.attrs.length) || 0,
      audio_type: enc.attrs.type || 'audio/mpeg',
      duration: parseDuration(childText(item, 'itunes:duration')),
      published_at: pub && !Number.isNaN(pub.getTime()) ? toIso(pub) : null,
      artwork_url: imageOf(item),
      transcript_url: vtt && isHttpUrl(vtt.attrs.url) ? vtt.attrs.url : null,
      explicit: yes(childText(item, 'itunes:explicit')),
      episode_number: intOrNull(childText(item, 'itunes:episode')),
      season_number: intOrNull(childText(item, 'itunes:season')),
      episode_type: type === 'trailer' || type === 'bonus' ? type : 'full',
      persons: persons(item),
      location_name: cleanLine(childText(item, 'podcast:location'), 128),
    });
  }
  if (!episodes.length) throw new Error('No episodes with audio were found in the feed');
  return { podcast, episodes };
}

/** podcast:guid as the Podcast Index spec defines it: UUIDv5 of the feed URL without scheme. */
export async function podcastGuidFor(feedUrl: string): Promise<string> {
  const ns = 'ead4c236-bf58-58c6-a2c6-a6b28d128cb6'.replace(/-/g, '');
  const nsBytes = new Uint8Array(ns.match(/../g)!.map((h) => parseInt(h, 16)));
  const name = new TextEncoder().encode(feedUrl.replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, ''));
  const buf = new Uint8Array(nsBytes.length + name.length);
  buf.set(nsBytes);
  buf.set(name, nsBytes.length);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-1', buf)).slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function readFeed(url: string): Promise<string> {
  const res = await fetchRemote(url, 'application/rss+xml, application/xml;q=0.9, */*;q=0.5');
  return new TextDecoder().decode(await readCapped(res, MAX_FEED_BYTES, 'feed'));
}

interface ImportMeta {
  audio_url: string;
  artwork_url: string | null;
  transcript_url: string | null;
  feed_url: string;
  error?: string;
}

export const importFeedJob: JobHandler = async (ctx) => {
  const feedUrl = String(ctx.params.feed_url ?? '');
  const env = ctx.env;

  // 1. Read the feed, fill in the show and create the episodes (media still remote).
  const plan = await ctx.step.do('read feed', { retries: { limit: 2, delay: '10 seconds' } }, async () => {
    await ctx.progress(0.01, 'Reading the feed');
    const feed = parseFeed(await readFeed(feedUrl));
    const before = await getPodcast(env.DB);
    if (!before.setup_completed) {
      const p = feed.podcast;
      const cols: Record<string, SqlValue> = {
        title: p.title,
        description: p.description,
        author: p.author,
        email: p.email,
        website_url: p.website_url,
        language: p.language,
        copyright: p.copyright,
        explicit: p.explicit ? 1 : 0,
        guid: p.guid || (await podcastGuidFor(feedUrl)),
        categories: JSON.stringify(p.categories),
        podcast_type: p.podcast_type,
        persons: JSON.stringify(p.persons),
        funding_url: p.funding_url,
        funding_text: p.funding_text,
        location_name: p.location_name,
      };
      const keys = Object.keys(cols);
      await run(env.DB, `UPDATE podcast SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = 1`, ...keys.map((k) => cols[k]), nowIso());
    }
    const ids: number[] = [];
    let skipped = 0;
    // Oldest first so ids follow publication order.
    const ordered = [...feed.episodes].sort((a, b) => (a.published_at ?? '').localeCompare(b.published_at ?? ''));
    for (const e of ordered) {
      const existing = await first<{ id: number; audio_key: string | null }>(env.DB, 'SELECT id, audio_key FROM episodes WHERE guid = ?', e.guid);
      if (existing) {
        if (!existing.audio_key) ids.push(existing.id); // a previous attempt didn't finish this one
        else skipped++;
        continue;
      }
      const meta: { import: ImportMeta } = {
        import: { audio_url: e.audio_url, artwork_url: e.artwork_url, transcript_url: e.transcript_url, feed_url: feedUrl },
      };
      const id = await insertEpisode(env.DB, {
        title: e.title,
        guid: e.guid,
        description: e.description,
        audio_mime_type: e.audio_type.includes('mp4') || e.audio_type.includes('m4a') ? 'audio/x-m4a' : 'audio/mpeg',
        audio_size: e.audio_size,
        duration_seconds: e.duration,
        explicit: e.explicit,
        episode_number: e.episode_number,
        season_number: e.season_number,
        episode_type: e.episode_type,
        status: 'draft',
        published_at: e.published_at ?? nowIso(),
        persons: e.persons,
        location_name: e.location_name,
        meta,
      });
      ids.push(id);
    }
    await ctx.progress(0.05, `Found ${feed.episodes.length} episodes`);
    return { ids, skipped, total: feed.episodes.length, artwork_url: before.setup_completed ? null : feed.podcast.artwork_url };
  });

  // 2. Show artwork.
  if (plan.artwork_url) {
    await ctx.step.do('show artwork', { retries: { limit: 2, delay: '10 seconds' } }, async () => {
      await ctx.progress(0.06, 'Copying the show artwork');
      try {
        const res = await fetchRemote(plan.artwork_url!, 'image/*');
        const bytes = await readCapped(res, MAX_IMAGE_BYTES, 'show artwork');
        const art = await storeArtwork(env, bytes, `artwork/podcast-${mediaSuffix()}`, { strict: false });
        await run(env.DB, 'UPDATE podcast SET artwork_key = ?, updated_at = ? WHERE id = 1', art.key, nowIso());
        await patchSetting(env.DB, 'feed', { artwork_version: Math.floor(Date.now() / 1000) });
      } catch (err) {
        await logEvent(env.DB, 'import', `Could not copy the show artwork: ${String(err)}`, { level: 'warn' });
      }
      return null;
    });
  }

  // 3. Each episode's media.
  let done = 0;
  let failed = 0;
  for (const id of plan.ids) {
    const r = await ctx.step.do(`episode ${id}`, { retries: { limit: 1, delay: '30 seconds' }, timeout: '30 minutes' }, async () => {
      const ep = await getEpisode(env.DB, id);
      if (!ep) return { ok: false };
      const imp = ep.meta.import as ImportMeta | undefined;
      if (!imp) return { ok: !!ep.audio_key };
      const base = 0.08 + (0.9 * (done + failed)) / Math.max(1, plan.ids.length);
      await ctx.progress(base, `Copying episode ${done + failed + 1} of ${plan.ids.length}: ${ep.title.slice(0, 60)}`);
      const cols: Record<string, unknown> = {};
      const meta: Record<string, unknown> = { ...ep.meta };
      try {
        // The job id's random prefix keeps retries on one key and the URL unguessable until publication.
        const audio = await downloadAudio(env, imp.audio_url, ep.slug, ctx.jobId.slice(0, 8));
        cols.audio_key = audio.key;
        cols.audio_size = audio.size;
        cols.audio_mime_type = audio.mime;
        if (audio.duration) cols.duration_seconds = audio.duration;
        cols.status = 'published';
      } catch (err) {
        meta.import = { ...imp, error: String(err instanceof Error ? err.message : err) };
        await writeEpisode(env.DB, id, { meta });
        await logEvent(env.DB, 'import', `Audio download failed for “${ep.title}”: ${String(err)}`, { level: 'warn', data: { episodeId: id } });
        return { ok: false };
      }
      if (imp.artwork_url) {
        try {
          const res = await fetchRemote(imp.artwork_url, 'image/*');
          const art = await storeArtwork(env, await readCapped(res, MAX_IMAGE_BYTES, 'artwork'), `artwork/${ep.slug}-${mediaSuffix()}`, { strict: false });
          cols.artwork_key = art.key;
          meta.artwork_version = Math.floor(Date.now() / 1000);
        } catch (err) {
          await logEvent(env.DB, 'import', `Artwork copy failed for “${ep.title}”: ${String(err)}`, { level: 'warn', data: { episodeId: id } });
        }
      }
      if (imp.transcript_url) {
        try {
          const res = await fetchRemote(imp.transcript_url, 'text/vtt, application/x-subrip, */*');
          const vtt = toVtt(new TextDecoder().decode(await readCapped(res, MAX_TRANSCRIPT_BYTES, 'transcript')), new URL(imp.transcript_url).pathname);
          const key = `transcripts/${ep.slug}-${mediaSuffix()}.vtt`;
          await storeTranscript(env.MEDIA, key, vtt);
          cols.transcript_key = key;
        } catch (err) {
          await logEvent(env.DB, 'import', `Transcript copy failed for “${ep.title}”: ${String(err)}`, { level: 'warn', data: { episodeId: id } });
        }
      }
      delete meta.import;
      meta.imported_from = imp.feed_url;
      cols.meta = meta;
      const p = await getPodcast(env.DB);
      cols.description = correctDescriptionMeta(ep.description, { ...ep, ...(cols as Partial<typeof ep>) }, p.timezone);
      await writeEpisode(env.DB, id, cols);
      return { ok: true };
    });
    if (r.ok) done++;
    else failed++;
  }

  // 4. Finish.
  return ctx.step.do('finish', async () => {
    await run(env.DB, 'UPDATE podcast SET setup_completed = 1, updated_at = ? WHERE id = 1', nowIso());
    const msg = `Imported ${done} episode${done === 1 ? '' : 's'}${failed ? `; ${failed} could not be downloaded and were left as drafts` : ''}${plan.skipped ? ` (${plan.skipped} already here)` : ''}.`;
    await ctx.progress(1, msg);
    await logEvent(env.DB, 'import', msg, { level: failed ? 'warn' : 'info', data: { feedUrl } });
    return { imported: done, failed, skipped: plan.skipped, total: plan.total, message: msg };
  });
};
