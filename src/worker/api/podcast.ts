/**
 * /api/podcast: show settings, artwork, first-run setup (fresh show or RSS import), distribution
 * links and website settings (theme tokens incl. comments, web analytics).
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../lib/auth';
import { run, type SqlValue } from '../lib/db';
import { logEvent } from '../lib/events';
import { badRequest, conflict, jsonBody } from '../lib/http';
import { getPodcast, publicOrigin, thumbKey, type Podcast } from '../lib/podcast';
import { getSettings, patchSetting, setSetting } from '../lib/settings';
import { nowIso } from '../lib/time';
import { startJob } from '../jobs/queue';
import { normaliseCategories } from '../../shared/podcast-categories';
import { getPreset, sanitizeCustomCss, validateToken } from '../../shared/theme';
import {
  ANALYTICS_KEYS,
  DISTRIBUTION_DIRECTORIES,
  ITUNES_SHOW_ID_KEY,
  analyticsFromSettings,
  distributionFromSettings,
  distributionKeys,
  distributionShowKey,
  distributionUrlKey,
  extractItunesId,
} from '../../shared/website-settings';
import { validatePersons, mediaPath } from './core/episodes';
import { ArtworkError, deleteArtwork, storeArtwork } from './core/images';
import { readUploadedFile } from './core/request';
import { bool, cleanLine, isHttpUrl, isValidTimeZone, normaliseBaseUrl, sanitizeText } from './core/text';
import { mediaSuffix } from '../lib/media-keys';
import { EpisodeInputError } from './core/episodes';

export const EXCLUDED_IPS_KEY = 'excluded_download_ips';

function adminPodcast(p: Podcast, requestUrl: string) {
  const origin = publicOrigin(p, requestUrl);
  return {
    ...p,
    artwork_url: mediaPath(p.artwork_key),
    artwork_thumb_url: p.artwork_key ? mediaPath(thumbKey(p.artwork_key)) : null,
    public_url: origin,
    feed_url: `${origin}/feed.xml`,
  };
}

function parseIps(v: unknown): string[] {
  const raw = Array.isArray(v) ? v.join('\n') : typeof v === 'string' ? v : '';
  const out = raw
    .replace(/,/g, '\n')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const ip of out) {
    if (!/^[0-9a-f:.]+(\/\d{1,3})?$/i.test(ip)) badRequest(`"${ip}" is not an IP address`);
  }
  return [...new Set(out)].slice(0, 500);
}

const fail = (m: string): never => badRequest(m);

/** Validate show fields from a JSON patch into column values. */
function podcastColumns(body: Record<string, unknown>): Record<string, SqlValue> {
  const cols: Record<string, SqlValue> = {};
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  const str = (k: string, max = 500) => {
    if (has(k)) cols[k] = cleanLine(body[k], max);
  };
  const url = (k: string, label: string) => {
    if (!has(k)) return;
    const s = typeof body[k] === 'string' ? (body[k] as string).trim() : '';
    if (s && !isHttpUrl(s)) fail(`${label} must be a full http(s) URL`);
    cols[k] = s;
  };
  const flag = (k: string) => {
    if (has(k)) cols[k] = bool(body[k]) ? 1 : 0;
  };

  if (has('title')) {
    const t = cleanLine(body.title, 300);
    if (!t) fail('The show needs a title');
    cols.title = t;
  }
  if (has('description')) cols.description = sanitizeText(body.description).slice(0, 20_000);
  if (has('description_footer')) cols.description_footer = sanitizeText(body.description_footer).slice(0, 20_000);
  str('author', 300);
  str('copyright', 300);
  if (has('email')) {
    const e = cleanLine(body.email, 254);
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) fail('Owner email is not a valid address');
    cols.email = e;
  }
  url('website_url', 'Website');
  if (has('base_url')) {
    const b = normaliseBaseUrl(body.base_url);
    if (b && !isHttpUrl(b)) fail('Public URL must be a web address such as https://example.com');
    cols.base_url = b ? new URL(b).origin : '';
  }
  if (has('language')) {
    const l = cleanLine(body.language, 20);
    if (l && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(l)) fail('Language must be a code such as en or en-GB');
    cols.language = l || 'en';
  }
  flag('explicit');
  if (has('categories')) cols.categories = JSON.stringify(normaliseCategories(body.categories));
  if (has('guid')) {
    const g = cleanLine(body.guid, 100);
    cols.guid = g || crypto.randomUUID();
  }
  if (has('podcast_type')) {
    if (body.podcast_type !== 'episodic' && body.podcast_type !== 'serial') fail('Show type must be episodic or serial');
    cols.podcast_type = body.podcast_type as string;
  }
  flag('podtrac_enabled');
  url('podtrac_prefix', 'Podtrac prefix');
  flag('op3_enabled');
  url('op3_prefix', 'OP3 prefix');
  flag('feed_redirect_enabled');
  url('feed_redirect_url', 'Feed redirect URL');
  if (has('feed_redirect_type')) {
    const t = Number(body.feed_redirect_type);
    cols.feed_redirect_type = t === 302 ? 302 : 301;
  }
  flag('new_feed_url_enabled');
  url('new_feed_url', 'New feed URL');
  url('funding_url', 'Funding URL');
  str('funding_text', 128);
  str('location_name', 128);
  if (has('location_geo')) {
    const g = cleanLine(body.location_geo, 100);
    if (g && !/^geo:-?\d+(\.\d+)?,-?\d+(\.\d+)?/.test(g)) fail('Location geo must look like geo:51.5072,-0.1276');
    cols.location_geo = g;
  }
  if (has('location_osm')) {
    const o = cleanLine(body.location_osm, 100).toUpperCase();
    if (o && !/^[NWR]\d+(#\d+)?$/.test(o)) fail('OpenStreetMap ID must look like R1234567');
    cols.location_osm = o;
  }
  if (has('persons')) {
    try {
      cols.persons = JSON.stringify(validatePersons(body.persons));
    } catch (e) {
      if (e instanceof EpisodeInputError) fail(e.message);
      throw e;
    }
  }
  if (has('timezone')) {
    const tz = cleanLine(body.timezone, 64);
    if (!isValidTimeZone(tz)) fail('Unknown time zone');
    cols.timezone = tz;
  }
  return cols;
}

async function updatePodcast(db: D1Database, cols: Record<string, SqlValue>): Promise<void> {
  const keys = Object.keys(cols);
  if (!keys.length) return;
  await run(db, `UPDATE podcast SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = 1`, ...keys.map((k) => cols[k]), nowIso());
}

/** Feed cover URLs carry ?v=<artwork_version> (settings `feed`) so apps re-fetch a new cover. */
async function bumpArtworkVersion(db: D1Database): Promise<void> {
  await patchSetting(db, 'feed', { artwork_version: Math.floor(Date.now() / 1000) });
}

function checkRedirects(before: Podcast, cols: Record<string, SqlValue>) {
  const pick = <K extends keyof Podcast>(k: K) => (k in cols ? cols[k] : before[k]);
  if (pick('feed_redirect_enabled') && !pick('feed_redirect_url')) badRequest('Enter the URL to redirect the feed to, or turn the redirect off');
  if (pick('new_feed_url_enabled') && !pick('new_feed_url')) badRequest('Enter the new feed URL, or turn it off');
}

export const podcastApi = new Hono<AppEnv>()
  .get('/', requireRole('report'), async (c) => {
    const p = await getPodcast(c.env.DB);
    const s = await getSettings(c.env.DB, [EXCLUDED_IPS_KEY]);
    return c.json({
      podcast: adminPodcast(p, c.req.url),
      excluded_download_ips: Array.isArray(s[EXCLUDED_IPS_KEY]) ? s[EXCLUDED_IPS_KEY] : [],
    });
  })

  .patch('/', requireRole('admin'), async (c) => {
    const body = await jsonBody<Record<string, unknown>>(c.req);
    const cols = podcastColumns(body);
    const before = await getPodcast(c.env.DB);
    checkRedirects(before, cols);
    await updatePodcast(c.env.DB, cols);
    if (Object.prototype.hasOwnProperty.call(body, 'excluded_download_ips')) {
      await setSetting(c.env.DB, EXCLUDED_IPS_KEY, parseIps(body.excluded_download_ips));
    }
    await logEvent(c.env.DB, 'podcast', `${c.var.user!.username} updated show settings`, {
      userId: c.var.user!.id,
      data: { fields: Object.keys(cols) },
    });
    const p = await getPodcast(c.env.DB);
    const s = await getSettings(c.env.DB, [EXCLUDED_IPS_KEY]);
    return c.json({ podcast: adminPodcast(p, c.req.url), excluded_download_ips: s[EXCLUDED_IPS_KEY] ?? [] });
  })

  .post('/artwork', requireRole('admin'), async (c) => {
    const file = await readUploadedFile(c, 20 * 1024 * 1024);
    const before = await getPodcast(c.env.DB);
    let stored;
    try {
      stored = await storeArtwork(c.env, file.bytes, `artwork/podcast-${mediaSuffix()}`, { strict: true });
    } catch (e) {
      if (e instanceof ArtworkError) badRequest(e.message);
      throw e;
    }
    await updatePodcast(c.env.DB, { artwork_key: stored.key });
    await bumpArtworkVersion(c.env.DB);
    if (before.artwork_key && before.artwork_key !== stored.key) await deleteArtwork(c.env, before.artwork_key);
    await logEvent(c.env.DB, 'podcast', `${c.var.user!.username} replaced the show artwork`, { userId: c.var.user!.id });
    return c.json({ podcast: adminPodcast(await getPodcast(c.env.DB), c.req.url), artwork: stored });
  })

  .delete('/artwork', requireRole('admin'), async (c) => {
    const before = await getPodcast(c.env.DB);
    await updatePodcast(c.env.DB, { artwork_key: null });
    await bumpArtworkVersion(c.env.DB);
    await deleteArtwork(c.env, before.artwork_key);
    return c.json({ podcast: adminPodcast(await getPodcast(c.env.DB), c.req.url) });
  })

  // First-run: start a fresh show with basic details.
  .post('/setup', requireRole('admin'), async (c) => {
    const p = await getPodcast(c.env.DB);
    if (p.setup_completed) conflict('The show is already set up');
    const body = await jsonBody<Record<string, unknown>>(c.req);
    if (!cleanLine(body.title)) badRequest('The show needs a title');
    const cols = podcastColumns(body);
    if (!p.guid && !cols.guid) cols.guid = crypto.randomUUID();
    cols.setup_completed = 1;
    await updatePodcast(c.env.DB, cols);
    await logEvent(c.env.DB, 'podcast', `${c.var.user!.username} set up the show`, { userId: c.var.user!.id });
    return c.json({ podcast: adminPodcast(await getPodcast(c.env.DB), c.req.url) });
  })

  // First-run: import a show from an existing RSS feed (background job).
  .post('/import', requireRole('admin'), async (c) => {
    const p = await getPodcast(c.env.DB);
    const body = await jsonBody<{ feed_url?: string; force?: boolean }>(c.req);
    if (p.setup_completed && !body.force) conflict('The show is already set up');
    const url = typeof body.feed_url === 'string' ? body.feed_url.trim() : '';
    if (!isHttpUrl(url)) badRequest('Enter the full URL of the feed, starting with https://');
    const running = await c.env.DB.prepare(`SELECT id FROM jobs WHERE type = 'import_feed' AND status IN ('queued','running') LIMIT 1`).first<{ id: string }>();
    if (running) return c.json({ job_id: running.id, already_running: true });
    const jobId = await startJob(c.env, 'import_feed', { feed_url: url }, { userId: c.var.user!.id, message: 'Waiting to start' });
    await logEvent(c.env.DB, 'import', `${c.var.user!.username} started importing ${url}`, { userId: c.var.user!.id, data: { jobId } });
    return c.json({ job_id: jobId }, 202);
  })

  // Distribution: directory links (and whether each shows on the website).
  .get('/distribution', requireRole('admin'), async (c) => {
    const p = await getPodcast(c.env.DB);
    const s = await getSettings(c.env.DB, distributionKeys());
    return c.json({
      links: DISTRIBUTION_DIRECTORIES.map((d, i) => ({ ...distributionFromSettings(s)[i], submit_url: d.submitUrl ?? null })),
      itunes_show_id: typeof s[ITUNES_SHOW_ID_KEY] === 'string' ? s[ITUNES_SHOW_ID_KEY] : null,
      feed_url: `${publicOrigin(p, c.req.url)}/feed.xml`,
      podcast_guid: p.guid,
    });
  })

  .put('/distribution', requireRole('admin'), async (c) => {
    const body = await jsonBody<{ links?: { id: string; url?: string; show?: boolean }[] }>(c.req);
    const byId = new Map((body.links ?? []).map((l) => [l.id, l]));
    const db = c.env.DB;
    const stmts: D1PreparedStatement[] = [];
    const put = (key: string, value: unknown) =>
      stmts.push(
        db
          .prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
          .bind(key, JSON.stringify(value), nowIso()),
      );
    const del = (key: string) => stmts.push(db.prepare('DELETE FROM settings WHERE key = ?').bind(key));
    let appleUrl = '';
    for (const d of DISTRIBUTION_DIRECTORIES) {
      const l = byId.get(d.id);
      if (!l) continue;
      const url = (l.url ?? '').trim();
      if (url && !isHttpUrl(url)) badRequest(`${d.name}: enter a full https:// link`);
      if (url) put(distributionUrlKey(d.id), url);
      else del(distributionUrlKey(d.id));
      if (url && l.show) put(distributionShowKey(d.id), true);
      else del(distributionShowKey(d.id));
      if (d.id === 'apple') appleUrl = url;
    }
    if (byId.has('apple')) {
      const id = appleUrl ? extractItunesId(appleUrl) : null;
      if (id) put(ITUNES_SHOW_ID_KEY, id);
      else if (!appleUrl) del(ITUNES_SHOW_ID_KEY);
    }
    if (stmts.length) await db.batch(stmts);
    await logEvent(db, 'podcast', `${c.var.user!.username} updated distribution links`, { userId: c.var.user!.id });
    const s = await getSettings(db, distributionKeys());
    return c.json({
      links: DISTRIBUTION_DIRECTORIES.map((d, i) => ({ ...distributionFromSettings(s)[i], submit_url: d.submitUrl ?? null })),
      itunes_show_id: s[ITUNES_SHOW_ID_KEY] ?? null,
    });
  })

  // Website: theme (podcast.theme; comments are theme tokens) and web analytics.
  .get('/website', requireRole('admin'), async (c) => {
    const p = await getPodcast(c.env.DB);
    const s = await getSettings(c.env.DB, Object.values(ANALYTICS_KEYS));
    return c.json({
      theme: p.theme,
      analytics: analyticsFromSettings(s),
      public_url: publicOrigin(p, c.req.url),
    });
  })

  .put('/website', requireRole('admin'), async (c) => {
    const body = await jsonBody<{ theme?: unknown; analytics?: Record<string, unknown> }>(c.req);
    const db = c.env.DB;
    if (body.theme !== undefined) {
      if (!body.theme || typeof body.theme !== 'object' || Array.isArray(body.theme)) badRequest('Theme must be an object');
      const t = body.theme as Record<string, unknown>;
      const preset = getPreset(typeof t.preset === 'string' ? t.preset : undefined).id;
      const theme: Record<string, unknown> = { preset };
      // Overrides on top of the preset, each checked against the token definitions.
      const tokens: Record<string, string> = {};
      const rejected: string[] = [];
      for (const layer of [t.options, t.tokens]) {
        if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
        for (const [k, v] of Object.entries(layer as Record<string, unknown>)) {
          const ok = validateToken(k, v);
          if (ok === null) {
            if (v !== '' && v !== null && v !== undefined) rejected.push(k);
          } else tokens[k] = ok;
        }
      }
      if (rejected.length) badRequest(`Invalid theme value${rejected.length > 1 ? 's' : ''}: ${rejected.join(', ')}`);
      theme.tokens = tokens;
      const css = sanitizeCustomCss(t.custom_css);
      if (css) theme.custom_css = css;
      const json = JSON.stringify(theme);
      if (json.length > 100_000) badRequest('Theme is too large');
      await run(db, 'UPDATE podcast SET theme = ?, updated_at = ? WHERE id = 1', json, nowIso());
    }
    if (body.analytics) {
      const a = body.analytics;
      const checks: [keyof typeof ANALYTICS_KEYS, 'bool' | 'str' | 'url'][] = [
        ['qwa_enabled', 'bool'],
        ['qwa_site', 'str'],
        ['qwa_script_url', 'url'],
        ['plausible_enabled', 'bool'],
        ['plausible_domain', 'str'],
        ['plausible_script_url', 'url'],
        ['ga_enabled', 'bool'],
        ['ga_measurement_id', 'str'],
      ];
      const updates: Partial<Record<keyof typeof ANALYTICS_KEYS, unknown>> = {};
      for (const [field, kind] of checks) {
        if (!(field in a)) continue;
        let v: unknown;
        if (kind === 'bool') v = bool(a[field]);
        else {
          v = cleanLine(a[field], 500);
          if (kind === 'url' && v && !isHttpUrl(v)) badRequest(`${field.replace(/_/g, ' ')} must be a full https:// URL`);
        }
        if (field === 'ga_measurement_id' && v && !/^G-[A-Z0-9]{4,}$/i.test(v as string)) badRequest('Google Analytics ID must look like G-XXXXXXX');
        updates[field] = v;
      }
      // QWA has no default instance: turning it on needs the tracker URL of the instance you use.
      const current = analyticsFromSettings(await getSettings(db, Object.values(ANALYTICS_KEYS)));
      const qwaOn = 'qwa_enabled' in updates ? !!updates.qwa_enabled : current.qwa_enabled;
      const qwaUrl = 'qwa_script_url' in updates ? (updates.qwa_script_url as string) : current.qwa_script_url;
      if (qwaOn && !qwaUrl) badRequest('Enter the script URL of your Quick Web Analytics instance (https://…/t.js)');
      for (const [field, v] of Object.entries(updates)) await setSetting(db, ANALYTICS_KEYS[field as keyof typeof ANALYTICS_KEYS], v);
    }
    await logEvent(db, 'podcast', `${c.var.user!.username} updated website settings`, { userId: c.var.user!.id });
    const p = await getPodcast(db);
    const s = await getSettings(db, Object.values(ANALYTICS_KEYS));
    return c.json({ theme: p.theme, analytics: analyticsFromSettings(s) });
  });
