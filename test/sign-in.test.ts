import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { SignJWT, decodeJwt, decodeProtectedHeader, exportJWK, exportPKCS8, generateKeyPair, type CryptoKey } from 'jose';
import worker from '../src/worker/index';
import { hashPassword, sha256Hex, toB64Url } from '../src/worker/lib/crypto';
import { all, first, run } from '../src/worker/lib/db';
import { getSetting, sealSecret, setSetting } from '../src/worker/lib/settings';
import { newFlow, openFlow, safeNext, sealFlow } from '../src/worker/sign-in/providers';

const BASE = 'https://podkit.test';
const CLIENT = '1234-abc.apps.googleusercontent.com';
const SERVICES = 'com.example.podkit.signin';
const PASSWORD = 'correct horse battery';
const realFetch = globalThis.fetch;

type Mail = { to: string; subject: string; text: string; html: string; from: { email: string } };
let mails: Mail[] = [];
let mailError: Error | null = null;
const EMAIL = { send: async (m: Mail) => { if (mailError) throw mailError; mails.push(m); return { messageId: 'x' }; } } as unknown as SendEmail;

let keys: { good: CryptoKey; bad: CryptoKey; jwk: object; applePem: string };
let tokenRequests: { url: string; form: URLSearchParams }[] = [];
let withEmail = true;

/** A browser: keeps cookies, sends requests as the console would. */
function browser(ip = '192.0.2.1') {
  const jar = new Map<string, string>();
  const send = async (path: string, init: { method?: string; json?: unknown; headers?: Record<string, string>; body?: BodyInit } = {}) => {
    const headers: Record<string, string> = { 'CF-Connecting-IP': ip, 'Sec-Fetch-Site': 'same-origin', ...init.headers };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (init.json !== undefined) headers['Content-Type'] = 'application/json';
    const ctx = createExecutionContext();
    const req = new Request(`${BASE}${path}`, { method: init.method ?? (init.json === undefined ? 'GET' : 'POST'), headers, body: init.json === undefined ? init.body : JSON.stringify(init.json), redirect: 'manual' });
    const res = await worker.fetch!(req as never, { ...env, ...(withEmail ? { EMAIL } : {}) }, ctx);
    await waitOnExecutionContext(ctx);
    for (const c of res.headers.getSetCookie()) {
      const [, k, v] = /^([^=]+)=([^;]*)/.exec(c)!;
      if (!v || /Max-Age=0/i.test(c)) jar.delete(k);
      else jar.set(k, v);
    }
    return res;
  };
  const me = async () => ((await (await send('/api/auth/me')).json()) as { user: { username: string; role: string; email: string } | null }).user;
  return { send, jar, me };
}
type Browser = ReturnType<typeof browser>;
const where = (r: Response) => r.headers.get('Location')!;
const problem = (r: Response) => new URL(where(r), BASE).searchParams.get('problem');

/** Have the provider answer with these claims, signed. */
function answer(provider: 'google' | 'apple', claims: Record<string, unknown> | null, key: 'good' | 'bad' = 'good') {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/\/certs$|\/auth\/keys$/.test(url)) return Response.json({ keys: [keys.jwk] });
    expect(url).toBe(provider === 'google' ? 'https://oauth2.googleapis.com/token' : 'https://appleid.apple.com/auth/token');
    tokenRequests.push({ url, form: new URLSearchParams(init?.body as URLSearchParams) });
    if (!claims) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    const jwt = new SignJWT({
      iss: provider === 'google' ? 'https://accounts.google.com' : 'https://appleid.apple.com', aud: provider === 'google' ? CLIENT : SERVICES,
      exp: Math.floor(Date.now() / 1000) + 3600, email_verified: true, ...claims,
    });
    return Response.json({ id_token: await jwt.setProtectedHeader({ alg: 'RS256', kid: 'k1' }).sign(keys[key]) });
  }) as typeof fetch;
}

