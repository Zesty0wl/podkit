/** /api/sign-in: which ways to sign in are on. For admins signed in to the console, never API tokens. */
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types';
import { requireRole, requireSession, sessionId } from '../lib/auth';
import { first } from '../lib/db';
import { badRequest, jsonBody } from '../lib/http';
import { sealSecret } from '../lib/settings';
import { logEvent } from '../lib/events';
import { checkEmail } from '../api/auth';
import { sendWith } from './email';
import { appleClientSecret, callbackPath } from './providers';
import { getSignInConfig, methodsOn, saveSignInConfig, type AppleSettings, type GoogleSettings, type SignInConfig } from './settings';

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

async function shape(c: Context<AppEnv>, s: SignInConfig) {
  const url = new URL(c.req.url);
  return {
    google: { enabled: !!s.google.enabled, client_id: s.google.client_id ?? '', has_secret: !!s.google.client_secret_enc, redirect_uri: url.origin + callbackPath('google') },
    apple: {
      enabled: !!s.apple.enabled, services_id: s.apple.services_id ?? '', team_id: s.apple.team_id ?? '', key_id: s.apple.key_id ?? '',
      has_key: !!s.apple.private_key_enc, redirect_uri: url.origin + callbackPath('apple'), domain: url.hostname,
    },
    email: { enabled: !!s.email.enabled, from: s.email.from ?? '', available: !!c.env.EMAIL },
    password: { off: !!s.password.off, can_turn_off: await provedAnotherWay(c, s) },
  };
}

/** This admin is signed in right now with something other than a password, and that way is still on. */
async function provedAnotherWay(c: Context<AppEnv>, s: SignInConfig): Promise<boolean> {
  const row = await first<{ method: string }>(c.env.DB, 'SELECT method FROM sessions WHERE id = ?', (await sessionId(c)) ?? '');
  const on = methodsOn(c.env, s);
  return (row?.method === 'google' && on.google) || (row?.method === 'apple' && on.apple) || (row?.method === 'email' && on.email);
}

async function save<M extends keyof SignInConfig>(c: Context<AppEnv>, before: SignInConfig, method: M, value: SignInConfig[M], what: string) {
  const next = { ...before, [method]: value };
  const on = methodsOn(c.env, next);
  if (!on.password && !on.google && !on.apple && !on.email) badRequest('This is the only way left to sign in. Turn passwords back on first.');
  await saveSignInConfig(c.env.DB, method, value);
  const me = c.var.user!;
  const was = methodsOn(c.env, before)[method];
  await logEvent(c.env.DB, 'auth', on[method] === was ? `${me.username} updated ${what}` : `${me.username} turned ${what} ${on[method] ? 'on' : 'off'}`, { userId: me.id });
  return c.json(await shape(c, next));
}

export const signInSettingsApi = new Hono<AppEnv>()
  .use('*', requireRole('admin'), requireSession('Manage sign-in'))

  .get('/', async (c) => c.json(await shape(c, await getSignInConfig(c.env.DB))))

  .put('/google', async (c) => {
    const body = await jsonBody(c.req);
    const s = await getSignInConfig(c.env.DB);
    const next: GoogleSettings = { enabled: body.enabled === true, client_id: str(body.client_id) };
    if (next.client_id && !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(next.client_id)) {
      badRequest('That doesn’t look like a Google client ID. It ends in .apps.googleusercontent.com');
    }
    // A secret belongs to one client ID, so a new ID needs its own.
    const secret = str(body.client_secret);
    if (secret) next.client_secret_enc = await sealSecret(c.env, secret);
    else if (next.client_id && next.client_id === s.google.client_id) next.client_secret_enc = s.google.client_secret_enc;
    if (next.enabled && !(next.client_id && next.client_secret_enc)) badRequest('Enter the Google client ID and secret before turning this on');
    return save(c, s, 'google', next, 'Google sign-in');
  })

  .put('/apple', async (c) => {
    const body = await jsonBody(c.req);
    const s = await getSignInConfig(c.env.DB);
    const next: AppleSettings = { enabled: body.enabled === true, services_id: str(body.services_id), team_id: str(body.team_id).toUpperCase(), key_id: str(body.key_id).toUpperCase() };
    if (next.services_id && !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(next.services_id)) badRequest('That doesn’t look like a Services ID, such as com.example.podcast.signin');
    if (next.team_id && !/^[A-Z0-9]{10}$/.test(next.team_id)) badRequest('An Apple team ID has 10 letters and numbers');
    if (next.key_id && !/^[A-Z0-9]{10}$/.test(next.key_id)) badRequest('An Apple key ID has 10 letters and numbers');
    const key = str(body.private_key);
    if (key) {
      try {
        await appleClientSecret(next, key);
      } catch {
        badRequest('That isn’t an Apple private key. Paste everything in the .p8 file, including the BEGIN and END lines.');
      }
      next.private_key_enc = await sealSecret(c.env, key);
    } else if (next.key_id && next.key_id === s.apple.key_id) next.private_key_enc = s.apple.private_key_enc;
    if (next.enabled) {
      if (!(next.services_id && next.team_id && next.key_id && next.private_key_enc)) badRequest('Fill in all four Apple settings before turning this on');
      if (new URL(c.req.url).protocol !== 'https:') badRequest('Apple only works on an https address');
    }
    return save(c, s, 'apple', next, 'Apple sign-in');
  })

  // Turning email on, or changing the sender, sends a test first: a sender that doesn't work is never saved.
  .put('/email', async (c) => {
    const body = await jsonBody(c.req);
    const s = await getSignInConfig(c.env.DB);
    const next = { enabled: body.enabled === true, from: str(body.from) ? checkEmail(body.from) : '' };
    if (next.enabled) {
      if (!c.env.EMAIL) badRequest('This deployment can’t send email yet. Add the EMAIL binding described in the README and deploy again.');
      if (!next.from) badRequest('Enter the address to send from');
      try {
        await sendWith(c.env, next, c.var.user!.email, {
          subject: 'PodKit can send email',
          lines: ['This is a test. People on your Users page can now sign in with a code sent to their email address.'],
        });
      } catch (err) {
        badRequest(`The test email to ${c.var.user!.email} couldn’t be sent: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
      }
    }
    return save(c, s, 'email', next, 'email sign-in');
  })

  .put('/password', async (c) => {
    const off = (await jsonBody(c.req)).off === true;
    const s = await getSignInConfig(c.env.DB);
    if (off && !s.password.off && !(await provedAnotherWay(c, s))) {
      badRequest('Sign in with Google, Apple or an emailed code first, to prove it works. Then turn passwords off.');
    }
    return save(c, s, 'password', off ? { off: true } : {}, 'password sign-in');
  });
