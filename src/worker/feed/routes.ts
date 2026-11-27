/**
 * GET/HEAD /feed.xml: the public podcast feed (Docker PodKit's `rss_feed` route).
 *
 * - Honours the show's feed redirect (301/302) before anything else, as Docker PodKit did.
 * - Strong ETag (hash of the XML) and Last-Modified (newest change to the show, its settings or
 *   its episodes, including scheduled episodes going live); conditional requests get a 304.
 * - Cache-Control is 5 minutes. Docker PodKit sent an hour, but it also purged Cloudflare's cache
 *   on every edit; nothing purges here, so a short lifetime keeps new episodes visible quickly
 *   while revalidation keeps repeat fetches cheap.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { feedRedirect, finishFeed, loadFeedData } from './index';

export const feedRoutes = new Hono<AppEnv>();

export const FEED_CACHE_CONTROL = 'public, max-age=300';

/** RFC 9110 If-None-Match (weak comparison). */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const opaque = etag.replace(/^W\//, '');
  return header.split(',').some((t) => t.trim().replace(/^W\//, '') === opaque);
}

/** RFC 9110 If-Modified-Since (only consulted when there is no If-None-Match). */
export function notModifiedSince(header: string | undefined, lastModified: Date): boolean {
  if (!header) return false;
  const since = Date.parse(header);
  return Number.isFinite(since) && lastModified.getTime() <= since;
}

feedRoutes.get('/feed.xml', async (c) => {
  const now = new Date();
  const data = await loadFeedData(c.env.DB, now);

  const redirect = feedRedirect(data.podcast);
  if (redirect) return c.redirect(redirect.url, redirect.status);

  const feed = await finishFeed(data, { origin: new URL(c.req.url).origin, now });
  const headers = new Headers({
    'Content-Type': 'application/xml; charset=utf-8',
    ETag: feed.etag,
    'Last-Modified': feed.lastModified.toUTCString(),
    'Cache-Control': FEED_CACHE_CONTROL,
  });

  const inm = c.req.header('If-None-Match');
  const fresh = inm !== undefined ? etagMatches(inm, feed.etag) : notModifiedSince(c.req.header('If-Modified-Since'), feed.lastModified);
  if (fresh) {
    headers.delete('Content-Type');
    return new Response(null, { status: 304, headers });
  }
  headers.set('Content-Length', String(feed.body.byteLength));
  return new Response(feed.body, { status: 200, headers });
});
