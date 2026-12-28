/**
 * /api/auth, continued from api/auth.ts: emailed codes, "confirm it's you", connected accounts,
 * changing an email address, sessions, invites without a password, and recovery with the SECRET_KEY.
 */
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from '../types';
import { createSession, markConfirmed, recentlyConfirmed, requireRecent, requireRole, requireSession, revokeUserSessions, sessionId } from '../lib/auth';
import { verifyPassword } from '../lib/crypto';
import { all, first, run } from '../lib/db';
import { logEvent } from '../lib/events';
import { badRequest, clientIp, conflict, jsonBody, notFound } from '../lib/http';
import { nowIso } from '../lib/time';
import { WINDOW_MIN, checkEmail, isDeploymentSecret, recordFailure, tooManyAttempts } from '../api/auth';
import { createLink } from '../api/core/links';
import { sessionInfo } from '../api/core/session';
import { CODE_MINUTES, checkCode, checkLink, startCode, type CodeRow, type Purpose } from './codes';
import { sendMail } from './email';
import { identitiesOf, linkUser, useLink, type IdentityUser } from './identities';
import { safeNext } from './providers';
import { PROVIDER_NAME, isProvider, saveSignInConfig, signInMethods } from './settings';

const tooMany = (message: string) => new HTTPException(429, { message });
const wrongCode = () => new HTTPException(400, { message: 'That code isn’t right, or it has expired. Check the latest email, or ask for a new one.' });
const ipOf = (c: Context<AppEnv>) => clientIp(c.req.raw) || 'unknown';

async function newCode(c: Context<AppEnv>, purpose: Purpose, email: string, userId: number | null, next?: string) {
  const r = await startCode(c.env, { purpose, email, userId, ip: ipOf(c), next });
  if (!r) throw tooMany('Too many codes have been asked for. Wait an hour, then try again.');
  return r;
}

async function requireEmailOn(c: Context<AppEnv>) {
  if (!(await signInMethods(c.env)).email) badRequest('Email sign-in isn’t turned on');
}

const spaced = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;

/** Codes typed for the signed-in user, with the same limit on failures as signing in. */
async function readCode(c: Context<AppEnv>, purpose: Purpose): Promise<CodeRow> {
  const body = await jsonBody<{ id?: unknown; code?: unknown }>(c.req);
  if (await tooManyAttempts(c.env.DB, ipOf(c), '(code)')) throw tooMany(`Too many attempts. Try again in ${WINDOW_MIN} minutes.`);
  const row = await checkCode(c.env, purpose, String(body.id ?? ''), String(body.code ?? ''));
  if (!row) {
    await recordFailure(c.env.DB, ipOf(c), '(code)');
    throw wrongCode();
  }
  return row;
}

const signedIn = [requireRole('report'), requireSession('Manage your account')] as const;

