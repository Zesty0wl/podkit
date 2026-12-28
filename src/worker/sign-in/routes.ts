/**
 * Browser routes for Google and Apple (mounted at the root, before the console's shell):
 *  - GET  /admin/auth/:provider/start     sends the browser to the provider
 *  - GET  /admin/auth/:provider/callback  checks the answer
 *  - POST /admin/auth/apple/callback      Apple posts its answer; passed on to the GET above
 * Failures return to the console page they came from with a fixed code, never text from the request.
 */
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../types';
import { createSession, markConfirmed, recentlyConfirmed, revokeUserSessions } from '../lib/auth';
import { logEvent } from '../lib/events';
import { clientIp } from '../lib/http';
import { sendMail } from './email';
import { connect, connectFirst, linkUser, touchIdentity, useLink, userByIdentity, userByMailbox } from './identities';
import { AUTH_PATH, FLOW_SECONDS, authUrl, callbackPath, fetchProfile, newFlow, openFlow, sealFlow, stateMatches, type Flow, type Intent, type Profile } from './providers';
import { PROVIDER_NAME, getSignInConfig, isProvider, methodsOn, type Provider } from './settings';

type Failure =
  | 'off'
  | 'cancelled'
  | 'expired'
  | 'failed'
  | 'no_account' // no user has this address
  | 'not_connected' // the provider doesn't run this mailbox, so it has to be connected by hand
  | 'other_account' // the user already has a different account of this kind
  | 'in_use' // the account belongs to another user
  | 'inactive'
  | 'link_used'
  | 'confirm';

type Origin = Pick<Flow, 'provider' | 'intent' | 'next' | 'invite'>;

function fail(c: Context<AppEnv>, o: Origin, code: Failure) {
  const q = new URLSearchParams({ provider: o.provider, problem: code });
  if (o.intent === 'connect' || o.intent === 'confirm') return c.redirect(`/admin/account?${q}`);
  if (o.intent === 'invite') return c.redirect(`/admin/password/${encodeURIComponent(o.invite ?? '')}?${q}`);
  if (o.next !== '/admin') q.set('next', o.next);
  return c.redirect(`/admin/login?${q}`);
}

const cookieName = (p: Provider) => `pk_${p}_flow`;
const INTENTS: Intent[] = ['signin', 'connect', 'confirm', 'invite'];

export const signInRoutes = new Hono<AppEnv>();

signInRoutes.get(`${AUTH_PATH}/:provider/start`, async (c, next) => {
  const provider = c.req.param('provider');
  if (!isProvider(provider)) return next();
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  const asked = c.req.query('intent') as Intent;
  const flow = newFlow({ provider, intent: INTENTS.includes(asked) ? asked : 'signin', next: c.req.query('next') });

  if (flow.intent === 'connect' || flow.intent === 'confirm') {
    // Another site must not be able to start this for someone who is signed in.
    if (!c.var.user || c.var.authMethod !== 'session' || c.req.header('Sec-Fetch-Site') === 'cross-site') return c.redirect('/admin/account');
    flow.user = c.var.user.id;
    if (flow.intent === 'connect' && !(await recentlyConfirmed(c))) return fail(c, flow, 'confirm');
  }
  if (flow.intent === 'invite') {
    flow.invite = c.req.query('invite') ?? '';
    if (!(await linkUser(c.env.DB, flow.invite))) return fail(c, flow, 'link_used');
  }

  const s = await getSignInConfig(c.env.DB);
  if (!methodsOn(c.env, s)[provider]) return fail(c, flow, 'off');
  const url = new URL(c.req.url);
  setCookie(c, cookieName(provider), await sealFlow(c.env, flow), {
    path: `${AUTH_PATH}/${provider}`,
    httpOnly: true,
    secure: url.protocol === 'https:',
    sameSite: 'Lax', // must survive the redirect back
    maxAge: FLOW_SECONDS,
  });
  return c.redirect(await authUrl(s, flow, url.origin));
});

// A cross-site POST doesn't carry SameSite=Lax cookies, so turn it into a GET, which does. Nothing is
// trusted here: the GET checks the state against the cookie.
signInRoutes.post(callbackPath('apple'), async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const q = new URLSearchParams();
  for (const k of ['code', 'state', 'error']) {
    const v = form[k];
    if (typeof v === 'string' && v.length < 2000) q.set(k, v);
  }
  return c.redirect(`${callbackPath('apple')}?${q}`, 303);
});

