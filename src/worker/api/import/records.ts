/**
 * Idempotent upserts for each record type in a Docker PodKit export bundle. Every function can be
 * called again with the same rows (a re-run of the importer) and ends in the same state.
 *
 * D1 limits shape the SQL: at most 100 bound parameters per statement, and statements are sent in
 * db.batch() groups (each group is one transaction).
 */
import type { SessionUser } from '../../types';
import { first, stmt, type SqlValue } from '../../lib/db';
import { nowIso } from '../../lib/time';
import { getSetting, sealSecret, setSetting } from '../../lib/settings';
import { legacyThemeConfig } from '../../../shared/theme';
import { mapLegacySettings, type LegacySettingsPayload } from './settings-map';
import { GLOSSARY_KEY, LEGACY_RIFFOLOGY_GLOSSARY, normaliseGlossary, type Glossary } from '../../integrations/assemblyai/glossary';
import { getImportState, patchImportState, DOWNLOADS_WATERMARK_KEY } from './state';

export const BATCH_STATEMENTS = 90;
const DOWNLOAD_ROWS_PER_STATEMENT = 3; // 29 columns x 3 = 87 bound parameters (D1 allows 100)

type Row = Record<string, unknown>;
export interface ImportResult {
  received: number;
  written: number;
  skipped: number;
  warnings: string[];
  [extra: string]: unknown;
}

// ---------------------------------------------------------------------------
// Value coercion (bundle rows are untrusted input)
// ---------------------------------------------------------------------------

const str = (v: unknown, d = ''): string => (v === null || v === undefined ? d : String(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
const int = (v: unknown, d = 0): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : d;
};
const intOrNull = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : null);
const bool = (v: unknown): number => (v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0);
const json = (v: unknown, d: unknown): string => JSON.stringify(v === undefined || v === null ? d : v);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], d: T): T => (allowed.includes(v as T) ? (v as T) : d);
/** ISO UTC text or null. Accepts anything Date can parse; naive values are taken as UTC. */
function utc(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v);
  const norm = /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z';
  const d = new Date(norm);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
const utcOr = (v: unknown, d: string) => utc(v) ?? d;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function runBatches(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < statements.length; i += BATCH_STATEMENTS) {
    await db.batch(statements.slice(i, i + BATCH_STATEMENTS));
  }
}

function result(rows: unknown[]): ImportResult {
  return { received: rows.length, written: 0, skipped: 0, warnings: [] };
}

// ---------------------------------------------------------------------------
// Podcast + settings
// ---------------------------------------------------------------------------

const PODCAST_TEXT = [
  'title', 'description', 'author', 'email', 'website_url', 'language', 'copyright', 'base_url', 'podtrac_prefix',
  'op3_prefix', 'description_footer', 'feed_redirect_url', 'new_feed_url', 'funding_url', 'funding_text',
  'location_name', 'location_geo', 'location_osm', 'timezone',
] as const;
const PODCAST_BOOL = ['explicit', 'podtrac_enabled', 'op3_enabled', 'feed_redirect_enabled', 'new_feed_url_enabled'] as const;