export const accountApi = new Hono<AppEnv>()
  /* ---- Signing in with an emailed code or link ---- */

  // The same answer whether or not anyone has the address, and the email goes after the answer, so
  // neither the reply nor its timing says who has an account.
  .post('/email/start', async (c) => {
    const body = await jsonBody<{ email?: unknown; next?: unknown }>(c.req);
    await requireEmailOn(c);
    const email = checkEmail(body.email);
    const user = await first<{ id: number; email: string }>(c.env.DB, 'SELECT id, email FROM users WHERE email = ? AND is_active = 1', email);
    const { id, code, link } = await newCode(c, 'signin', email, user?.id ?? null, safeNext(typeof body.next === 'string' ? body.next : null));
    if (user) {
      c.executionCtx.waitUntil(
        sendMail(c.env, user.email, {
          subject: `${spaced(code)} is your sign-in code`,
          code: spaced(code),
          lines: [`Type this code on the sign-in page, or use the button. Both work once, for ${CODE_MINUTES} minutes.`, 'If you didn’t ask to sign in, ignore this email.'],
          // After the #, so the token never reaches a server log; and a button on that page signs in, so
          // mail scanners that open links can't use it up.
          button: { label: 'Sign in', url: `${new URL(c.req.url).origin}/admin/email-link#${link}` },
        }),
      );
    }
    return c.json({ id, minutes: CODE_MINUTES });
  })

  .post('/email/verify', async (c) => {
    const body = await jsonBody<{ id?: unknown; code?: unknown; token?: unknown }>(c.req);
    await requireEmailOn(c);
    const db = c.env.DB;
    if (await tooManyAttempts(db, ipOf(c), '(code)')) throw tooMany(`Too many attempts. Try again in ${WINDOW_MIN} minutes.`);
    const byLink = typeof body.token === 'string';
    const row = byLink ? await checkLink(c.env, body.token as string) : await checkCode(c.env, 'signin', String(body.id ?? ''), String(body.code ?? ''));
    // The address must still be theirs: it may have changed since the email went out.
    const user = row?.user_id
      ? await first<IdentityUser>(db, 'SELECT id, username, email, is_active FROM users WHERE id = ? AND email = ? AND is_active = 1', row.user_id, row.email)
      : null;
    if (!row || !user) {
      await recordFailure(db, ipOf(c), '(code)');
      if (byLink) badRequest('This link has expired or has already been used. Ask for a new one.');
      throw wrongCode();
    }
    await createSession(c, user.id, 'email');
    await logEvent(db, 'auth', `${user.username} signed in by email`, { userId: user.id });
    return c.json({ ok: true, next: safeNext(row.next_path) });
  })

  /* ---- Invites and resets without choosing a password ---- */

  .post('/password/:token/accept', async (c) => {
    // Without email they would have no way to sign in next time.
    if (!(await signInMethods(c.env)).email) badRequest('Choose one of the other ways to sign in');
    const token = c.req.param('token');
    const user = await linkUser(c.env.DB, token);
    if (!user || !(await useLink(c.env.DB, token, user.id))) return badRequest('This link has expired or has already been used. Ask an admin for a new one.');
    await revokeUserSessions(c.env.DB, user.id);
    await createSession(c, user.id, 'link');
    await logEvent(c.env.DB, 'auth', `${user.username} signed in from a one-time link`, { userId: user.id });
    return c.json({ ok: true });
  })

  /* ---- Locked out ---- */

  // Whoever has the SECRET_KEY controls the deployment. It turns passwords back on and gives an admin a
  // link to choose one, so a broken Google, Apple or email setup can't lock everyone out.
  .post('/recover', async (c) => {
    const body = await jsonBody<{ secret_key?: unknown; email?: unknown }>(c.req);
    const db = c.env.DB;
    if (await tooManyAttempts(db, ipOf(c), '(recover)')) throw tooMany(`Too many attempts. Try again in ${WINDOW_MIN} minutes.`);
    if (!isDeploymentSecret(c.env, body.secret_key)) {
      await recordFailure(db, ipOf(c), '(recover)');
      await logEvent(db, 'auth', 'Recovery refused: wrong secret key', { level: 'warn', data: { ip: ipOf(c) } });
      throw new HTTPException(403, { message: 'That isn’t this deployment’s SECRET_KEY' });
    }
    const user = await first<{ id: number; username: string }>(
      db, `SELECT id, username FROM users WHERE email = ? AND role = 'admin' AND is_active = 1`, checkEmail(body.email),
    );
    if (!user) return notFound('No active admin has that email address');
    await saveSignInConfig(db, 'password', {});
    const link = await createLink(c, user.id, 'reset');
    await logEvent(db, 'auth', `${user.username}’s access was recovered with the SECRET_KEY, and passwords were turned on`, { level: 'warn', userId: user.id, data: { ip: ipOf(c) } });
    return c.json({ path: new URL(link.url).pathname });
  })

  /* ---- The signed-in user's account ---- */

  .get('/account', ...signedIn, async (c) => {
    c.header('Cache-Control', 'no-store');
    const db = c.env.DB;
    const me = c.var.user!;
    const current = await sessionId(c);
    const [pw, identities, sessions, recent] = await Promise.all([
      first<{ has: number }>(db, 'SELECT (password_hash IS NOT NULL) AS has FROM users WHERE id = ?', me.id),
      identitiesOf(db, me.id),
      all<{ id: string; created_at: string; last_seen_at: string | null; ip: string | null; user_agent: string | null; method: string }>(
        db, 'SELECT id, created_at, last_seen_at, ip, user_agent, method FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY COALESCE(last_seen_at, created_at) DESC LIMIT 50', me.id, nowIso(),
      ),
      recentlyConfirmed(c),
    ]);
    return c.json({ has_password: !!pw?.has, identities, recent, sessions: sessions.map((s) => ({ ...s, current: s.id === current })) });
  })

  .delete('/sessions/:id', ...signedIn, async (c) => {
    const r = await run(c.env.DB, 'DELETE FROM sessions WHERE id = ? AND user_id = ?', c.req.param('id'), c.var.user!.id);
    if (!r.meta.changes) notFound('That device is already signed out');
    return c.json({ ok: true });
  })

  .post('/confirm/password', ...signedIn, async (c) => {
    const body = await jsonBody<{ password?: unknown }>(c.req);
    const me = c.var.user!;
    const ident = me.email.toLowerCase();
    if (!(await signInMethods(c.env)).password) badRequest('Password sign-in is turned off');
    if (await tooManyAttempts(c.env.DB, ipOf(c), ident)) throw tooMany(`Too many attempts. Try again in ${WINDOW_MIN} minutes.`);
    const row = await first<{ password_hash: string | null }>(c.env.DB, 'SELECT password_hash FROM users WHERE id = ?', me.id);
    if (!(await verifyPassword(String(body.password ?? ''), row?.password_hash ?? null))) {
      await recordFailure(c.env.DB, ipOf(c), ident);
      badRequest('That password isn’t right');
    }
    await markConfirmed(c);
    return c.json({ ok: true });
  })

  .post('/confirm/email', ...signedIn, async (c) => {
    await requireEmailOn(c);
    const me = c.var.user!;
    const { id, code } = await newCode(c, 'confirm', me.email, me.id);
    const sent = await sendMail(c.env, me.email, {
      subject: `${spaced(code)} is your confirmation code`,
      code: spaced(code),
      lines: [`Type this code in PodKit to confirm it’s you. It works once, for ${CODE_MINUTES} minutes.`, 'If you didn’t ask for it, someone may be using your account: sign out your other devices on your Account page.'],
    });
    if (!sent) badRequest('The email couldn’t be sent. Try another way.');
    return c.json({ id, minutes: CODE_MINUTES });
  })

  .post('/confirm/code', ...signedIn, async (c) => {
    const row = await readCode(c, 'confirm');
    if (row.user_id !== c.var.user!.id) throw wrongCode();
    await markConfirmed(c);
    return c.json({ ok: true });
  })

  // The new address has to be proven when PodKit can send email. When it can't, email isn't a way in
  // either, and Google and Apple only match an address their owner can prove.
  .post('/email-change', ...signedIn, async (c) => {
    const me = c.var.user!;
    const email = checkEmail((await jsonBody<{ email?: unknown }>(c.req)).email);
    if (email === me.email.toLowerCase()) badRequest('That’s already your email address');
    await requireRecent(c);
    await refuseTaken(c, email);
    if (!(await signInMethods(c.env)).email) {
      await changeEmail(c, email);
      return c.json({ changed: true, session: await sessionInfo(c, { ...me, email }) });
    }
    const { id, code } = await newCode(c, 'email_change', email, me.id);
    const sent = await sendMail(c.env, email, {
      subject: `${spaced(code)} confirms your new address`,
      code: spaced(code),
      lines: [`Type this code in PodKit to use this address for ${me.username}. It works once, for ${CODE_MINUTES} minutes.`, 'If you weren’t expecting this, ignore it and nothing will change.'],
    });
    if (!sent) badRequest('The email couldn’t be sent to that address');
    return c.json({ changed: false, id, minutes: CODE_MINUTES });
  })

  .post('/email-change/verify', ...signedIn, async (c) => {
    const me = c.var.user!;
    await requireRecent(c);
    const row = await readCode(c, 'email_change');
    if (row.user_id !== me.id) throw wrongCode();
    await refuseTaken(c, row.email);
    await changeEmail(c, row.email);
    return c.json({ changed: true, session: await sessionInfo(c, { ...me, email: row.email }) });
  })

  .delete('/identities/:provider', ...signedIn, async (c) => {
    const provider = c.req.param('provider');
    if (!isProvider(provider)) return notFound();
    const db = c.env.DB;
    const me = c.var.user!;
    await requireRecent(c);
    const [methods, identities, pw] = await Promise.all([
      signInMethods(c.env), identitiesOf(db, me.id), first<{ has: number }>(db, 'SELECT (password_hash IS NOT NULL) AS has FROM users WHERE id = ?', me.id),
    ]);
    const otherWay = methods.email || (methods.password && !!pw?.has) || identities.some((i) => i.provider !== provider && methods[i.provider]);
    if (!otherWay) badRequest('This is your only way to sign in. Connect another account or set a password first.');
    await run(db, 'DELETE FROM user_identities WHERE user_id = ? AND provider = ?', me.id, provider);
    await logEvent(db, 'auth', `${me.username} disconnected ${PROVIDER_NAME[provider]}`, { userId: me.id });
    return c.json({ ok: true });
  });

async function refuseTaken(c: Context<AppEnv>, email: string) {
  const clash = await first(c.env.DB, 'SELECT id FROM users WHERE id != ? AND (email = ? OR username = ? COLLATE NOCASE)', c.var.user!.id, email, email);
  if (clash) conflict('Another account already uses that email');
}

async function changeEmail(c: Context<AppEnv>, email: string) {
  const me = c.var.user!;
  await run(c.env.DB, 'UPDATE users SET email = ? WHERE id = ?', email, me.id);
  await logEvent(c.env.DB, 'auth', `${me.username} changed their email address`, { userId: me.id, data: { from: me.email, to: email } });
  c.executionCtx.waitUntil(
    sendMail(c.env, me.email, {
      subject: 'Your PodKit email address was changed',
      lines: [`You now sign in as ${email}, not ${me.email}.`, 'If this wasn’t you, ask an admin to check your account straight away.'],
    }),
  );
}
