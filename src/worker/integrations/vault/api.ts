/**
 * /api/vault: Riffology Vault settings (admin) and the episode artwork picker (editor).
 * Only for deployments with RIFFOLOGY_VAULT set to "true"; on any other, all of this is a 404.
 * Everything except the settings endpoints answers 409 until the Vault is set up.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../../types';
import { requireRole } from '../../lib/auth';
import { badRequest, conflict, jsonBody, notFound } from '../../lib/http';
import { redactSecrets, sealSecret } from '../../lib/settings';
import { getEpisode, mediaUrl } from '../../lib/podcast';
import { logEvent } from '../../lib/events';
import { ArtworkError, storeArtwork } from '../../api/core/images';
import { mediaSuffix } from '../../lib/media-keys';
import {
  VaultClient,
  VaultError,
  clientFromSettings,
  getVaultSettings,
  isMbid,
  isVaultEnabled,
  recordArtworkUse,
  recordsUsage,
  saveVaultSettings,
  vaultOffered,
  type VaultSettings,
} from './client';

export const vaultApi = new Hono<AppEnv>();
vaultApi.use('*', async (c, next) => {
  if (!vaultOffered(c.env)) notFound();
  await next();
});
vaultApi.use('*', requireRole('editor'));
const admin = requireRole('admin');

async function view(env: Env, s: VaultSettings) {
  const red = await redactSecrets(env, { api_key_enc: s.api_key_enc ?? null });
  return {
    enabled: !!s.enabled,
    active: isVaultEnabled(s),
    api_key: red.api_key_enc && typeof red.api_key_enc === 'object' ? red.api_key_enc : { set: false, hint: '' },
    record_usage: recordsUsage(s),
  };
}

async function enabledClient(env: Env): Promise<VaultClient> {
  const s = await getVaultSettings(env.DB);
  if (!isVaultEnabled(s)) conflict('The Riffology Vault is not enabled. Set it up in Integrations > Riffology Vault.');
  return clientFromSettings(env, s);
}

/** Whether the picker should show (editor). */
vaultApi.get('/status', async (c) => {
  const s = await getVaultSettings(c.env.DB);
  return c.json({ enabled: isVaultEnabled(s) });
});

vaultApi.get('/settings', admin, async (c) => c.json(await view(c.env, await getVaultSettings(c.env.DB))));

vaultApi.put('/settings', admin, async (c) => {
  const body = await jsonBody<{ api_key?: string; enabled?: boolean; record_usage?: boolean; clear_key?: boolean }>(c.req);
  const db = c.env.DB;
  const s = await getVaultSettings(db);
  if (body.clear_key) delete s.api_key_enc;
  if (body.api_key?.trim()) s.api_key_enc = await sealSecret(c.env, body.api_key.trim());
  if (body.enabled !== undefined) s.enabled = !!body.enabled;
  if (body.record_usage !== undefined) s.record_usage = !!body.record_usage;
  await saveVaultSettings(db, s);
  const warning = s.enabled && !s.api_key_enc ? 'Saved. Add an API key to use the Riffology Vault.' : '';
  return c.json({ ...(await view(c.env, s)), warning });
});

/** Test the unsaved key (or the stored one) with a tiny search. */
vaultApi.post('/test', admin, async (c) => {
  const body = await jsonBody<{ api_key?: string }>(c.req).catch(() => ({}) as { api_key?: string });
  try {
    const key = (body.api_key ?? '').trim();
    const client = key ? new VaultClient(key) : await clientFromSettings(c.env, await getVaultSettings(c.env.DB));
    const hits = await client.search('Paranoid', 1);
    const found = hits[0] ? ` Found "${hits[0].title}" by ${hits[0].artist}.` : '';
    return c.json({ success: true, message: `Connected to the Riffology Vault.${found}` });
  } catch (err) {
    if (err instanceof VaultError) return c.json({ success: false, error: err.message });
    throw err;
  }
});

vaultApi.get('/search', async (c) => {
  const q = (c.req.query('q') ?? '').trim();
  if (q.length < 2) return c.json({ results: [] });
  const client = await enabledClient(c.env);
  try {
    return c.json({ results: await client.search(q.slice(0, 200)) });
  } catch (err) {
    if (err instanceof VaultError) return c.json({ error: err.message }, 502);
    throw err;
  }
});

/** Podcast-size JPEG preview for one album (private; the picker uses the Vault's public thumbs). */
vaultApi.get('/art/:mbid', async (c) => {
  const mbid = c.req.param('mbid');
  if (!isMbid(mbid)) return c.json({ error: 'Invalid album ID.' }, 400);
  const client = await enabledClient(c.env);
  try {
    const bytes = await client.albumArt(mbid);
    return new Response(bytes, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' } });
  } catch (err) {
    if (err instanceof VaultError) return c.json({ error: err.message }, 502);
    throw err;
  }
});

function slugPart(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'album'
  );
}

/**
 * Import an album's podcast artwork into R2 as episode artwork and return its key. The episode
 * editor applies the key when the episode is saved. Usage is recorded in the Vault (purpose
 * "podcast") unless `record_usage` is false or recording is switched off in settings.
 */
vaultApi.post('/import', async (c) => {
  const body = await jsonBody<{ mbid?: string; episode_id?: number | null; title?: string; artist?: string; record_usage?: boolean }>(c.req);
  if (!isMbid(body.mbid)) badRequest('Invalid album ID.');
  const mbid = body.mbid;
  const client = await enabledClient(c.env);
  let base = slugPart(`${body.artist ?? ''} ${body.title ?? ''}`.trim() || 'vault');
  if (body.episode_id) {
    const ep = await getEpisode(c.env.DB, Number(body.episode_id));
    if (!ep) notFound('Episode not found');
    base = ep.slug;
  }
  let bytes: Uint8Array;
  try {
    bytes = await client.albumArt(mbid);
  } catch (err) {
    if (err instanceof VaultError) return c.json({ error: err.message }, 502);
    throw err;
  }
  let stored;
  try {
    stored = await storeArtwork(c.env, bytes, `artwork/${base}-${mediaSuffix()}`, { strict: false });
  } catch (err) {
    if (err instanceof ArtworkError) return c.json({ error: err.message }, 422);
    throw err;
  }
  if (body.record_usage !== false) c.executionCtx.waitUntil(recordArtworkUse(c.env, mbid));
  await logEvent(c.env.DB, 'vault', `Imported Vault cover art${body.title ? ` for ${body.title}` : ''}`, {
    userId: c.var.user?.id,
    data: { mbid, key: stored.key, episodeId: body.episode_id ?? null },
  });
  return c.json({
    artwork_key: stored.key,
    thumb_key: stored.thumb_key,
    url: mediaUrl('', stored.key),
    mbid,
    width: stored.width,
    height: stored.height,
    warnings: stored.warnings,
  });
});

/** Record that an album was used for the podcast (e.g. when an episode is saved). */
vaultApi.post('/usage', async (c) => {
  const body = await jsonBody<{ mbid?: string }>(c.req);
  if (!isMbid(body.mbid)) badRequest('Invalid album ID.');
  await enabledClient(c.env);
  return c.json({ recorded: await recordArtworkUse(c.env, body.mbid) });
});