signInRoutes.get(`${AUTH_PATH}/:provider/callback`, async (c, next) => {
  const provider = c.req.param('provider');
  if (!isProvider(provider)) return next();
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  const db = c.env.DB;
  const cookie = getCookie(c, cookieName(provider));
  deleteCookie(c, cookieName(provider), { path: `${AUTH_PATH}/${provider}` }); // one attempt per start
  const flow = await openFlow(c.env, provider, cookie);
  if (!flow) return fail(c, { provider, intent: 'signin', next: '/admin' }, 'expired');
  if (!stateMatches(flow, c.req.query('state'))) return fail(c, flow, 'expired');
  const s = await getSignInConfig(db);
  if (!methodsOn(c.env, s)[provider]) return fail(c, flow, 'off');
  const error = c.req.query('error');
  if (error) return fail(c, flow, error === 'access_denied' || error === 'user_cancelled_authorize' ? 'cancelled' : 'failed');
  const code = c.req.query('code');
  if (!code) return fail(c, flow, 'failed');

  const name = PROVIDER_NAME[provider];
  const ip = clientIp(c.req.raw) || 'unknown';
  let profile: Profile;
  try {
    profile = await fetchProfile(c.env, s, flow, code, new URL(c.req.url).origin);
  } catch (err) {
    await logEvent(db, 'auth', `${name} sign-in failed`, { level: 'warn', data: { reason: err instanceof Error ? err.message : String(err), ip } });
    return fail(c, flow, 'failed');
  }

  if (flow.intent === 'connect' || flow.intent === 'confirm') {
    // The same person must still be signed in in this browser.
    const me = c.var.user;
    if (!me || c.var.authMethod !== 'session' || me.id !== flow.user) return fail(c, flow, 'expired');
    if (flow.intent === 'confirm') {
      if ((await userByIdentity(db, profile))?.id !== me.id) return fail(c, flow, 'other_account');
      await touchIdentity(db, profile);
      await markConfirmed(c);
      return c.redirect(flow.next);
    }
    if (!(await connect(db, me.id, profile))) return fail(c, flow, 'in_use');
    await connected(c, me, profile);
    return c.redirect(flow.next);
  }

  if (flow.intent === 'invite') {
    const user = await linkUser(db, flow.invite ?? '');
    if (!user) return fail(c, flow, 'link_used');
    const owner = await userByIdentity(db, profile);
    if (owner && owner.id !== user.id) return fail(c, flow, 'in_use');
    if (!(await useLink(db, flow.invite!, user.id))) return fail(c, flow, 'link_used');
    if (!(await connect(db, user.id, profile))) return fail(c, flow, 'in_use');
    await connected(c, user, profile);
    await revokeUserSessions(db, user.id);
    await createSession(c, user.id, provider);
    await logEvent(db, 'auth', `${user.username} signed in with ${name} from a one-time link`, { userId: user.id });
    return c.redirect('/admin');
  }

  let user = await userByIdentity(db, profile);
  if (user) {
    if (!user.is_active) return refuse(c, flow, profile, 'inactive');
    await touchIdentity(db, profile);
  } else {
    // First time: the verified address must belong to a user, and the provider must run that mailbox.
    if (!profile.hosted || !profile.email) return refuse(c, flow, profile, 'not_connected');
    user = await userByMailbox(db, profile.email);
    if (!user) return refuse(c, flow, profile, 'no_account');
    if (!user.is_active) return refuse(c, flow, profile, 'inactive');
    // A different account with the same address means the address has changed hands.
    if (!(await connectFirst(db, user.id, profile))) return refuse(c, flow, profile, 'other_account');
    await connected(c, user, profile);
  }
  await createSession(c, user.id, provider);
  await logEvent(db, 'auth', `${user.username} signed in with ${name}`, { userId: user.id });
  return c.redirect(flow.next);
});

async function refuse(c: Context<AppEnv>, flow: Flow, p: Profile, code: Failure) {
  await logEvent(c.env.DB, 'auth', `Refused ${PROVIDER_NAME[p.provider]} sign-in`, {
    level: 'warn',
    data: { ident: p.email ?? '(no verified address)', reason: code, ip: clientIp(c.req.raw) || 'unknown' },
  });
  return fail(c, flow, code);
}

/** Log a new connection, and tell the user in case it wasn't them. */
async function connected(c: Context<AppEnv>, user: { id: number; username: string; email: string }, p: Profile) {
  const name = PROVIDER_NAME[p.provider];
  await logEvent(c.env.DB, 'auth', `${user.username} connected ${name}`, { userId: user.id, data: { account: p.email } });
  c.executionCtx.waitUntil(
    sendMail(c.env, user.email, {
      subject: `${name} can now sign you in`,
      lines: [
        `${p.email ? `The ${name} account ${p.email}` : `A ${name} account`} was connected to your PodKit account, so it can be used to sign in.`,
        'If this wasn’t you, ask an admin to check your account straight away.',
      ],
    }),
  );
}