export async function importPodcast(env: Env, p: Row): Promise<ImportResult> {
  const res = result([p]);
  const q: Row = { ...p };
  if (typeof q.base_url === 'string') q.base_url = q.base_url.trim().replace(/\/+$/, '');
  if (!str(q.title).trim()) {
    res.warnings.push('The bundle has no show title; keeping the current one.');
    delete q.title;
  }
  if (q.timezone !== undefined && !isValidZone(str(q.timezone))) {
    res.warnings.push(`Unknown time zone ${str(q.timezone)}; using Europe/London.`);
    q.timezone = 'Europe/London';
  }

  const cols: string[] = [];
  const vals: SqlValue[] = [];
  const set = (c: string, v: SqlValue) => {
    cols.push(`${c} = ?`);
    vals.push(v);
  };
  for (const c of PODCAST_TEXT) if (q[c] !== undefined && q[c] !== null) set(c, str(q[c]));
  for (const c of PODCAST_BOOL) if (q[c] !== undefined) set(c, bool(q[c]));
  set('artwork_key', strOrNull(q.artwork_key));
  set('guid', strOrNull(q.guid));
  set('podcast_type', oneOf(q.podcast_type, ['episodic', 'serial'] as const, 'episodic'));
  set('feed_redirect_type', [301, 302, 307, 308].includes(int(q.feed_redirect_type)) ? int(q.feed_redirect_type) : 301);
  set('categories', json(q.categories, []));
  set('persons', json(q.persons, []));
  set('setup_completed', 1);
  if (q.created_at) set('created_at', utcOr(q.created_at, nowIso()));
  set('updated_at', nowIso());

  // Website theme: map the legacy theme unless the site has already been restyled here.
  const cur = await first<{ theme: string }>(env.DB, 'SELECT theme FROM podcast WHERE id = 1');
  const curTheme = safeParse(cur?.theme) as { preset?: string; tokens?: Record<string, unknown>; custom_css?: string } | null;
  const untouched = !curTheme || ((curTheme.preset ?? 'default') === 'default' && !Object.keys(curTheme.tokens ?? {}).length && !curTheme.custom_css);
  const state = await getImportState(env.DB);
  const legacyTheme = str(q.website_theme, 'classic') || 'classic';
  const theme = legacyThemeConfig(legacyTheme);
  const themeSet = untouched || !!state.theme_from_import;
  if (themeSet) set('theme', JSON.stringify(theme));

  await env.DB.prepare(`UPDATE podcast SET ${cols.join(', ')} WHERE id = 1`).bind(...vals).run();
  // The old feed put ?v=<cover file mtime> on the show artwork; the feed reads it from `feed`.
  if (q.artwork_version !== undefined && q.artwork_version !== null) {
    const feed = await getSetting<Record<string, unknown>>(env.DB, 'feed', {});
    await setSetting(env.DB, 'feed', { ...feed, artwork_version: int(q.artwork_version) });
  }
  await patchImportState(env.DB, { podcast_imported_at: nowIso(), theme_from_import: themeSet, legacy_website_theme: legacyTheme });
  res.written = 1;
  res.theme = themeSet ? theme.preset : 'kept';
  return res;
}

function isValidZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function safeParse(s: string | null | undefined): unknown {
  try {
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}

export async function importSettings(env: Env, payload: LegacySettingsPayload): Promise<ImportResult> {
  if (!payload || typeof payload !== 'object' || typeof payload.settings !== 'object') {
    return { received: 0, written: 0, skipped: 0, warnings: ['settings.json has no "settings" object'] };
  }
  const mapped = await mapLegacySettings(payload, (plain) => sealSecret(env, plain));
  const now = nowIso();
  const glossary = await glossaryDoc(env.DB, payload);
  if (glossary) mapped.docs[GLOSSARY_KEY] = glossary;
  const statements = Object.entries(mapped.docs).map(([key, value]) =>
    stmt(
      env.DB,
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      JSON.stringify(value),
      now,
    ),
  );
  await runBatches(env.DB, statements);
  await patchImportState(env.DB, {
    paused: mapped.paused,
    dropped_settings: mapped.dropped,
    sealed_secrets: mapped.sealed,
    settings_imported_at: now,
  });
  return {
    received: Object.keys(payload.settings).length,
    written: statements.length,
    skipped: mapped.skipped.length,
    warnings: mapped.skipped.map((k) => `Settings key ${k} was not imported`),
    sealed: mapped.sealed,
    dropped: Object.keys(mapped.dropped),
    paused: mapped.paused.map((p) => p.path.join('.')),
    glossary: glossary ? glossary.corrections.length : 0,
  };
}

/**
 * Docker PodKit's transcript corrections lived in its code (app/transcript_glossary.py) and were
 * written for Riffology. `glossary_mode`: 'auto' (default) seeds LEGACY_RIFFOLOGY_GLOSSARY only
 * for a show that used the riffology website theme, 'on' always, 'off' never.
 */
async function glossaryDoc(db: D1Database, payload: LegacySettingsPayload): Promise<Glossary | null> {
  const mode = payload.glossary_mode ?? 'auto';
  if (mode === 'off') return null;
  if (mode === 'auto') {
    const { legacy_website_theme } = await getImportState(db);
    if ((legacy_website_theme ?? '').toLowerCase() !== 'riffology') return null;
  }
  return normaliseGlossary(LEGACY_RIFFOLOGY_GLOSSARY);
}

// ---------------------------------------------------------------------------
// Users and API tokens
// ---------------------------------------------------------------------------

const ROLES = ['admin', 'editor', 'report'] as const;

/**
 * Users are matched by email (case-insensitive), then username. New users get no password: they
 * set one from an invite link (POST /api/import/invites). The admin running the import is never
 * changed. Old ids map to new ids in import_state.user_map (used for API tokens).
 */
export async function importUsers(env: Env, rows: Row[], me: SessionUser): Promise<ImportResult> {
  const res = result(rows);
  const state = await getImportState(env.DB);
  const map: Record<string, number> = { ...(state.user_map ?? {}) };
  let created = 0;
  let updated = 0;
  for (const r of rows) {
    const legacyId = int(r.id, -1);
    const username = str(r.username).trim().slice(0, 80);
    const email = str(r.email).trim().slice(0, 255) || `${username}@localhost`;
    if (!username || legacyId < 0) {
      res.skipped++;
      continue;
    }
    const byEmail = await first<{ id: number }>(env.DB, 'SELECT id FROM users WHERE email = ? COLLATE NOCASE', email);
    const byName = await first<{ id: number }>(env.DB, 'SELECT id FROM users WHERE username = ?', username);
    if (byEmail && byName && byEmail.id !== byName.id) {
      res.warnings.push(`User ${username} <${email}> matches two different users here; skipped`);
      res.skipped++;
      continue;
    }
    const existing = byEmail ?? byName;
    const role = oneOf(r.role, ROLES, 'report');
    if (existing) {
      if (existing.id !== me.id) {
        await stmt(env.DB, 'UPDATE users SET role = ?, is_active = ?, last_login_at = COALESCE(last_login_at, ?) WHERE id = ?',
          role, bool(r.is_active ?? 1), utc(r.last_login_at), existing.id).run();
      }
      map[String(legacyId)] = existing.id;
      updated++;
    } else {
      const row = await stmt(
        env.DB,
        `INSERT INTO users (username, email, password_hash, role, is_active, last_login_at, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?) RETURNING id`,
        username, email, role, bool(r.is_active ?? 1), utc(r.last_login_at), utcOr(r.created_at, nowIso()),
      ).first<{ id: number }>();
      map[String(legacyId)] = row!.id;
      created++;
    }
  }
  // created_by refers to old ids: translate once every user exists.
  for (const r of rows) {
    const cb = intOrNull(r.created_by);
    const id = map[String(int(r.id, -1))];
    if (cb !== null && id && map[String(cb)] && id !== me.id) {
      await stmt(env.DB, 'UPDATE users SET created_by = ? WHERE id = ? AND created_by IS NULL', map[String(cb)], id).run();
    }
  }
  await patchImportState(env.DB, { user_map: map });
  res.written = created + updated;
  res.created = created;
  res.updated = updated;
  return res;
}

/** Same SHA-256 hex of the raw `pk_…` token in both apps, so existing MCP clients keep working. */
export async function importApiTokens(env: Env, rows: Row[]): Promise<ImportResult> {
  const res = result(rows);
  const { user_map: map = {} } = await getImportState(env.DB);
  const statements: D1PreparedStatement[] = [];
  for (const r of rows) {
    const hash = str(r.token_hash).toLowerCase();
    const userId = map[String(int(r.user_id, -1))];
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      res.skipped++;
      res.warnings.push(`API token ${str(r.name)} has no valid hash; skipped`);
      continue;
    }
    if (!userId) {
      res.skipped++;
      res.warnings.push(`API token ${str(r.name)} belongs to an unknown user; import users first`);
      continue;
    }
    statements.push(stmt(
      env.DB,
      `INSERT INTO api_tokens (user_id, name, token_hash, token_prefix, read_only, revoked, last_used_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(token_hash) DO UPDATE SET user_id = excluded.user_id, name = excluded.name,
         token_prefix = excluded.token_prefix, read_only = excluded.read_only,
         revoked = MAX(api_tokens.revoked, excluded.revoked),
         last_used_at = MAX(COALESCE(api_tokens.last_used_at, ''), COALESCE(excluded.last_used_at, '')),
         created_at = excluded.created_at`,
      userId, str(r.name, 'MCP token').slice(0, 100), hash, str(r.token_prefix).slice(0, 16), bool(r.read_only), bool(r.revoked),
      utc(r.last_used_at), utcOr(r.created_at, nowIso()),
    ));
  }
  await runBatches(env.DB, statements);
  // MAX('', '') leaves '' for never-used tokens.
  await env.DB.prepare("UPDATE api_tokens SET last_used_at = NULL WHERE last_used_at = ''").run();
  res.written = statements.length;
  return res;
}

