import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { sha256Hex, toB64Url } from '../src/worker/lib/crypto';
import { all, first, run } from '../src/worker/lib/db';
import { getSetting, sealSecret, setSetting } from '../src/worker/lib/settings';
import { emailFromClaims, newFlow, openFlow, safeNext, sealFlow } from '../src/worker/integrations/google-sign-in/service';

const BASE = 'https://podkit.test';
const CLIENT = '1234-abc.apps.googleusercontent.com';
const SESSION = 'admin-session-token';
const realFetch = globalThis.fetch;

const b64 = (v: unknown) => toB64Url(new TextEncoder().encode(JSON.stringify(v)));
const claimsFor = (nonce: string, over: Record<string, unknown> = {}) => ({
  iss: 'https://accounts.google.com', aud: CLIENT, exp: Math.floor(Date.now() / 1000) + 3600, nonce,
  email: 'Dan@Example.org', email_verified: true, hd: 'example.org', ...over,
});

let tokenRequests: URLSearchParams[] = [];
/** Google's token endpoint, answering with these claims. */
function google(claims: Record<string, unknown> | null) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe('https://oauth2.googleapis.com/token');
    tokenRequests.push(new URLSearchParams(init?.body as URLSearchParams));
    return claims ? Response.json({ id_token: `${b64({ alg: 'RS256' })}.${b64(claims)}.sig` }) : Response.json({ error: 'invalid_grant' }, { status: 400 });
  }) as typeof fetch;
}

const get = (path: string, cookie = '') => exports.default.fetch(`${BASE}${path}`, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
const flowCookie = (res: Response) => /pk_google_flow=[^;]*/.exec(res.headers.get('Set-Cookie') ?? '')?.[0] ?? '';

async function start(next?: string) {
  const res = await get(`/admin/auth/google/start${next === undefined ? '' : `?next=${encodeURIComponent(next)}`}`);
  const url = new URL(res.headers.get('Location')!, BASE);
  return { res, url, cookie: flowCookie(res), state: url.searchParams.get('state')!, nonce: url.searchParams.get('nonce')! };
}

const turnOn = async (over: Record<string, unknown> = {}) =>
  setSetting(env.DB, 'google_sign_in', { enabled: true, client_id: CLIENT, client_secret_enc: await sealSecret(env, 'shh'), ...over });
const sessionsOf = async (name: string) =>
  (await first<{ n: number }>(env.DB, 'SELECT COUNT(*) n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.username = ?', name))!.n;

beforeAll(async () => {
  const add = (name: string, email: string, role: string, active = 1) =>
    run(env.DB, 'INSERT INTO users (username, email, role, is_active) VALUES (?, ?, ?, ?)', name, email, role, active);
  const boss = await add('boss', 'boss@example.org', 'admin');
  await add('dan', 'dan@example.org', 'editor');
  await add('gone', 'gone@example.org', 'editor', 0);
  await run(env.DB, 'INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', await sha256Hex(SESSION), Number(boss.meta.last_row_id), '2099-01-01T00:00:00Z');
});
beforeEach(async () => {
  tokenRequests = [];
  await turnOn();
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('Google sign-in flow', () => {
  it('sends the browser to Google with state, nonce and PKCE, and an HttpOnly cookie', async () => {
    const { res, url } = await start();
    expect(res.status).toBe(302);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: CLIENT, response_type: 'code', scope: 'openid email', code_challenge_method: 'S256', redirect_uri: `${BASE}/admin/auth/google/callback`,
    });
    const set = res.headers.get('Set-Cookie')!;
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/admin/auth/google']) expect(set).toContain(flag);
    expect(set).not.toContain(url.searchParams.get('state')!);
  });

  it('signs in an existing user, ignoring case, and returns to the page asked for', async () => {
    const f = await start('/admin/episodes?tab=drafts');
    google(claimsFor(f.nonce));
    const before = await sessionsOf('dan');
    const res = await get(`/admin/auth/google/callback?code=abc&state=${f.state}`, f.cookie);
    expect(res.headers.get('Location')).toBe('/admin/episodes?tab=drafts');
    expect(await sessionsOf('dan')).toBe(before + 1);
    const session = /pk_session=[^;]*/.exec(res.headers.get('Set-Cookie')!)![0];
    expect(await (await get('/api/auth/me', session)).json()).toMatchObject({ user: { username: 'dan', role: 'editor' } });

    const sent = tokenRequests[0];
    expect(sent.get('client_secret')).toBe('shh');
    const challenge = toB64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sent.get('code_verifier')!)));
    expect(challenge).toBe(f.url.searchParams.get('code_challenge'));
  });

  it.each([
    ['someone who isn’t a user', { email: 'stranger@example.org' }, 'no_account'],
    ['a deactivated user', { email: 'gone@example.org' }, 'inactive'],
    ['an unverified address', { email_verified: false }, 'failed'],
    ['an address Google doesn’t host', { hd: undefined }, 'failed'],
    ['another app’s token', { aud: 'other.apps.googleusercontent.com' }, 'failed'],
    ['a replayed token', { nonce: 'old' }, 'failed'],
  ])('refuses %s', async (_name, over, code) => {
    const f = await start();
    google(claimsFor(f.nonce, over));
    const count = () => first<{ s: number; u: number }>(env.DB, 'SELECT (SELECT COUNT(*) FROM sessions) s, (SELECT COUNT(*) FROM users) u');
    const before = await count();
    const res = await get(`/admin/auth/google/callback?code=abc&state=${f.state}`, f.cookie);
    expect(res.headers.get('Location')).toBe(`/admin/login?google=${code}`);
    expect(res.headers.get('Set-Cookie')).not.toContain('pk_session');
    expect(await count()).toEqual(before);
  });

  it('refuses a callback this browser didn’t start, without calling Google', async () => {
    const mine = await start();
    const other = await start();
    google(claimsFor(mine.nonce));
    for (const [state, cookie] of [[mine.state, ''], [other.state, mine.cookie], ['', mine.cookie], [mine.state, 'pk_google_flow=junk']]) {
      const res = await get(`/admin/auth/google/callback?code=abc&state=${state}`, cookie);
      expect(res.headers.get('Location')).toBe('/admin/login?google=expired');
    }
    expect(tokenRequests).toHaveLength(0);
  });

  it('handles cancelling, and Google refusing the code', async () => {
    const f = await start();
    google(null);
    const cancelled = await get(`/admin/auth/google/callback?error=access_denied&state=${f.state}`, f.cookie);
    expect(cancelled.headers.get('Location')).toBe('/admin/login?google=cancelled');
    const refused = await get(`/admin/auth/google/callback?code=abc&state=${f.state}`, f.cookie);
    expect(refused.headers.get('Location')).toBe('/admin/login?google=failed');
    const log = await all<{ data: string }>(env.DB, `SELECT data FROM events WHERE message = 'Google sign-in failed'`);
    expect(log.at(-1)!.data).toContain('invalid_grant');
  });

  it('does nothing while it is off', async () => {
    const f = await start();
    google(claimsFor(f.nonce));
    await turnOn({ enabled: false });
    expect((await get('/admin/auth/google/start')).headers.get('Location')).toBe('/admin/login?google=off');
    expect((await get(`/admin/auth/google/callback?code=abc&state=${f.state}`, f.cookie)).headers.get('Location')).toBe('/admin/login?google=off');
    expect(tokenRequests).toHaveLength(0);
    expect(await (await get('/api/auth/me')).json()).toMatchObject({ google_sign_in: false });
  });
});

