/**
 * Browser routes for "Sign in with Google" (mounted at the root, before the console's shell):
 *  - GET /admin/auth/google/start     sends the browser to Google
 *  - GET /admin/auth/google/callback  checks the answer and starts a normal PodKit session
 * Failures return to the sign-in page with a fixed code, never text from the request.
 */
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../../types';
import { createSession } from '../../lib/auth';
import { first } from '../../lib/db';
import { logEvent } from '../../lib/events';
import { clientIp } from '../../lib/http';
import { CALLBACK_PATH, FLOW_SECONDS, START_PATH, authUrl, getGoogleSignIn, isGoogleSignInOn, newFlow, openFlow, sealFlow, verifiedEmail } from './service';

const FLOW_COOKIE = 'pk_google_flow';
const COOKIE_PATH = '/admin/auth/google';

type Failure = 'off' | 'cancelled' | 'expired' | 'failed' | 'no_account' | 'inactive';
const fail = (c: Context<AppEnv>, code: Failure) => c.redirect(`/admin/login?google=${code}`);

export const googleSignInRoutes = new Hono<AppEnv>();

googleSignInRoutes.get(START_PATH, async (c) => {
  c.header('Cache-Control', 'no-store');
  const s = await getGoogleSignIn(c.env.DB);
  if (!isGoogleSignInOn(s)) return fail(c, 'off');
  const url = new URL(c.req.url);
  const flow = newFlow(c.req.query('next'));
  setCookie(c, FLOW_COOKIE, await sealFlow(c.env, flow), {
    path: COOKIE_PATH,
    httpOnly: true,
    secure: url.protocol === 'https:',
    sameSite: 'Lax', // must survive the redirect back from Google
    maxAge: FLOW_SECONDS,
  });
  return c.redirect(await authUrl(s.client_id!, `${url.origin}${CALLBACK_PATH}`, flow));
});

googleSignInRoutes.get(CALLBACK_PATH, async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  const db = c.env.DB;
  const cookie = getCookie(c, FLOW_COOKIE);
  deleteCookie(c, FLOW_COOKIE, { path: COOKIE_PATH }); // one attempt per start
  const s = await getGoogleSignIn(db);
  if (!isGoogleSignInOn(s)) return fail(c, 'off');
  const flow = await openFlow(c.env, cookie, c.req.query('state'));
  if (!flow) return fail(c, 'expired');
  if (c.req.query('error')) return fail(c, 'cancelled');
  const code = c.req.query('code');
  if (!code) return fail(c, 'failed');

  const ip = clientIp(c.req.raw) || 'unknown';
  let email: string;
  try {
    email = await verifiedEmail(c.env, s, code, `${new URL(c.req.url).origin}${CALLBACK_PATH}`, flow);
  } catch (err) {
    await logEvent(db, 'auth', 'Google sign-in failed', { level: 'warn', data: { reason: err instanceof Error ? err.message : String(err), ip } });
    return fail(c, 'failed');
  }

  const user = await first<{ id: number; username: string; is_active: number }>(db, 'SELECT id, username, is_active FROM users WHERE email = ?', email);
  if (!user || !user.is_active) {
    await logEvent(db, 'auth', 'Failed Google sign-in', { level: 'warn', data: { ident: email, ip } });
    return fail(c, user ? 'inactive' : 'no_account');
  }
  await createSession(c, user.id);
  await logEvent(db, 'auth', `${user.username} signed in with Google`, { userId: user.id });
  return c.redirect(flow.next);
});
