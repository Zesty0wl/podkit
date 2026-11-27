/**
 * Docker PodKit podcast.settings -> PodKit settings rows.
 *
 * The top-level keys stay the same (one settings row per key, e.g. `ai_settings`, `youtube`,
 * `distribution_apple_url`). Secrets arrive decrypted in a separate list with their legacy path
 * (e.g. ["ai_settings", "anthropic_api_key_enc"]); the `_enc` suffix is dropped and the value is
 * sealed again with this deployment's SECRET_KEY: ai_settings.anthropic_api_key = {"$enc": ...}.
 */
import type { EncryptedValue } from '../../lib/settings';

export interface LegacySecret {
  path: string[];
  name?: string;
  value: string;
}

export interface LegacySettingsPayload {
  settings: Record<string, unknown>;
  secrets?: LegacySecret[];
  dropped?: Record<string, unknown>;
  /** Seed the legacy Riffology transcript glossary: auto = only for the riffology theme. */
  glossary_mode?: 'auto' | 'on' | 'off';
}

/**
 * Secret field names, as the integration modules read them (the source of truth):
 * ai_settings drops the `_enc` suffix (anthropic_api_key, openai_api_key, assemblyai_api_key);
 * social_settings.omnipost.api_token_enc, youtube.client_secret_enc/refresh_token_enc and
 * vault.api_key_enc keep their old names. Every value becomes {"$enc": ...}.
 */
export const KEEP_ENC_SUFFIX = ['social_settings', 'youtube', 'vault'] as const;

/** Flat Podcast Index keys -> the `podcastindex` document (integrations/podcastindex/service.ts). */
export const PODCASTINDEX_FIELDS: Record<string, string> = {
  podcastindex_api_key: 'api_key',
  podcastindex_api_secret: 'api_secret',
  podcastindex_feed_id: 'feed_id',
};

/** Native X/Bluesky credentials, removed from the old app at schema 17; never imported. */
const DROPPED_PATHS: string[][] = [['social_settings', 'x'], ['social_settings', 'bluesky']];

/** Old settings documents with no equivalent on Cloudflare (reported, not imported). */
export const DROPPED_KEYS = ['cloudflare'] as const;

/** Rows the import owns or that other parts of the app own; never overwritten from a bundle. */
export const RESERVED_KEYS = ['import_state', 'import_locked', 'import_downloads', 'feed', 'transcript_glossary'] as const;

/**
 * Integrations that act on the outside world on a schedule. They are switched off while the show
 * is being migrated (so the old and new instance don't both post or sync) and switched back on by
 * `finish --lock` at cut-over. Paths point at boolean fields.
 */
export const PAUSE_PATHS: string[][] = [
  ['social_settings', 'omnipost', 'enabled'],
  ['social_settings', 'backfill_enabled'],
  ['youtube', 'enabled'],
];

const KEY_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

/**
 * Docker PodKit fell back to this Quick Web Analytics script when a show set none. PodKit has no
 * default instance, so an imported show that uses QWA gets the old URL written explicitly and keeps
 * reporting to the same place.
 */