// ---------------------------------------------------------------------------
// Episodes
// ---------------------------------------------------------------------------

/**
 * Old transcript_speakers: {detected: ['A','B'], names: ['Chris','Neil'], utterance_count}, where
 * names[i] belongs to speaker letter A + i (assemblyai_service.convert_to_vtt). The new app reads
 * {detected, mapping: {A: 'Chris'}}; names are kept alongside, an existing mapping wins.
 */
export function speakersFromLegacy(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const s = { ...(v as Record<string, unknown>) };
  const names = Array.isArray(s.names) ? s.names : [];
  const mapping: Record<string, string> = {};
  names.forEach((n, i) => {
    if (typeof n === 'string' && n.trim() && i < 26) mapping[String.fromCharCode(65 + i)] = n.trim();
  });
  const existing = s.mapping && typeof s.mapping === 'object' && !Array.isArray(s.mapping) ? (s.mapping as Record<string, string>) : {};
  if (Object.keys(mapping).length || Object.keys(existing).length) s.mapping = { ...mapping, ...existing };
  return s;
}

const EPISODE_COLS = [
  'id', 'title', 'slug', 'guid', 'description', 'audio_key', 'audio_size', 'audio_mime_type', 'duration_seconds',
  'artwork_key', 'transcript_key', 'episode_number', 'season_number', 'episode_type', 'explicit', 'status',
  'published_at', 'transcript_job_id', 'transcript_job_status', 'transcript_speakers', 'soundbites', 'persons',
  'location_name', 'location_geo', 'location_osm', 'meta', 'created_at', 'updated_at',
] as const;

export async function importEpisodes(env: Env, rows: Row[]): Promise<ImportResult> {
  const res = result(rows);
  const valid: Row[] = [];
  for (const r of rows) {
    const id = int(r.id, 0);
    if (id <= 0 || !str(r.guid) || !str(r.slug)) {
      res.skipped++;
      res.warnings.push(`Episode ${str(r.id)} has no id, GUID or slug; skipped`);
      continue;
    }
    // A different episode here with the same GUID or slug would break the feed: refuse.
    const clash = await first<{ id: number }>(env.DB, 'SELECT id FROM episodes WHERE (guid = ? OR slug = ?) AND id != ?', str(r.guid), str(r.slug), id);
    if (clash) {
      res.skipped++;
      res.warnings.push(`Episode ${id} (${str(r.slug)}) clashes with episode ${clash.id} here (same GUID or slug); skipped`);
      continue;
    }
    valid.push(r);
  }
  const now = nowIso();
  const updates = EPISODE_COLS.filter((c) => c !== 'id' && c !== 'meta').map((c) => `${c} = excluded.${c}`).join(', ');
  const statements = valid.map((r) => {
    const meta = r.meta && typeof r.meta === 'object' && !Array.isArray(r.meta) ? r.meta : {};
    return stmt(
      env.DB,
      `INSERT INTO episodes (${EPISODE_COLS.join(', ')}) VALUES (${EPISODE_COLS.map(() => '?').join(', ')})
       ON CONFLICT(id) DO UPDATE SET ${updates}, meta = json_patch(episodes.meta, excluded.meta)`,
      int(r.id),
      str(r.title, `Episode ${r.id}`),
      str(r.slug),
      str(r.guid),
      str(r.description),
      strOrNull(r.audio_key),
      int(r.audio_size),
      str(r.audio_mime_type, 'audio/mpeg') || 'audio/mpeg',
      int(r.duration_seconds),
      strOrNull(r.artwork_key),
      strOrNull(r.transcript_key),
      intOrNull(r.episode_number),
      intOrNull(r.season_number),
      oneOf(r.episode_type, ['full', 'trailer', 'bonus'] as const, 'full'),
      bool(r.explicit),
      oneOf(r.status, ['draft', 'scheduled', 'published', 'archived'] as const, 'draft'),
      utc(r.published_at),
      strOrNull(r.transcript_job_id),
      str(r.transcript_job_status),
      JSON.stringify(speakersFromLegacy(r.transcript_speakers)),
      json(r.soundbites, []),
      json(r.persons, []),
      str(r.location_name),
      str(r.location_geo),
      str(r.location_osm),
      JSON.stringify(meta),
      utcOr(r.created_at, now),
      utcOr(r.updated_at, now),
    );
  });
  await runBatches(env.DB, statements);
  res.written = statements.length;
  return res;
}

