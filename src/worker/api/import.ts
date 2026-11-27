/**
 * /api/import: receives a Docker PodKit export bundle from `npm run podkit-import` (tools/migrate).
 *
 * Admin API tokens only (cookie sessions are refused so a browser can never be tricked into it),
 * and switched off for good once `finish` is called with lock=true (settings.import_locked).
 * Every write is an idempotent upsert, so the importer can be re-run or resumed at any point.
 *
 *   GET  /status                 preflight: target empty or same show? schema? limits, watermark
 *   POST /begin                  { manifest, force? } checks the bundle against this deployment
 *   POST /records/:kind          podcast | settings | users | api_tokens | episodes | zen_prompts |
 *                                zen_responses | social_posts | youtube_videos | downloads
 *   POST /downloads/youtube-reset { from: 'YYYY-MM-DD' | null } before re-sending YouTube rows
 *   /media/*                     list, single PUT and multipart uploads into R2 (see import/media.ts)
 *   POST /invites                one-time password links (7 days) for imported users
 *   POST /finish                 { lock? } derived data, report; lock = cut-over done
 */
import { Hono, type MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from '../types';
import { requireRole } from '../lib/auth';
import { all, first, run } from '../lib/db';
import { randomToken, sha256Hex } from '../lib/crypto';
import { badRequest, conflict, forbidden, jsonBody } from '../lib/http';
import { logEvent } from '../lib/events';
import { getSetting, setSetting } from '../lib/settings';
import { nowIso, toIso } from '../lib/time';
import {
  counts,
  downloadsWatermark,
  importApiTokens,
  importDownloads,
  importEpisodes,
  importPodcast,
  importSettings,
  importSocialPosts,
  importUsers,
  importYoutubeVideos,
  importZenPrompts,
  importZenResponses,
  resetYoutube,
  type ImportResult,
} from './import/records';
import { getImportState, isLocked, patchImportState, LOCK_KEY } from './import/state';
import { getPath, setPath } from './import/settings-map';
import { importMediaApi, MAX_PART_BYTES, PART_SIZE } from './import/media';

export const FORMAT_VERSIONS = [1];
export const MAX_JSON_BYTES = 4 * 1024 * 1024;
export const MAX_ROWS = 2500;
const INVITE_DAYS = 7;

const REQUIRED_TABLES = [
  'users', 'user_tokens', 'api_tokens', 'podcast', 'settings', 'episodes', 'downloads', 'events', 'zen_responses',
  'zen_prompts', 'social_posts', 'youtube_videos',
];

/** Token-authenticated admins only; nothing but /status once the import has been locked. */
const guard: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.var.authMethod !== 'token') forbidden('The import API only accepts an admin API token (Authorization: Bearer pk_…)');
  const path = new URL(c.req.url).pathname;
  if (!(c.req.method === 'GET' && path.endsWith('/status')) && (await isLocked(c.env.DB))) {
    throw new HTTPException(410, { message: 'Import is locked: this show has already been migrated' });
  }
  const len = Number(c.req.header('Content-Length') ?? 0);
  if (!path.includes('/media/') && len > MAX_JSON_BYTES) {
    throw new HTTPException(413, { message: `Request too large (max ${MAX_JSON_BYTES} bytes)` });
  }
  return next();
};

async function schemaCheck(db: D1Database) {
  const rows = await all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table'");
  const have = new Set(rows.map((r) => r.name));
  const missing = REQUIRED_TABLES.filter((t) => !have.has(t));
  return { ok: missing.length === 0, missing };
}

type Manifest = {
  format?: string;
  format_version?: number;
  kind?: 'full' | 'delta';
  created_at?: string;
  since?: string | null;
  source?: { app_version?: string; schema_version?: number; timezone?: string };
  show?: { title?: string; base_url?: string; guid?: string | null };
};

function sameShow(
  target: { guid: string | null; base_url: string; title: string },
  show: NonNullable<Manifest['show']>,
  previous: { guid?: string | null; base_url?: string } | undefined,
): boolean {
  if (show.guid && target.guid) return show.guid === target.guid;
  const base = (show.base_url ?? '').replace(/\/+$/, '');
  if (previous?.base_url) return previous.base_url === base && (previous.guid ?? null) === (show.guid ?? null);
  return !!base && target.base_url.replace(/\/+$/, '') === base && target.title === show.title;
}

function rowsOf(body: unknown): Record<string, unknown>[] {
  const rows = (body as { rows?: unknown })?.rows;
  if (!Array.isArray(rows)) badRequest('Expected { rows: [...] }');
  if (rows.length > MAX_ROWS) badRequest(`At most ${MAX_ROWS} rows per request`);
  return rows.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && !Array.isArray(r));
}