describe('Google sign-in helpers', () => {
  it('only returns to console pages on this site', () => {
    for (const ok of ['/admin', '/admin/episodes', '/admin?x=1']) expect(safeNext(ok)).toBe(ok);
    for (const bad of [undefined, '', 'https://evil.example', '//evil.example', '/admin\\..\\x', '/adminx', '/admin/../../x', '/admin/%2e%2e/x', '/admin/login', '/admin/auth/google/start', '/podcast']) {
      expect(safeNext(bad), String(bad)).toBe('/admin');
    }
  });

  it('expires a sign-in after ten minutes', async () => {
    const flow = newFlow('/admin');
    const cookie = await sealFlow(env, flow);
    expect(await openFlow(env, cookie, flow.state)).toEqual(flow);
    expect(await openFlow(env, cookie, flow.state, Date.now() + 11 * 60_000)).toBeNull();
  });

  it('accepts Gmail addresses without a Workspace domain, and rejects expired or foreign tokens', () => {
    expect(emailFromClaims(claimsFor('n', { email: 'me@gmail.com', hd: undefined }), CLIENT, 'n')).toBe('me@gmail.com');
    expect(() => emailFromClaims(claimsFor('n', { exp: 1 }), CLIENT, 'n')).toThrow('expired');
    expect(() => emailFromClaims(claimsFor('n', { iss: 'https://evil.example' }), CLIENT, 'n')).toThrow('issuer');
  });
});

describe('Google sign-in settings', () => {
  const put = (json: unknown, headers: Record<string, string> = { Cookie: `pk_session=${SESSION}` }) =>
    exports.default.fetch(`${BASE}/api/google-sign-in`, {
      method: 'PUT', body: JSON.stringify(json), headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', ...headers },
    });

  it('stores the secret encrypted, never returns it, and needs one before turning on', async () => {
    await setSetting(env.DB, 'google_sign_in', {});
    expect((await put({ enabled: true, client_id: CLIENT })).status).toBe(400);
    expect((await put({ enabled: false, client_id: 'nonsense' })).status).toBe(400);
    const res = await put({ enabled: true, client_id: CLIENT, client_secret: 'GOCSPX-very-secret' });
    const text = await res.text();
    expect(text).not.toContain('very-secret');
    expect(JSON.parse(text)).toEqual({ enabled: true, client_id: CLIENT, has_secret: true, redirect_uri: `${BASE}/admin/auth/google/callback` });
    expect(JSON.stringify(await getSetting(env.DB, 'google_sign_in', {}))).not.toContain('very-secret');
    expect(await (await get('/api/auth/me')).json()).toMatchObject({ google_sign_in: true });
    // A blank secret keeps the saved one; a different client ID needs its own.
    expect(await (await put({ enabled: true, client_id: CLIENT })).json()).toMatchObject({ has_secret: true });
    expect((await put({ enabled: true, client_id: `9-${CLIENT}` })).status).toBe(400);
  });

  it('is only for admins signed in to the console', async () => {
    expect((await put({ enabled: false }, {})).status).toBe(401);
    const add = async (table: 'sessions' | 'token', who: string, raw: string) => {
      const id = (await first<{ id: number }>(env.DB, 'SELECT id FROM users WHERE username = ?', who))!.id;
      if (table === 'sessions') await run(env.DB, 'INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', await sha256Hex(raw), id, '2099-01-01T00:00:00Z');
      else await run(env.DB, 'INSERT INTO api_tokens (user_id, name, token_hash, token_prefix) VALUES (?, ?, ?, ?)', id, 't', await sha256Hex(raw), 'pk_goog');
    };
    await add('sessions', 'dan', 'dan-session');
    await add('token', 'boss', 'pk_googletest');
    expect((await put({ enabled: false }, { Cookie: 'pk_session=dan-session' })).status).toBe(403);
    expect((await put({ enabled: false }, { Authorization: 'Bearer pk_googletest' })).status).toBe(403);
  });
});