// ---------------------------------------------------------------------------
// Zen, social, YouTube
// ---------------------------------------------------------------------------

export async function importZenPrompts(env: Env, rows: Row[]): Promise<ImportResult> {
  const res = result(rows);
  const statements = rows
    .filter((r) => str(r.prompt_type) && typeof r.prompt_text === 'string')
    .map((r) => stmt(
      env.DB,
      `INSERT INTO zen_prompts (prompt_type, prompt_text, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(prompt_type) DO UPDATE SET prompt_text = excluded.prompt_text, updated_at = excluded.updated_at`,
      str(r.prompt_type).slice(0, 50), str(r.prompt_text), utcOr(r.updated_at, nowIso()),
    ));
  await runBatches(env.DB, statements);
  res.written = statements.length;
  res.skipped = rows.length - statements.length;
  return res;
}

export async function importZenResponses(env: Env, rows: Row[]): Promise<ImportResult> {
  const res = result(rows);
  const statements = rows
    .filter((r) => int(r.id, 0) > 0 && typeof r.response_text === 'string')
    .map((r) => stmt(
      env.DB,
      `INSERT INTO zen_responses (id, response_type, prompt_summary, response_text, model_used, prompt_tokens,
         completion_tokens, total_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET response_type = excluded.response_type, prompt_summary = excluded.prompt_summary,
         response_text = excluded.response_text, model_used = excluded.model_used, prompt_tokens = excluded.prompt_tokens,
         completion_tokens = excluded.completion_tokens, total_tokens = excluded.total_tokens, created_at = excluded.created_at`,
      int(r.id), str(r.response_type, 'unknown'), str(r.prompt_summary), str(r.response_text), str(r.model_used),
      int(r.prompt_tokens), int(r.completion_tokens), int(r.total_tokens), utcOr(r.created_at, nowIso()),
    ));
  await runBatches(env.DB, statements);
  res.written = statements.length;
  res.skipped = rows.length - statements.length;
  return res;
}

const SOCIAL_COLS = [
  'id', 'episode_id', 'platform', 'text', 'comment_text', 'include_artwork', 'status', 'source', 'publisher',
  'omnipost_account_id', 'omnipost_account_name', 'omnipost_post_id', 'publish_attempt', 'publish_batch_id',
  'first_reply_status', 'first_reply_url', 'scheduled_at', 'posted_at', 'post_url', 'error', 'created_at', 'updated_at',
] as const;