/** A whole trip to a provider and back. */
async function trip(b: Browser, provider: 'google' | 'apple', query: string, claims: Record<string, unknown> | null, key: 'good' | 'bad' = 'good') {
  const start = await b.send(`/admin/auth/${provider}/start${query}`);
  const url = new URL(where(start), BASE);
  if (url.origin === BASE) return start;
  answer(provider, claims && { nonce: url.searchParams.get('nonce'), ...claims }, key);
  const state = url.searchParams.get('state')!;
  if (provider === 'google') return b.send(`/admin/auth/google/callback?code=abc&state=${state}`);
  // Apple's cross-site POST carries no cookies.
  const posted = await browser().send('/admin/auth/apple/callback', { method: 'POST', body: new URLSearchParams({ code: 'abc', state }), headers: { Origin: 'https://appleid.apple.com', 'Sec-Fetch-Site': 'cross-site' } });
  expect(posted.status).toBe(303);
  return b.send(where(posted));
}

const g = (email: string, over: Record<string, unknown> = {}) => ({ sub: `g-${email}`, email, hd: 'example.org', ...over });
const a = (email: string, over: Record<string, unknown> = {}) => ({ sub: `a-${email}`, email, ...over });

let ids: Record<string, number> = {};
const uid = (n: string) => ids[n];
const login = async (name: string, ip?: string) => {
  const b = browser(ip);
  expect((await b.send('/api/auth/login', { json: { email: `${name}@example.org`, password: PASSWORD } })).status).toBe(200);
  return b;
};
const age = (name: string) => run(env.DB, `UPDATE sessions SET auth_at = '2020-01-01T00:00:00Z', created_at = '2020-01-01T00:00:00Z' WHERE user_id = ?`, uid(name));
const events = async () => (await all<{ message: string }>(env.DB, 'SELECT message FROM events ORDER BY id')).map((e) => e.message);
const codeIn = (m: Mail) => /\b(\d{3} \d{3})\b/.exec(m.text)![1];
const linkIn = (m: Mail) => /#([\w-]+)/.exec(m.text)![1];

