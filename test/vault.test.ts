import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import worker from '../src/worker/index';
import { run } from '../src/worker/lib/db';
import { sha256Hex } from '../src/worker/lib/crypto';
import { getSetting } from '../src/worker/lib/settings';
import { VaultClient, VaultError, isMbid, recordArtworkUse } from '../src/worker/integrations/vault/client';

const BASE = 'https://podkit.test';
const MBID = '0f0c6ea4-0e8b-4ad2-a5f8-3cbd0c7bd6c5';
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const tokens: Record<string, string> = {};
const vaultCalls: { url: URL; init: RequestInit; auth: string | null }[] = [];

/** A 1500 × 1500 JPEG header is enough for the artwork pipeline to read the size. */
function fakeJpeg(side = 1500): Uint8Array {
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, side >> 8, side & 0xff, side >> 8, side & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01];
  return new Uint8Array([0xff, 0xd8, ...sof, 0xff, 0xd9]);
}

function fakeVault() {
  vaultCalls.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname !== 'vault.riffology.co') return realFetch(input, init);
    vaultCalls.push({ url, init, auth: req.headers.get('Authorization') });
    if (req.headers.get('Authorization') !== 'Bearer rv_api_good') return new Response(JSON.stringify({ error: 'bad key' }), { status: 401 });
    if (url.pathname === '/api/v1/search') {
      return Response.json({
        results: [
          { kind: 'album', mbid: MBID, title: 'Paranoid', subtitle: 'Black Sabbath', year: 1970, popularity: 80, art: 'abc', url: 'https://vault.riffology.co/a/1' },
          { kind: 'artist', mbid: 'x', title: 'Black Sabbath', art: 'def' },
          { kind: 'album', mbid: 'y', title: 'No art' },
        ],
      });
    }
    if (url.pathname === `/api/v1/albums/${MBID}/art`) return new Response(fakeJpeg(), { headers: { 'Content-Type': 'image/jpeg' } });
    if (url.pathname === '/api/v1/usage') return Response.json({ ok: true });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

async function addUser(name: string, role: string) {
  const u = await run(env.DB, `INSERT INTO users (username, email, role) VALUES (?, ?, ?)`, name, `${name}@example.com`, role);
  tokens[role] = `pk_vault${role}0123456789`;
  await run(env.DB, 'INSERT INTO api_tokens (user_id, name, token_hash, token_prefix) VALUES (?, ?, ?, ?)', Number(u.meta.last_row_id), 't', await sha256Hex(tokens[role]), 'pk_vault');
}