export async function importSocialPosts(env: Env, rows: Row[]): Promise<ImportResult> {
  const res = result(rows);
  const updates = SOCIAL_COLS.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ');
  const now = nowIso();
  const statements = rows
    .filter((r) => int(r.id, 0) > 0 && intOrNull(r.episode_id) !== null && str(r.platform))
    .map((r) => stmt(
      env.DB,
      `INSERT INTO social_posts (${SOCIAL_COLS.join(', ')}) VALUES (${SOCIAL_COLS.map(() => '?').join(', ')})
       ON CONFLICT(id) DO UPDATE SET ${updates}`,
      int(r.id), int(r.episode_id), str(r.platform).slice(0, 20), str(r.text), str(r.comment_text), bool(r.include_artwork ?? 1),
      oneOf(r.status, ['draft', 'scheduled', 'publishing', 'posted', 'failed', 'cancelled'] as const, 'draft'),
      str(r.source, 'manual') || 'manual', str(r.publisher, 'omnipost') || 'omnipost', strOrNull(r.omnipost_account_id),
      str(r.omnipost_account_name), strOrNull(r.omnipost_post_id), int(r.publish_attempt, 1), strOrNull(r.publish_batch_id),
      str(r.first_reply_status), str(r.first_reply_url), utc(r.scheduled_at), utc(r.posted_at), str(r.post_url), str(r.error),
      utcOr(r.created_at, now), utcOr(r.updated_at, now),
    ));
  await runBatches(env.DB, statements);
  res.written = statements.length;
  res.skipped = rows.length - statements.length;
  return res;
}

export async function importYoutubeVideos(env: Env, rows: Row[]): Promise<ImportResult> {
  const res = result(rows);
  const statements = rows
    .filter((r) => /^[A-Za-z0-9_-]{1,20}$/.test(str(r.video_id)))
    .map((r) => stmt(
      env.DB,
      `INSERT INTO youtube_videos (video_id, title, published_at, duration_seconds, episode_id, match_source, synced_through,
         total_views, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(video_id) DO UPDATE SET title = excluded.title, published_at = excluded.published_at,
         duration_seconds = excluded.duration_seconds, episode_id = excluded.episode_id, match_source = excluded.match_source,
         synced_through = excluded.synced_through, total_views = excluded.total_views, updated_at = excluded.updated_at`,
      str(r.video_id), str(r.title), utc(r.published_at), int(r.duration_seconds), intOrNull(r.episode_id),
      oneOf(r.match_source, ['', 'auto', 'manual', 'ignored'] as const, ''),
      DATE_RE.test(str(r.synced_through)) ? str(r.synced_through) : null, int(r.total_views), utcOr(r.updated_at, nowIso()),
    ));
  await runBatches(env.DB, statements);
  res.written = statements.length;
  res.skipped = rows.length - statements.length;
  return res;
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

const DOWNLOAD_COLS = [
  'ts', 'date', 'hour', 'episode_id', 'episode_guid', 'episode_slug', 'filename', 'ip', 'country_code', 'country_name',
  'region', 'city', 'asn', 'as_org', 'user_agent', 'referrer', 'platform', 'device_type', 'device_name', 'bytes_start',
  'bytes_end', 'bytes_total', 'bytes_downloaded', 'is_unique', 'is_complete', 'is_metadata', 'is_bot', 'source', 'views',
] as const;

function downloadValues(r: Row): SqlValue[] | null {
  const ts = utc(r.ts);
  const date = str(r.date);
  const hour = int(r.hour, -1);
  if (!ts || !DATE_RE.test(date) || hour < 0 || hour > 23) return null;
  return [
    ts, date, hour, intOrNull(r.episode_id), strOrNull(r.episode_guid), strOrNull(r.episode_slug), str(r.filename).slice(0, 1024),
    str(r.ip).slice(0, 64), str(r.country_code).slice(0, 2), str(r.country_name), str(r.region), str(r.city), intOrNull(r.asn),
    str(r.as_org), str(r.user_agent).slice(0, 1000), str(r.referrer).slice(0, 1000), str(r.platform, 'other') || 'other',
    str(r.device_type, 'unknown') || 'unknown', str(r.device_name), int(r.bytes_start), int(r.bytes_end), int(r.bytes_total),
    int(r.bytes_downloaded), bool(r.is_unique), bool(r.is_complete), bool(r.is_metadata), bool(r.is_bot),
    r.source === 'youtube' ? 'youtube' : 'media', Math.max(1, int(r.views, 1)),
  ];
}

function insertDownloads(db: D1Database, values: SqlValue[][]): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  const one = `(${DOWNLOAD_COLS.map(() => '?').join(', ')})`;
  for (let i = 0; i < values.length; i += DOWNLOAD_ROWS_PER_STATEMENT) {
    const chunk = values.slice(i, i + DOWNLOAD_ROWS_PER_STATEMENT);
    out.push(stmt(db, `INSERT INTO downloads (${DOWNLOAD_COLS.join(', ')}) VALUES ${chunk.map(() => one).join(', ')}`, ...chunk.flat()));
  }
  return out;
}