beforeAll(async () => {
  const rsa = await generateKeyPair('RS256', { extractable: true });
  const other = await generateKeyPair('RS256');
  const ec = await generateKeyPair('ES256', { extractable: true });
  keys = { good: rsa.privateKey, bad: other.privateKey, jwk: { ...(await exportJWK(rsa.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }, applePem: await exportPKCS8(ec.privateKey) };
});

beforeEach(async () => {
  tokenRequests = [];
  mails = [];
  mailError = null;
  withEmail = true;
  for (const t of ['users', 'events', 'login_attempts', 'login_codes', 'settings']) await run(env.DB, `DELETE FROM ${t}`);
  const hash = await hashPassword(PASSWORD);
  ids = {};
  for (const [name, role, active] of [['boss', 'admin', 1], ['dan', 'editor', 1], ['gone', 'editor', 0]] as const) {
    const r = await run(env.DB, 'INSERT INTO users (username, email, role, is_active, password_hash) VALUES (?, ?, ?, ?, ?)', name, `${name}@example.org`, role, active, hash);
    ids[name] = Number(r.meta.last_row_id);
  }
  await setSetting(env.DB, 'google_sign_in', { enabled: true, client_id: CLIENT, client_secret_enc: await sealSecret(env, 'shh') });
  await setSetting(env.DB, 'apple_sign_in', { enabled: true, services_id: SERVICES, team_id: 'TEAM123456', key_id: 'KEY1234567', private_key_enc: await sealSecret(env, keys.applePem) });
  await setSetting(env.DB, 'email_sign_in', { enabled: true, from: 'show@example.org' });
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('Google', () => {
  it('sends the browser there with state, nonce and PKCE, and an HttpOnly cookie', async () => {
    const res = await browser().send('/admin/auth/google/start');
    const url = new URL(where(res));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: CLIENT, response_type: 'code', scope: 'openid email', code_challenge_method: 'S256', redirect_uri: `${BASE}/admin/auth/google/callback` });
    const set = res.headers.get('Set-Cookie')!;
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/admin/auth/google']) expect(set).toContain(flag);
    expect(set).not.toContain(url.searchParams.get('state')!);
  });

  it('matches by email once, ignoring case, then by account ID', async () => {
    const b = browser();
    const res = await trip(b, 'google', `?next=${encodeURIComponent('/admin/episodes?tab=drafts')}`, g('Dan@Example.org', { sub: 'dan-1' }));
    expect(where(res)).toBe('/admin/episodes?tab=drafts');
    expect(await b.me()).toMatchObject({ username: 'dan', role: 'editor' });
    expect(mails.map((m) => [m.to, m.subject])).toEqual([['dan@example.org', 'Google can now sign you in']]);
    const sent = tokenRequests[0].form;
    expect(sent.get('client_secret')).toBe('shh');
    expect(sent.get('code_verifier')!.length).toBeGreaterThan(42);

    // The Google account's address changes: still dan. Someone new with dan's old address: refused.
    const later = browser();
    await trip(later, 'google', '', g('daniel@new.example', { sub: 'dan-1', hd: undefined }));
    expect((await later.me())!.username).toBe('dan');
    const recycled = browser();
    expect(problem(await trip(recycled, 'google', '', g('dan@example.org', { sub: 'somebody-else' })))).toBe('other_account');
    expect(await recycled.me()).toBeNull();
  });

  it.each([
    ['a stranger', { email: 'stranger@example.org' }, 'no_account'],
    ['a deactivated user', { email: 'gone@example.org' }, 'inactive'],
    ['an unverified address', { email_verified: false }, 'not_connected'],
    ['an address Google doesn’t host', { hd: undefined }, 'not_connected'],
    ['another app’s token', { aud: 'other.apps.googleusercontent.com' }, 'failed'],
    ['another issuer', { iss: 'https://evil.example' }, 'failed'],
    ['a replayed token', { nonce: 'old' }, 'failed'],
    ['an expired token', { exp: 1000 }, 'failed'],
  ])('refuses %s', async (_n, over, code) => {
    const b = browser();
    expect(problem(await trip(b, 'google', '', g('dan@example.org', over)))).toBe(code);
    expect(b.jar.has('pk_session')).toBe(false);
    expect((await first<{ n: number }>(env.DB, 'SELECT (SELECT COUNT(*) FROM sessions) + (SELECT COUNT(*) FROM user_identities) n'))!.n).toBe(0);
  });

  it('refuses a token Google didn’t sign', async () => {
    expect(problem(await trip(browser(), 'google', '', g('dan@example.org'), 'bad'))).toBe('failed');
  });

  it('treats gmail.com and googlemail.com as the same mailbox', async () => {
    await run(env.DB, `UPDATE users SET email = 'dan@gmail.com' WHERE id = ?`, uid('dan'));
    const b = browser();
    await trip(b, 'google', '', g('dan@googlemail.com', { hd: undefined }));
    expect((await b.me())?.username).toBe('dan');
  });

  it('refuses a callback this browser didn’t start, without calling Google', async () => {
    const mine = browser();
    const state = new URL(where(await mine.send('/admin/auth/google/start'))).searchParams.get('state');
    answer('google', g('dan@example.org'));
    expect(problem(await browser().send(`/admin/auth/google/callback?code=abc&state=${state}`))).toBe('expired');
    expect(problem(await mine.send('/admin/auth/google/callback?code=abc&state=wrong'))).toBe('expired');
    // One attempt per start.
    expect(problem(await mine.send(`/admin/auth/google/callback?code=abc&state=${state}`))).toBe('expired');
    expect(tokenRequests).toHaveLength(0);
  });

  it('handles cancelling, a refused code, and being off', async () => {
    const b = browser();
    const state = new URL(where(await b.send('/admin/auth/google/start'))).searchParams.get('state');
    expect(problem(await b.send(`/admin/auth/google/callback?error=access_denied&state=${state}`))).toBe('cancelled');
    expect(problem(await trip(b, 'google', '', null))).toBe('failed');
    await setSetting(env.DB, 'google_sign_in', {});
    expect(problem(await b.send('/admin/auth/google/start'))).toBe('off');
    expect(await (await b.send('/api/auth/me')).json()).toMatchObject({ sign_in: { google: false, apple: true, email: true, password: true } });
  });
});

describe('Apple', () => {
  it('signs in an iCloud address, with a client secret signed by the team’s key', async () => {
    await run(env.DB, `UPDATE users SET email = 'dan@icloud.com' WHERE id = ?`, uid('dan'));
    const b = browser();
    expect(where(await trip(b, 'apple', '?next=/admin/show', a('dan@icloud.com', { email_verified: 'true' })))).toBe('/admin/show');
    expect((await b.me())!.username).toBe('dan');
    const secret = tokenRequests[0].form.get('client_secret')!;
    expect(decodeProtectedHeader(secret)).toMatchObject({ alg: 'ES256', kid: 'KEY1234567' });
    expect(decodeJwt(secret)).toMatchObject({ iss: 'TEAM123456', sub: SERVICES, aud: 'https://appleid.apple.com' });
  });

  it('doesn’t match Hide My Email or other providers’ addresses', async () => {
    expect(problem(await trip(browser(), 'apple', '', a('x@privaterelay.appleid.com')))).toBe('not_connected');
    expect(problem(await trip(browser(), 'apple', '', a('dan@example.org')))).toBe('not_connected');
    expect(problem(await trip(browser(), 'apple', '', { sub: 'no-email' }))).toBe('not_connected');
  });
});

describe('emailed codes', () => {
  const ask = async (b: Browser, email = 'dan@example.org') => (await (await b.send('/api/auth/email/start', { json: { email, next: '/admin/show' } })).json()) as { id: string };

  it('signs in with the code, once', async () => {
    const b = browser();
    const { id } = await ask(b, 'DAN@example.org');
    expect(mails[0]).toMatchObject({ to: 'dan@example.org', from: { email: 'show@example.org' } });
    const code = codeIn(mails[0]);
    expect(await (await b.send('/api/auth/email/verify', { json: { id, code } })).json()).toEqual({ ok: true, next: '/admin/show' });
    expect((await b.me())!.username).toBe('dan');
    expect((await browser().send('/api/auth/email/verify', { json: { id, code } })).status).toBe(400);
    expect((await browser().send('/api/auth/email/verify', { json: { token: linkIn(mails[0]) } })).status).toBe(400);
    expect(JSON.stringify(await all(env.DB, 'SELECT * FROM login_codes'))).not.toContain(code.replace(' ', ''));
  });

  it('signs in with the link, once', async () => {
    await ask(browser());
    const b = browser();
    expect((await b.send('/api/auth/email/verify', { json: { token: linkIn(mails[0]) } })).status).toBe(200);
    expect((await b.me())!.username).toBe('dan');
    expect((await browser().send('/api/auth/email/verify', { json: { token: linkIn(mails[0]) } })).status).toBe(400);
  });

  it('answers the same for strangers and deactivated users, and sends nothing', async () => {
    const known = await browser().send('/api/auth/email/start', { json: { email: 'dan@example.org' } });
    mails = [];
    for (const email of ['stranger@example.org', 'gone@example.org']) {
      const r = await browser().send('/api/auth/email/start', { json: { email } });
      expect(r.status).toBe(known.status);
      expect(Object.keys((await r.json()) as object)).toEqual(['id', 'minutes']);
    }
    expect(mails).toEqual([]);
  });

  it('allows five guesses, and only from the browser that asked', async () => {
    const victim = browser();
    const { id } = await ask(victim);
    const code = codeIn(mails[0]);
    const attacker = browser('203.0.113.9');
    const theirs = await ask(attacker);
    expect((await attacker.send('/api/auth/email/verify', { json: { id: theirs.id, code } })).status).toBe(codeIn(mails[1]) === code ? 200 : 400);
    expect((await victim.send('/api/auth/email/verify', { json: { id, code } })).status).toBe(200);

    const again = await ask(victim);
    const right = codeIn(mails[2]);
    const wrong = right === '000 000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect((await victim.send('/api/auth/email/verify', { json: { id: again.id, code: wrong } })).status).toBe(400);
    expect((await victim.send('/api/auth/email/verify', { json: { id: again.id, code: right } })).status).toBe(400);
  });

  it('limits emails to one address, and expires them', async () => {
    const b = browser();
    const { id } = await ask(b);
    await run(env.DB, `UPDATE login_codes SET expires_at = '2020-01-01T00:00:00Z'`);
    expect((await b.send('/api/auth/email/verify', { json: { id, code: codeIn(mails[0]) } })).status).toBe(400);
    for (let i = 0; i < 4; i++) expect((await browser(`198.51.100.${i}`).send('/api/auth/email/start', { json: { email: 'dan@example.org' } })).status).toBe(200);
    expect((await browser('198.51.100.9').send('/api/auth/email/start', { json: { email: 'dan@example.org' } })).status).toBe(429);
    expect(mails).toHaveLength(5);
  });

  it('is off without the binding', async () => {
    withEmail = false;
    expect((await browser().send('/api/auth/email/start', { json: { email: 'dan@example.org' } })).status).toBe(400);
  });
});

describe('changing how you sign in', () => {
  it('a stolen API token can’t change the email or account (PR #1 review)', async () => {
    await run(env.DB, 'INSERT INTO api_tokens (user_id, name, token_hash, token_prefix) VALUES (?, ?, ?, ?)', uid('boss'), 't', await sha256Hex('pk_stolen'), 'pk_stol');
    const as = (path: string, method: string, json: unknown = {}) => browser().send(path, { method, json, headers: { Authorization: 'Bearer pk_stolen' } });
    for (const [path, method, json] of [
      ['/api/auth/profile', 'PATCH', { email: 'attacker@gmail.com' }],
      ['/api/auth/email-change', 'POST', { email: 'attacker@gmail.com' }],
      ['/api/auth/password', 'POST', { new_password: 'attacker password' }],
      ['/api/auth/identities/google', 'DELETE', {}],
      ['/api/auth/confirm/email', 'POST', {}],
      ['/api/sign-in/google', 'PUT', { enabled: false }],
    ] as const) expect((await as(path, method, json)).status, path).toBe(403);
    expect(problem(await trip(browser(), 'google', '', g('attacker@gmail.com')))).toBe('no_account');
  });

  it('an open session isn’t enough: it asks for proof, then accepts a password or a code', async () => {
    const b = await login('dan');
    await age('dan');
    const change = () => b.send('/api/auth/email-change', { json: { email: 'daniel@example.org' } });
    const refused = await change();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'confirm_identity' });
    expect(problem(await b.send('/admin/auth/google/start?intent=connect'))).toBe('confirm');
    // Signing out other devices must not count as proof.
    await b.send('/api/auth/sessions/revoke-others', { json: {} });
    expect((await change()).status).toBe(403);

    expect((await b.send('/api/auth/confirm/password', { json: { password: 'wrong' } })).status).toBe(400);
    expect((await b.send('/api/auth/confirm/password', { json: { password: PASSWORD } })).status).toBe(200);
    expect((await change()).status).toBe(200);

    await age('dan');
    const { id } = (await (await b.send('/api/auth/confirm/email', { json: {} })).json()) as { id: string };
    const code = codeIn(mails.at(-1)!);
    // A confirmation code can't be used to sign in.
    expect((await browser().send('/api/auth/email/verify', { json: { id, code } })).status).toBe(400);
    expect((await b.send('/api/auth/confirm/code', { json: { id, code } })).status).toBe(200);
    expect((await change()).status).toBe(200);
  });

  it('changes the email only once the new address is proven, and tells the old one', async () => {
    const b = await login('dan');
    expect((await b.send('/api/auth/email-change', { json: { email: 'boss@example.org' } })).status).toBe(409);
    const { id } = (await (await b.send('/api/auth/email-change', { json: { email: 'daniel@example.org' } })).json()) as { id: string };
    expect((await b.me())!.email).toBe('dan@example.org');
    expect(mails.at(-1)!.to).toBe('daniel@example.org');
    expect((await (await login('boss')).send('/api/auth/email-change/verify', { json: { id, code: codeIn(mails.at(-1)!) } })).status).toBe(400);
  });

  it('completes an email change', async () => {
    const b = await login('dan');
    const { id } = (await (await b.send('/api/auth/email-change', { json: { email: 'daniel@example.org' } })).json()) as { id: string };
    expect((await b.send('/api/auth/email-change/verify', { json: { id, code: codeIn(mails.at(-1)!) } })).status).toBe(200);
    expect((await b.me())!.email).toBe('daniel@example.org');
    expect(mails.at(-1)).toMatchObject({ to: 'dan@example.org', subject: 'Your PodKit email address was changed' });
    expect(await events()).toContain('dan changed their email address');
  });

  it('connects any account by hand, but never someone else’s', async () => {
    const b = await login('dan');
    expect(where(await trip(b, 'apple', '?intent=connect&next=/admin/account', a('x@privaterelay.appleid.com')))).toBe('/admin/account');
    const fresh = browser();
    await trip(fresh, 'apple', '', a('x@privaterelay.appleid.com'));
    expect((await fresh.me())!.username).toBe('dan');
    const boss = await login('boss');
    expect(problem(await trip(boss, 'apple', '?intent=connect', a('x@privaterelay.appleid.com')))).toBe('in_use');
    // Another site can't start it.
    expect(where(await b.send('/admin/auth/google/start?intent=connect', { headers: { 'Sec-Fetch-Site': 'cross-site' } }))).toBe('/admin/account');
    // Someone else signing in during the trip doesn't get the account.
    const url = new URL(where(await b.send('/admin/auth/google/start?intent=connect')));
    b.jar.set('pk_session', boss.jar.get('pk_session')!);
    answer('google', g('dan@example.org', { nonce: url.searchParams.get('nonce') }));
    expect(problem(await b.send(`/admin/auth/google/callback?code=abc&state=${url.searchParams.get('state')}`))).toBe('expired');
  });

  it('confirms with a connected account, not just any', async () => {
    const b = browser();
    await trip(b, 'google', '', g('dan@example.org'));
    await age('dan');
    expect(problem(await trip(b, 'google', '?intent=confirm', g('boss@example.org')))).toBe('other_account');
    expect((await b.send('/api/auth/identities/google', { method: 'DELETE' })).status).toBe(403);
    await trip(b, 'google', '?intent=confirm', g('dan@example.org'));
    expect((await b.send('/api/auth/identities/google', { method: 'DELETE' })).status).toBe(200);
  });

  it('won’t disconnect the only way in', async () => {
    const b = browser();
    await trip(b, 'google', '', g('dan@example.org'));
    await setSetting(env.DB, 'email_sign_in', {});
    await run(env.DB, 'UPDATE users SET password_hash = NULL WHERE id = ?', uid('dan'));
    expect((await b.send('/api/auth/identities/google', { method: 'DELETE' })).status).toBe(400);
  });

  it('lists devices and signs one out, only your own', async () => {
    const b = await login('dan');
    const other = await login('dan', '192.0.2.77');
    const boss = await login('boss');
    const { sessions } = (await (await b.send('/api/auth/account')).json()) as { sessions: { id: string; current: boolean }[] };
    expect(sessions).toHaveLength(2);
    const target = sessions.find((s) => !s.current)!;
    expect((await boss.send(`/api/auth/sessions/${target.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await b.send(`/api/auth/sessions/${target.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(await other.me()).toBeNull();
    expect(await b.me()).not.toBeNull();
  });
});

describe('invites', () => {
  const invite = async (boss: Browser, email = 'new@example.org') =>
    (await (await boss.send('/api/users', { json: { username: 'newbie', email, role: 'editor' } })).json()) as { user: { id: number }; link: { url: string; emailed: boolean } };
  const tokenOf = (url: string) => url.split('/').pop()!;

  it('are emailed, and can be accepted with any Google account, once', async () => {
    const { link } = await invite(await login('boss'));
    expect(link.emailed).toBe(true);
    expect(mails.at(-1)!.text).toContain(link.url);
    const b = browser();
    expect(where(await trip(b, 'google', `?intent=invite&invite=${tokenOf(link.url)}`, g('personal@outlook.example', { hd: undefined })))).toBe('/admin');
    expect((await b.me())!.username).toBe('newbie');
    expect(problem(await trip(browser(), 'google', `?intent=invite&invite=${tokenOf(link.url)}`, g('thief@gmail.com')))).toBe('link_used');
  });

  it('can’t take over an account connected to someone else', async () => {
    await trip(browser(), 'google', '', g('dan@example.org'));
    const { link } = await invite(await login('boss'));
    expect(problem(await trip(browser(), 'google', `?intent=invite&invite=${tokenOf(link.url)}`, g('dan@example.org')))).toBe('in_use');
    expect((await browser().send(`/api/auth/password/${tokenOf(link.url)}/accept`, { json: {} })).status).toBe(200);
  });

  it('still work by hand when email is off, but then need another way in', async () => {
    withEmail = false;
    const { link } = await invite(await login('boss'));
    expect(link.emailed).toBe(false);
    expect((await browser().send(`/api/auth/password/${tokenOf(link.url)}/accept`, { json: {} })).status).toBe(400);
    expect((await browser().send(`/api/auth/password/${tokenOf(link.url)}`, { json: { password: 'a new password' } })).status).toBe(200);
  });

  it('an admin changing someone’s email removes the old owner’s ways in', async () => {
    const dan = browser();
    await trip(dan, 'google', '', g('dan@example.org'));
    const boss = await login('boss');
    expect((await boss.send(`/api/users/${uid('boss')}`, { method: 'PATCH', json: { email: 'b2@example.org' } })).status).toBe(400);
    expect((await boss.send(`/api/users/${uid('dan')}`, { method: 'PATCH', json: { email: 'successor@example.org' } })).status).toBe(200);
    expect(await dan.me()).toBeNull();
    expect(problem(await trip(browser(), 'google', '', g('dan@example.org')))).toBe('no_account');
  });
});

describe('settings, and turning passwords off', () => {
  const put = (b: Browser, m: string, json: unknown) => b.send(`/api/sign-in/${m}`, { method: 'PUT', json });

  it('are only for admins, and never return secrets', async () => {
    expect((await browser().send('/api/sign-in')).status).toBe(401);
    expect((await (await login('dan')).send('/api/sign-in')).status).toBe(403);
    const boss = await login('boss');
    await setSetting(env.DB, 'google_sign_in', {});
    expect((await put(boss, 'google', { enabled: true, client_id: CLIENT })).status).toBe(400);
    expect((await put(boss, 'google', { client_id: 'nonsense' })).status).toBe(400);
    const text = await (await put(boss, 'google', { enabled: true, client_id: CLIENT, client_secret: 'GOCSPX-very-secret' })).text();
    expect(text).not.toContain('very-secret');
    expect(JSON.stringify(await getSetting(env.DB, 'google_sign_in', {}))).not.toContain('very-secret');
    // A blank secret keeps the saved one; a different client ID needs its own.
    expect((await put(boss, 'google', { enabled: true, client_id: CLIENT })).status).toBe(200);
    expect((await put(boss, 'google', { enabled: true, client_id: `9-${CLIENT}` })).status).toBe(400);
  });

  it('check the Apple key and the email sender before saving', async () => {
    const boss = await login('boss');
    const apple = { enabled: true, services_id: SERVICES, team_id: 'team123456', key_id: 'NEWKEY1234' };
    expect((await put(boss, 'apple', { ...apple, private_key: 'nope' })).status).toBe(400);
    expect((await put(boss, 'apple', apple)).status).toBe(400);
    const ok = await put(boss, 'apple', { ...apple, private_key: keys.applePem });
    expect(ok.status).toBe(200);
    expect(await ok.text()).not.toContain('PRIVATE KEY');

    mailError = new Error('E_SENDER_DOMAIN_NOT_AVAILABLE');
    const bad = await put(boss, 'email', { enabled: true, from: 'nobody@elsewhere.example' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('E_SENDER_DOMAIN_NOT_AVAILABLE');
    expect(await getSetting(env.DB, 'email_sign_in', {})).toMatchObject({ from: 'show@example.org' });
  });

  it('only turn passwords off for an admin who got in another way, and keep one way on', async () => {
    const byPassword = await login('boss');
    expect((await put(byPassword, 'password', { off: true })).status).toBe(400);
    const boss = browser();
    await trip(boss, 'google', '', g('boss@example.org'));
    expect((await put(boss, 'password', { off: true })).status).toBe(200);

    expect((await browser().send('/api/auth/login', { json: { email: 'dan@example.org', password: PASSWORD } })).status).toBe(403);
    expect((await boss.send(`/api/users/${uid('dan')}`, { method: 'PATCH', json: { password: 'a new password' } })).status).toBe(400);
    expect((await put(boss, 'apple', { enabled: false })).status).toBe(200);
    expect((await put(boss, 'email', { enabled: false })).status).toBe(200);
    expect((await put(boss, 'google', { enabled: false })).status).toBe(400);
  });

  it('let the SECRET_KEY holder back in', async () => {
    await setSetting(env.DB, 'password_sign_in', { off: true });
    const b = browser();
    const recover = (secret_key: string, email = 'boss@example.org') => b.send('/api/auth/recover', { json: { secret_key, email } });
    expect((await recover('guess')).status).toBe(403);
    expect((await recover(env.SECRET_KEY, 'dan@example.org')).status).toBe(404);
    const { path } = (await (await recover(env.SECRET_KEY)).json()) as { path: string };
    expect((await b.send(path.replace('/admin/', '/api/auth/'), { json: { password: 'back in at last' } })).status).toBe(200);
    expect(await b.me()).toMatchObject({ username: 'boss', role: 'admin' });
    for (let i = 0; i < 10; i++) await recover('guess');
    expect((await recover(env.SECRET_KEY)).status).toBe(429);
  });
});

describe('helpers', () => {
  it('only return to console pages on this site', () => {
    for (const ok of ['/admin', '/admin/episodes', '/admin?x=1']) expect(safeNext(ok)).toBe(ok);
    for (const bad of [undefined, '', 'https://evil.example', '//evil.example', '/admin\\..\\x', '/adminx', '/admin/../../x', '/admin/%2e%2e/x', '/admin/login', '/admin/auth/google/start', '/podcast']) {
      expect(safeNext(bad), String(bad)).toBe('/admin');
    }
  });

  it('expire a trip after ten minutes, and tie it to its provider', async () => {
    const flow = newFlow({ provider: 'google', intent: 'signin' });
    const cookie = await sealFlow(env, flow);
    expect(await openFlow(env, 'google', cookie)).toEqual(flow);
    expect(await openFlow(env, 'apple', cookie)).toBeNull();
    expect(await openFlow(env, 'google', cookie, Date.now() + 11 * 60_000)).toBeNull();
    expect(await openFlow(env, 'google', toB64Url(new Uint8Array(40)))).toBeNull();
  });
});