function api(role: string, path: string, init: RequestInit & { json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${tokens[role]}`);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(init.json);
  }
  return exports.default.fetch(`${BASE}${path}`, { ...init, headers, body });
}

beforeAll(async () => {
  await addUser('ad', 'admin');
  await addUser('ed', 'editor');
  await run(env.DB, `INSERT INTO episodes (id, title, slug, guid) VALUES (1, 'RIFF001 - Black Sabbath - Paranoid', 'riff001-paranoid', 'g1')`);
});

describe('Vault client', () => {
  it('only returns albums with art', async () => {
    fakeVault();
    const hits = await new VaultClient('rv_api_good').search('Paranoid');
    expect(hits).toEqual([
      { mbid: MBID, title: 'Paranoid', artist: 'Black Sabbath', year: '1970', popularity: 80, thumb: 'https://vault.riffology.co/img/abc/300', url: 'https://vault.riffology.co/a/1' },
    ]);
    expect(vaultCalls[0].url.searchParams.get('limit')).toBe('24');
  });

  it('reports a rejected key and invalid ids', async () => {
    fakeVault();
    await expect(new VaultClient('wrong').search('x')).rejects.toThrow('rejected the API key');
    await expect(new VaultClient('rv_api_good').albumArt('not-an-id')).rejects.toBeInstanceOf(VaultError);
    expect(isMbid(MBID)).toBe(true);
    expect(isMbid('ABC')).toBe(false);
  });
});

describe('A deployment without RIFFOLOGY_VAULT', () => {
  it.each([undefined, 'false', ''])('has no Vault, even with a key saved (%s)', async (value) => {
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const get = (path: string, vault: string | undefined) =>
      worker.fetch(new Request(`${BASE}${path}`, { headers: { Authorization: `Bearer ${tokens.admin}` } }), { ...env, RIFFOLOGY_VAULT: vault } as Env, ctx);
    for (const path of ['status', 'settings', 'search?q=Paranoid']) expect((await get(`/api/vault/${path}`, value)).status).toBe(404);
    expect(((await (await get('/api/auth/me', value)).json()) as { features: { vault: boolean } }).features.vault).toBe(false);
    expect((await get('/api/vault/status', 'true')).status).toBe(200);
  });
});

describe('Vault API', () => {
  it('is off until configured', async () => {
    expect(await (await api('editor', '/api/vault/status')).json()).toEqual({ enabled: false });
    expect((await api('editor', '/api/vault/search?q=Paranoid')).status).toBe(409);
    expect(await recordArtworkUse(env, MBID)).toBe(false);
    expect((await api('editor', '/api/vault/settings')).status).toBe(403);
  });

  it('saves the key encrypted and tests it', async () => {
    fakeVault();
    const res = await api('admin', '/api/vault/settings', { method: 'PUT', json: { api_key: 'rv_api_good', enabled: true, record_usage: true } });
    const text = await res.text();
    expect(text).not.toContain('rv_api_good');
    expect(JSON.parse(text)).toMatchObject({ enabled: true, active: true, record_usage: true, api_key: { set: true, hint: '…good' } });
    const doc = await getSetting<Record<string, unknown>>(env.DB, 'vault', {});
    expect(doc.api_key_enc).toHaveProperty('$enc');
    const test = await api('admin', '/api/vault/test', { method: 'POST', json: {} });
    expect(await test.json()).toEqual({ success: true, message: 'Connected to the Riffology Vault. Found "Paranoid" by Black Sabbath.' });
    const bad = await api('admin', '/api/vault/test', { method: 'POST', json: { api_key: 'wrong' } });
    expect(await bad.json()).toEqual({ success: false, error: 'The Riffology Vault rejected the API key.' });
  });

  it('searches and imports cover art into R2 and records usage', async () => {
    fakeVault();
    const search = await api('editor', '/api/vault/search?q=Paranoid');
    expect(((await search.json()) as { results: unknown[] }).results).toHaveLength(1);
    expect(await (await api('editor', '/api/vault/search?q=P')).json()).toEqual({ results: [] });

    const res = await api('editor', '/api/vault/import', { method: 'POST', json: { mbid: MBID, episode_id: 1, title: 'Paranoid', artist: 'Black Sabbath' } });
    expect(res.status).toBe(200);
    const d = (await res.json()) as { artwork_key: string; url: string };
    expect(d.artwork_key).toMatch(/^artwork\/riff001-paranoid-[a-z0-9]+\.jpg$/);
    expect(d.url).toBe(`/media/${d.artwork_key}`);
    expect(await env.MEDIA.head(d.artwork_key)).not.toBeNull();
    for (let i = 0; i < 20 && !vaultCalls.some((c) => c.url.pathname === '/api/v1/usage'); i++) await new Promise((r) => setTimeout(r, 25));
    const usage = vaultCalls.find((c) => c.url.pathname === '/api/v1/usage');
    expect(usage && JSON.parse(String(usage.init.body))).toEqual({ mbids: [MBID], purpose: 'podcast' });

    expect((await api('editor', '/api/vault/import', { method: 'POST', json: { mbid: 'nope' } })).status).toBe(400);
  });

  it('respects the record-usage switch', async () => {
    fakeVault();
    await api('admin', '/api/vault/settings', { method: 'PUT', json: { enabled: true, record_usage: false } });
    expect(await recordArtworkUse(env, MBID)).toBe(false);
    expect(vaultCalls).toHaveLength(0);
  });
});