/**
 * Media download rows carry `lid` (their DuckDB id) and must arrive in ascending lid order. Rows
 * at or below the stored watermark were imported before and are skipped; each D1 batch moves the
 * watermark in the same transaction as its inserts, so an interrupted run resumes exactly.
 * YouTube rows (no lid) are always inserted: the importer clears them first (resetYoutube).
 */
export async function importDownloads(env: Env, rows: Row[]): Promise<ImportResult> {
  const res = result(rows);
  let watermark = await downloadsWatermark(env.DB);
  const media: { lid: number; v: SqlValue[] }[] = [];
  const youtube: SqlValue[][] = [];
  let lastLid = -1;
  for (const r of rows) {
    const v = downloadValues(r);
    if (!v) {
      res.skipped++;
      continue;
    }
    if (r.source === 'youtube') {
      youtube.push(v);
      continue;
    }
    const lid = int(r.lid, -1);
    if (lid < 0) {
      res.skipped++;
      res.warnings.push('A media download row has no lid; skipped');
      continue;
    }
    if (lid <= lastLid) {
      throw new Error('Download rows must be sent in ascending lid order');
    }
    lastLid = lid;
    if (lid <= watermark) {
      res.skipped++;
      continue;
    }
    media.push({ lid, v });
  }

  const perBatch = (BATCH_STATEMENTS - 1) * DOWNLOAD_ROWS_PER_STATEMENT;
  for (let i = 0; i < media.length; i += perBatch) {
    const chunk = media.slice(i, i + perBatch);
    const top = chunk[chunk.length - 1].lid;
    await env.DB.batch([
      ...insertDownloads(env.DB, chunk.map((c) => c.v)),
      stmt(env.DB,
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        DOWNLOADS_WATERMARK_KEY, JSON.stringify({ watermark: top }), nowIso()),
    ]);
    watermark = top;
    res.written += chunk.length;
  }
  await runBatches(env.DB, insertDownloads(env.DB, youtube));
  res.written += youtube.length;
  res.watermark = watermark;
  return res;
}

export async function downloadsWatermark(db: D1Database): Promise<number> {
  const doc = await getSetting<{ watermark?: number }>(db, DOWNLOADS_WATERMARK_KEY, {});
  // -1 so a legitimate id of 0 is never mistaken for "already imported".
  return typeof doc.watermark === 'number' ? doc.watermark : -1;
}

/** Remove imported YouTube view rows before (re-)sending them: all of them, or from a date on. */
export async function resetYoutube(env: Env, from: string | null): Promise<number> {
  const r = from && DATE_RE.test(from)
    ? await stmt(env.DB, "DELETE FROM downloads WHERE source = 'youtube' AND date >= ?", from).run()
    : await env.DB.prepare("DELETE FROM downloads WHERE source = 'youtube'").run();
  return r.meta.changes ?? 0;
}

// ---------------------------------------------------------------------------
// Counts (status / finish)
// ---------------------------------------------------------------------------

export async function counts(db: D1Database): Promise<Record<string, number>> {
  const tables = ['episodes', 'users', 'api_tokens', 'zen_responses', 'zen_prompts', 'social_posts', 'youtube_videos'];
  const rows = await db.batch([
    ...tables.map((t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`)),
    db.prepare("SELECT COUNT(*) AS n FROM downloads WHERE source = 'media'"),
    db.prepare("SELECT COALESCE(SUM(views), 0) AS n FROM downloads WHERE source = 'youtube'"),
  ]);
  const out: Record<string, number> = {};
  tables.forEach((t, i) => (out[t] = (rows[i].results[0] as { n: number }).n));
  out.downloads_media = (rows[tables.length].results[0] as { n: number }).n;
  out.downloads_youtube_views = (rows[tables.length + 1].results[0] as { n: number }).n;
  return out;
}
