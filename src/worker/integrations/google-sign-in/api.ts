/** /api/google-sign-in: settings, for admins signed in to the console (API tokens can't change who gets in). */
import { Hono } from 'hono';
import type { AppEnv } from '../../types';
import { requireRole, requireSession } from '../../lib/auth';
import { badRequest, jsonBody } from '../../lib/http';
import { sealSecret } from '../../lib/settings';
import { logEvent } from '../../lib/events';
import { CALLBACK_PATH, getGoogleSignIn, saveGoogleSignIn, type GoogleSignInSettings } from './service';

const shape = (s: GoogleSignInSettings, url: string) => ({
  enabled: !!s.enabled,
  client_id: s.client_id ?? '',
  has_secret: !!s.client_secret_enc,
  redirect_uri: `${new URL(url).origin}${CALLBACK_PATH}`,
});

export const googleSignInApi = new Hono<AppEnv>()
  .use('*', requireRole('admin'), requireSession('Manage Google sign-in'))

  .get('/', async (c) => c.json(shape(await getGoogleSignIn(c.env.DB), c.req.url)))

  .put('/', async (c) => {
    const body = await jsonBody<{ enabled?: unknown; client_id?: unknown; client_secret?: unknown }>(c.req);
    const s = await getGoogleSignIn(c.env.DB);
    const clientId = typeof body.client_id === 'string' ? body.client_id.trim() : (s.client_id ?? '');
    const secret = typeof body.client_secret === 'string' ? body.client_secret.trim() : '';
    if (clientId && !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
      badRequest('That doesn’t look like a Google client ID. It ends in .apps.googleusercontent.com');
    }
    const next: GoogleSignInSettings = { enabled: body.enabled === true, client_id: clientId };
    // A secret belongs to one client ID, so a new ID needs its own.
    if (secret) next.client_secret_enc = await sealSecret(c.env, secret);
    else if (clientId && clientId === s.client_id && s.client_secret_enc) next.client_secret_enc = s.client_secret_enc;
    if (next.enabled && !(next.client_id && next.client_secret_enc)) badRequest('Enter the Google client ID and secret before turning this on');
    await saveGoogleSignIn(c.env.DB, next);
    const me = c.var.user!;
    const change = next.enabled === !!s.enabled ? 'updated Google sign-in' : `turned Google sign-in ${next.enabled ? 'on' : 'off'}`;
    await logEvent(c.env.DB, 'auth', `${me.username} ${change}`, { userId: me.id });
    return c.json(shape(next, c.req.url));
  });
