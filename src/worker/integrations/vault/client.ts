/**
 * Riffology Vault client: album search and podcast-ready cover art (port of riffology_vault.py).
 *
 * The Vault (https://vault.riffology.co) is the Riffology team's private catalogue of rock and
 * metal albums, each with square 1500px+ cover art made for podcast use. The integration is
 * optional and stays off unless an API key is saved and it is switched on.
 *
 * Settings live in the `vault` settings document:
 *   enabled       bool
 *   api_key_enc   {"$enc"} API key (Vault admin > API & MCP access)
 *   record_usage  bool, mark chosen albums as used with purpose "podcast" (default true)
 */
import { getSetting, openSecret, setSetting } from '../../lib/settings';

export const API_BASE = 'https://vault.riffology.co/api/v1';
export const IMG_BASE = 'https://vault.riffology.co/img';
export const USAGE_PURPOSE = 'podcast';
const TIMEOUT_MS = 15_000;
export const MAX_ART_BYTES = 15 * 1024 * 1024;
export const SETTINGS_KEY = 'vault';

const MBID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class VaultError extends Error {}

export function isMbid(v: unknown): v is string {
  return typeof v === 'string' && MBID_RE.test(v);
}

export interface VaultSettings {
  enabled?: boolean;
  api_key_enc?: unknown;
  record_usage?: boolean;
  [k: string]: unknown;
}

/** Whether this deployment offers the Vault at all (the RIFFOLOGY_VAULT variable in its Wrangler config). */
export function vaultOffered(env: Env): boolean {
  return env.RIFFOLOGY_VAULT === 'true';
}

export async function getVaultSettings(db: D1Database): Promise<VaultSettings> {
  const s = await getSetting<VaultSettings>(db, SETTINGS_KEY, {});
  return s && typeof s === 'object' ? { ...s } : {};
}

export async function saveVaultSettings(db: D1Database, s: VaultSettings): Promise<void> {
  await setSetting(db, SETTINGS_KEY, s);
}

export function isVaultEnabled(s: VaultSettings): boolean {
  return !!s.enabled && !!s.api_key_enc;
}

export function recordsUsage(s: VaultSettings): boolean {
  return s.record_usage !== false;
}

export interface AlbumHit {
  mbid: string;
  title: string;
  artist: string;
  year: string;
  popularity: number | null;
  thumb: string;
  url: string | null;
}

function albumHit(x: Record<string, unknown>): AlbumHit {
  return {
    mbid: String(x.mbid ?? ''),
    title: String(x.title ?? ''),
    artist: String(x.subtitle ?? ''),
    year: x.year ? String(x.year) : '',
    popularity: typeof x.popularity === 'number' ? x.popularity : null,
    thumb: `${IMG_BASE}/${x.art}/300`,
    url: x.url ? String(x.url) : null,
  };
}

export class VaultClient {
  constructor(
    private apiKey: string,
    private baseUrl = API_BASE,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async request(method: string, path: string, init: { query?: Record<string, string | number>; json?: unknown } = {}): Promise<Response> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Authorization: `Bearer ${this.apiKey}`, 'User-Agent': 'PodKit' };
    if (init.json !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new VaultError(`Could not reach the Riffology Vault: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status === 401 || res.status === 403) throw new VaultError('The Riffology Vault rejected the API key.');
    if (res.status >= 400) {
      let message: string | null = null;
      try {
        const d = (await res.json()) as { error?: string };
        message = d?.error ?? null;
      } catch {
        /* not JSON */
      }
      throw new VaultError(message || `Riffology Vault error (HTTP ${res.status}).`);
    }
    return res;
  }

  /** Album hits with cover art, best match first. */
  async search(query: string, limit = 24): Promise<AlbumHit[]> {
    const res = await this.request('GET', '/search', { query: { q: query, limit } });
    let data: { results?: Record<string, unknown>[] };
    try {
      data = (await res.json()) as typeof data;
    } catch {
      throw new VaultError('The Riffology Vault returned an invalid response.');
    }
    return (data.results ?? []).filter((x) => x.kind === 'album' && x.art).map(albumHit);
  }

  /** Podcast-size (square, 1500px+) JPEG bytes for an album. */
  async albumArt(mbid: string): Promise<Uint8Array> {
    if (!isMbid(mbid)) throw new VaultError('Invalid album ID.');
    const res = await this.request('GET', `/albums/${mbid}/art`, { query: { size: 'podcast' } });
    if (!(res.headers.get('Content-Type') ?? '').startsWith('image/')) throw new VaultError('The Riffology Vault did not return an image.');
    const len = Number(res.headers.get('Content-Length') ?? 0);
    if (len > MAX_ART_BYTES) throw new VaultError('Cover art is too large.');
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_ART_BYTES) throw new VaultError('Cover art is too large.');
    return bytes;
  }

  async markUsed(mbids: string[], purpose = USAGE_PURPOSE): Promise<void> {
    await this.request('POST', '/usage', { json: { mbids, purpose } });
  }
}

export async function clientFromSettings(env: Env, s: VaultSettings): Promise<VaultClient> {
  const key = await openSecret(env, s.api_key_enc);
  if (!key) throw new VaultError('No Riffology Vault API key saved.');
  return new VaultClient(key);
}

/** Mark an album as used for the podcast, if the Vault is on and usage recording is on. Never throws. */
export async function recordArtworkUse(env: Env, mbid: string): Promise<boolean> {
  if (!isMbid(mbid)) return false;
  try {
    const s = await getVaultSettings(env.DB);
    if (!isVaultEnabled(s) || !recordsUsage(s)) return false;
    await (await clientFromSettings(env, s)).markUsed([mbid]);
    return true;
  } catch (err) {
    console.warn(JSON.stringify({ source: 'vault', message: `Could not record usage for ${mbid}`, error: String(err) }));
    return false;
  }
}