export const importApi = new Hono<AppEnv>()
  .use('*', requireRole('admin'), guard)

  .get('/status', async (c) => {
    const db = c.env.DB;
    const [schema, p, state, n, locked, watermark] = await Promise.all([
      schemaCheck(db),
      first<{ title: string; guid: string | null; base_url: string; setup_completed: number; timezone: string }>(
        db, 'SELECT title, guid, base_url, setup_completed, timezone FROM podcast WHERE id = 1'),
      getImportState(db),
      counts(db),
      isLocked(db),
      downloadsWatermark(db),
    ]);
    return c.json({
      format_versions: FORMAT_VERSIONS,
      schema,
      locked,
      empty: n.episodes === 0 && n.downloads_media === 0 && !state.source,
      podcast: p,
      counts: n,
      import_state: {
        source: state.source ?? null,
        runs: state.runs ?? 0,
        last_bundle: state.last_bundle ?? null,
        finished_at: state.finished_at ?? null,
        paused: (state.paused ?? []).map((x) => x.path.join('.')),
      },
      downloads_watermark: watermark,
      limits: { max_json_bytes: MAX_JSON_BYTES, max_rows: MAX_ROWS, part_size: PART_SIZE, max_part_bytes: MAX_PART_BYTES },
      me: { id: c.var.user!.id, username: c.var.user!.username },
    });
  })

  .post('/begin', async (c) => {
    const { manifest, force } = await jsonBody<{ manifest?: Manifest; force?: boolean }>(c.req);
    if (!manifest || manifest.format !== 'podkit-export') badRequest('Not a PodKit export manifest');
    if (!FORMAT_VERSIONS.includes(Number(manifest.format_version))) {
      badRequest(`Bundle format ${manifest.format_version} is not supported here (supported: ${FORMAT_VERSIONS.join(', ')})`);
    }
    const schema = await schemaCheck(c.env.DB);
    if (!schema.ok) conflict(`The database is missing tables (${schema.missing.join(', ')}); run the D1 migrations first`);
    const show = manifest.show ?? {};
    const state = await getImportState(c.env.DB);
    const target = (await first<{ guid: string | null; base_url: string; title: string }>(
      c.env.DB, 'SELECT guid, base_url, title FROM podcast WHERE id = 1'))!;
    const n = await counts(c.env.DB);
    const empty = n.episodes === 0 && n.downloads_media === 0 && !state.source;
    if (manifest.kind === 'delta' && !state.source) conflict('Import the full export before a delta export');
    if (!empty && !sameShow(target, show, state.source) && !force) {
      conflict(`This deployment already holds a different show ("${target.title}"). Use an empty deployment, or pass --force.`);
    }
    await patchImportState(c.env.DB, {
      source: {
        title: show.title,
        guid: show.guid ?? null,
        base_url: (show.base_url ?? '').replace(/\/+$/, ''),
        app_version: manifest.source?.app_version,
        schema_version: manifest.source?.schema_version,
        timezone: manifest.source?.timezone,
      },
      started_at: state.started_at ?? nowIso(),
      runs: (state.runs ?? 0) + 1,
      last_bundle: { kind: manifest.kind ?? 'full', created_at: manifest.created_at, since: manifest.since ?? null },
    });
    return c.json({ ok: true, mode: empty ? 'fresh' : 'resume', downloads_watermark: await downloadsWatermark(c.env.DB) });
  })

  .post('/records/:kind', async (c) => {
    const kind = c.req.param('kind');
    const body = await jsonBody<Record<string, unknown>>(c.req);
    const env = c.env;
    let res: ImportResult;
    switch (kind) {
      case 'podcast':
        if (!body.record || typeof body.record !== 'object') badRequest('Expected { record: {...} }');
        res = await importPodcast(env, body.record as Record<string, unknown>);
        break;
      case 'settings':
        res = await importSettings(env, body as never);
        break;
      case 'users':
        res = await importUsers(env, rowsOf(body), c.var.user!);
        break;
      case 'api_tokens':
        res = await importApiTokens(env, rowsOf(body));
        break;
      case 'episodes':
        res = await importEpisodes(env, rowsOf(body));
        break;
      case 'zen_prompts':
        res = await importZenPrompts(env, rowsOf(body));
        break;
      case 'zen_responses':
        res = await importZenResponses(env, rowsOf(body));
        break;
      case 'social_posts':
        res = await importSocialPosts(env, rowsOf(body));
        break;
      case 'youtube_videos':
        res = await importYoutubeVideos(env, rowsOf(body));
        break;
      case 'downloads':
        try {
          res = await importDownloads(env, rowsOf(body));
        } catch (err) {
          if (err instanceof HTTPException) throw err;
          badRequest(String((err as Error).message ?? err));
        }
        break;
      default:
        badRequest(`Unknown record type: ${kind}`);
    }
    return c.json(res);
  })

  .post('/downloads/youtube-reset', async (c) => {
    const { from } = await jsonBody<{ from?: string | null }>(c.req);
    const deleted = await resetYoutube(c.env, from ?? null);
    return c.json({ deleted });
  })

  .route('/media', importMediaApi)

  // One-time password links for imported users who have no password yet (earlier links stop working).
  .post('/invites', async (c) => {
    const state = await getImportState(c.env.DB);
    const ids = [...new Set(Object.values(state.user_map ?? {}))].filter((id) => id !== c.var.user!.id);
    const origin = new URL(c.req.url).origin;
    const expires = toIso(new Date(Date.now() + INVITE_DAYS * 86400_000));
    const invites: { username: string; email: string; role: string; url: string; expires_at: string }[] = [];
    for (const id of ids) {
      const u = await first<{ id: number; username: string; email: string; role: string }>(
        c.env.DB, 'SELECT id, username, email, role FROM users WHERE id = ? AND password_hash IS NULL AND is_active = 1', id);
      if (!u) continue;
      const token = randomToken(32);
      await c.env.DB.batch([
        c.env.DB.prepare('DELETE FROM user_tokens WHERE user_id = ? AND used_at IS NULL').bind(u.id),
        c.env.DB.prepare("INSERT INTO user_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, 'invite', ?)")
          .bind(await sha256Hex(token), u.id, expires),
      ]);
      invites.push({ username: u.username, email: u.email, role: u.role, url: `${origin}/admin/password/${token}`, expires_at: expires });
    }
    if (invites.length) {
      await logEvent(c.env.DB, 'import', `Issued ${invites.length} invite link(s) for imported users`, {
        data: { users: invites.map((i) => i.username) },
        userId: c.var.user!.id,
      });
    }
    return c.json({ invites });
  })

  .post('/finish', async (c) => {
    const { lock } = await jsonBody<{ lock?: boolean }>(c.req).catch(() => ({ lock: false }));
    const db = c.env.DB;

    // Download rows whose episode could only be matched by GUID after the episodes were imported.
    const linked = await run(db,
      `UPDATE downloads SET episode_id = (SELECT e.id FROM episodes e WHERE e.guid = downloads.episode_guid)
        WHERE episode_id IS NULL AND episode_guid IS NOT NULL AND episode_guid IN (SELECT guid FROM episodes)`);

    // Media the database refers to but R2 doesn't have.
    const referenced = new Set<string>();
    const p = await first<{ artwork_key: string | null }>(db, 'SELECT artwork_key FROM podcast WHERE id = 1');
    if (p?.artwork_key) referenced.add(p.artwork_key);
    for (const e of await all<{ audio_key: string | null; artwork_key: string | null; transcript_key: string | null }>(
      db, 'SELECT audio_key, artwork_key, transcript_key FROM episodes')) {
      for (const k of [e.audio_key, e.artwork_key, e.transcript_key]) if (k) referenced.add(k);
    }
    const present = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const r = await c.env.MEDIA.list({ cursor, limit: 1000 });
      for (const o of r.objects) present.add(o.key);
      if (!r.truncated) break;
      cursor = r.cursor;
    }
    const missingMedia = [...referenced].filter((k) => !present.has(k)).sort();

    const scheduled = await all<{ id: number; slug: string; published_at: string }>(db,
      "SELECT id, slug, published_at FROM episodes WHERE status = 'scheduled' AND published_at > ? ORDER BY published_at", nowIso());

    let state = await getImportState(db);
    const restored: { path: string[]; value: unknown }[] = [];
    if (lock) {
      // Cut-over is done: switch the paused integrations back to how the old instance had them.
      for (const { path, value } of state.paused ?? []) {
        const doc = await getSetting<Record<string, unknown>>(db, path[0], {});
        if (getPath(doc, path.slice(1)) === false) {
          setPath(doc, path.slice(1), value);
          await setSetting(db, path[0], doc);
          restored.push({ path, value });
        }
      }
      await setSetting(db, LOCK_KEY, { locked_at: nowIso(), by: c.var.user!.username });
    }
    state = await patchImportState(db, { finished_at: nowIso(), ...(lock ? { restored, paused: [] } : {}) });

    const summary = {
      counts: await counts(db),
      downloads_linked: linked.meta.changes ?? 0,
      missing_media: missingMedia,
      media_objects: present.size,
      scheduled_episodes: scheduled,
      dropped_settings: state.dropped_settings ?? {},
      sealed_secrets: state.sealed_secrets ?? [],
      paused: lock ? [] : (state.paused ?? []).map((x) => x.path.join('.')),
      restored: restored.map((x) => x.path.join('.')),
      locked: !!lock,
    };
    await logEvent(db, 'import', lock ? 'Docker PodKit import finished and locked' : 'Docker PodKit import finished', {
      level: missingMedia.length ? 'warn' : 'info',
      data: { ...summary, scheduled_episodes: scheduled.length, missing_media: missingMedia.slice(0, 50) },
      userId: c.var.user!.id,
    });
    return c.json(summary);
  });