export const LEGACY_QWA_SCRIPT_URL = 'https://analytics.bzwrd.co.uk/t.js';

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function getPath(doc: Record<string, unknown>, path: string[]): unknown {
  let cur: unknown = doc;
  for (const p of path) {
    if (!isObj(cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

export function setPath(doc: Record<string, unknown>, path: string[], value: unknown): void {
  let cur: Record<string, unknown> = doc;
  for (const p of path.slice(0, -1)) {
    if (!isObj(cur[p])) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[path[path.length - 1]] = value;
}

export interface MappedSettings {
  /** key -> JSON value to store */
  docs: Record<string, unknown>;
  /** Names of secrets that were sealed (new names, e.g. "youtube.client_secret"). */
  sealed: string[];
  /** Top-level keys not imported, with their non-secret contents (for the report). */
  dropped: Record<string, unknown>;
  /** Paths switched off for the migration, with the value the old instance had. */
  paused: { path: string[]; value: unknown }[];
  skipped: string[];
}

/**
 * Pure mapping (the caller seals the secrets): returns the documents with `sealed` placeholders
 * replaced by whatever `seal` returns.
 */
export async function mapLegacySettings(
  payload: LegacySettingsPayload,
  seal: (plaintext: string) => Promise<EncryptedValue>,
): Promise<MappedSettings> {
  const src = isObj(payload.settings) ? structuredClone(payload.settings) : {};
  const out: MappedSettings = { docs: {}, sealed: [], dropped: { ...(payload.dropped ?? {}) }, paused: [], skipped: [] };

  for (const [key, value] of Object.entries(src)) {
    if ((DROPPED_KEYS as readonly string[]).includes(key)) {
      out.dropped[key] = isObj(value)
        ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'api_token' && !k.endsWith('_enc')))
        : null;
      continue;
    }
    if ((RESERVED_KEYS as readonly string[]).includes(key) || !KEY_RE.test(key)) {
      out.skipped.push(key);
      continue;
    }
    if (key in PODCASTINDEX_FIELDS) {
      if (!isObj(out.docs.podcastindex)) out.docs.podcastindex = {};
      (out.docs.podcastindex as Record<string, unknown>)[PODCASTINDEX_FIELDS[key]] = value;
      continue;
    }
    out.docs[key] = isObj(value) ? stripLegacyEnc(value) : value;
  }
  const has = (v: unknown) => typeof v === 'string' && !!v.trim();
  if (('analytics_qwa_enabled' in out.docs || 'analytics_qwa_site' in out.docs) && !has(out.docs.analytics_qwa_script_url)) {
    out.docs.analytics_qwa_script_url = LEGACY_QWA_SCRIPT_URL;
  }
  const analyticsDoc = out.docs.analytics;
  if (isObj(analyticsDoc) && ('qwa_enabled' in analyticsDoc || 'qwa_site' in analyticsDoc) && !has(analyticsDoc.qwa_script_url)) {
    analyticsDoc.qwa_script_url = LEGACY_QWA_SCRIPT_URL;
  }
  for (const path of DROPPED_PATHS) {
    const parent = getPath(out.docs, path.slice(0, -1));
    if (isObj(parent) && path[path.length - 1] in parent) {
      delete parent[path[path.length - 1]];
      out.skipped.push(path.join('.'));
    }
  }

  for (const s of payload.secrets ?? []) {
    if (!Array.isArray(s.path) || !s.path.length || s.path.some((p) => typeof p !== 'string' || !p)) continue;
    if (typeof s.value !== 'string' || !s.value) continue;
    let path = [...s.path];
    if (path.length === 1 && path[0] in PODCASTINDEX_FIELDS) path = ['podcastindex', PODCASTINDEX_FIELDS[path[0]]];
    const last = path[path.length - 1];
    if ((KEEP_ENC_SUFFIX as readonly string[]).includes(path[0])) {
      if (!last.endsWith('_enc')) path[path.length - 1] = `${last}_enc`;
    } else {
      path[path.length - 1] = last.replace(/_enc$/, '');
    }
    const top = path[0];
    if ((DROPPED_KEYS as readonly string[]).includes(top) || (RESERVED_KEYS as readonly string[]).includes(top) || !KEY_RE.test(top)) continue;
    const sealed = await seal(s.value);
    if (path.length === 1) {
      out.docs[top] = sealed;
    } else {
      if (!isObj(out.docs[top])) out.docs[top] = {};
      setPath(out.docs[top] as Record<string, unknown>, path.slice(1), sealed);
    }
    out.sealed.push(path.join('.'));
  }

  for (const path of PAUSE_PATHS) {
    const doc = out.docs[path[0]];
    if (!isObj(doc)) continue;
    const cur = getPath(doc, path.slice(1));
    if (cur === undefined) continue;
    out.paused.push({ path, value: cur });
    setPath(doc, path.slice(1), false);
  }
  return out;
}

/** Leftover `*_enc` strings (undecryptable in the export) are useless here: drop them. */
function stripLegacyEnc(doc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (k.endsWith('_enc') && typeof v === 'string') continue;
    out[k] = isObj(v) ? stripLegacyEnc(v) : v;
  }
  return out;
}
