/**
 * /api/auth: session info, sign in/out, first-run admin, password links and password changes.
 */
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from '../types';
import { createSession, destroySession, requireRecent, requireRole, requireSession, revokeUserSessions, sessionId } from '../lib/auth';
import { hashPassword, safeEqual, sha256Hex, verifyPassword } from '../lib/crypto';
import { first, run } from '../lib/db';
import { logEvent } from '../lib/events';
import { badRequest, clientIp, conflict, jsonBody, notFound } from '../lib/http';
import { nowIso } from '../lib/time';
import { signInMethods } from '../sign-in/settings';
import { needsFirstAdmin, sessionInfo } from './core/session';
import { cleanLine } from './core/text';

export const MIN_PASSWORD = 10;
export const WINDOW_MIN = 15;
const MAX_PER_IDENT = 10;
const MAX_PER_IP = 50;
/** Failures for one account from any number of IPs before it is locked for WINDOW_MIN minutes. */
const MAX_PER_ACCOUNT = 20;

export function checkPassword(pw: unknown): string {
  if (typeof pw !== 'string' || pw.length < MIN_PASSWORD) badRequest(`Password must be at least ${MIN_PASSWORD} characters`);
  if ((pw as string).length > 200) badRequest('Password is too long');
  return pw as string;
}

/** Display names double as sign-in names, so they must never look like (or be) an email address. */
export function checkUsername(u: string): string {
  if (u.length < 3) badRequest('Display name must be at least 3 characters');
  if (u.includes('@')) badRequest('Display name can’t contain @');
  return u;
}

export function checkEmail(v: unknown): string {
  const e = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 254) badRequest('Enter a valid email address');
  return e;
}

type UserRow = { id: number; username: string; email: string; role: 'admin' | 'editor' | 'report'; is_active: number; password_hash: string | null };

export async function tooManyAttempts(db: D1Database, ip: string, ident: string): Promise<boolean> {
  const since = new Date(Date.now() - WINDOW_MIN * 60_000).toISOString();
  const r = await first<{ mine: number; all_ip: number }>(
    db,
    `SELECT SUM(CASE WHEN ident = ? THEN 1 ELSE 0 END) AS mine, COUNT(*) AS all_ip
       FROM login_attempts WHERE ip = ? AND ts > ?`,
    ident,
    ip,
    since,
  );
  return (r?.mine ?? 0) >= MAX_PER_IDENT || (r?.all_ip ?? 0) >= MAX_PER_IP;
}

export const recordFailure = (db: D1Database, ip: string, ident: string) =>
  run(db, 'INSERT INTO login_attempts (ip, ident, ts) VALUES (?, ?, ?)', ip, ident, new Date().toISOString());

async function requirePasswordsOn(env: Env): Promise<void> {
  if (!(await signInMethods(env)).password) throw new HTTPException(403, { message: 'Password sign-in is turned off' });
}

/** Recent failures for an account (by every name it can sign in with), from any IP. */
async function accountFailures(db: D1Database, idents: string[]): Promise<number> {
  const since = new Date(Date.now() - WINDOW_MIN * 60_000).toISOString();
  const r = await first<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM login_attempts WHERE ident IN (${idents.map(() => '?').join(', ')}) AND ts > ?`,
    ...idents,
    since,
  );
  return r?.n ?? 0;
}

/** Constant-time check of the deployment's SECRET_KEY, which proves the caller deployed this Worker. */
export function isDeploymentSecret(env: Env, given: unknown): boolean {
  const secret = env.SECRET_KEY;
  return typeof given === 'string' && !!given && !!secret && safeEqual(given.trim(), secret);
}

export const authApi = new Hono<AppEnv>()
  .get('/me', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await sessionInfo(c));
  })

  .post('/login', async (c) => {
    const body = await jsonBody<{ email?: string; password?: string }>(c.req);
    const ident = String(body.email ?? '').trim().toLowerCase().slice(0, 254);
    const password = String(body.password ?? '');
    if (!ident || !password) badRequest('Enter your email and password');
    const ip = clientIp(c.req.raw) || 'unknown';
    const db = c.env.DB;
    await requirePasswordsOn(c.env);
    // Keep the table small: drop attempts older than a day.
    c.executionCtx.waitUntil(run(db, `DELETE FROM login_attempts WHERE ts < ?`, new Date(Date.now() - 86400_000).toISOString()));
    if (await tooManyAttempts(db, ip, ident)) {
      throw new HTTPException(429, { message: `Too many sign-in attempts. Try again in ${WINDOW_MIN} minutes.` });
    }
    const user = await first<UserRow>(
      db,
      'SELECT id, username, email, role, is_active, password_hash FROM users WHERE email = ? OR username = ? COLLATE NOCASE',
      ident,
      ident,
    );
    // Per account, whatever the IP: guessing spread over many addresses still locks the account.
    const idents = user ? [...new Set([user.email.toLowerCase(), user.username.toLowerCase()])] : [ident];
    const failures = await accountFailures(db, idents);
    if (failures >= MAX_PER_ACCOUNT) {
      throw new HTTPException(429, { message: `Too many failed sign-ins for this account. Try again in ${WINDOW_MIN} minutes.` });
    }
    // Always run a hash so response time doesn't reveal whether the account exists.
    const ok = user?.password_hash
      ? await verifyPassword(password, user.password_hash)
      : (await verifyPassword(password, 'pbkdf2-sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='), false);
    if (!user || !ok) {
      await recordFailure(db, ip, ident);
      await logEvent(db, 'auth', 'Failed sign-in', { level: 'warn', data: { ident, ip } });
      if (user && failures + 1 === MAX_PER_ACCOUNT) {
        await logEvent(db, 'auth', `Sign-ins for ${user.username} locked for ${WINDOW_MIN} minutes after ${MAX_PER_ACCOUNT} failures`, { level: 'warn', userId: user.id });
      }
      throw new HTTPException(401, { message: 'Incorrect email or password' });
    }
    if (!user.is_active) throw new HTTPException(403, { message: 'This account has been deactivated. Ask an admin to restore it.' });
    await run(db, `DELETE FROM login_attempts WHERE ident IN (${idents.map(() => '?').join(', ')}) OR (ip = ? AND ident = ?)`, ...idents, ip, ident);
    await createSession(c, user.id, 'password');
    await logEvent(db, 'auth', `${user.username} signed in`, { userId: user.id });
    return c.json(await sessionInfo(c, { id: user.id, username: user.username, email: user.email, role: user.role }));
  })

  .post('/logout', async (c) => {
    await destroySession(c);
    return c.json({ ok: true });
  })

  // First run only: create the first admin and sign them in. Whoever deployed the Worker proves it
  // with the SECRET_KEY they set, so nobody else can claim a fresh deployment first.
  .post('/setup', async (c) => {
    const body = await jsonBody<{ email?: string; password?: string; username?: string; secret_key?: string }>(c.req);
    if (!(await needsFirstAdmin(c.env.DB))) conflict('PodKit already has an admin. Sign in instead.');
    if (!c.env.SECRET_KEY) badRequest('This deployment has no SECRET_KEY yet. Set one with “npm run secret:put” and try again.');
    const ip = clientIp(c.req.raw) || 'unknown';
    if (await tooManyAttempts(c.env.DB, ip, '(setup)')) {
      throw new HTTPException(429, { message: `Too many attempts. Try again in ${WINDOW_MIN} minutes.` });
    }
    if (!isDeploymentSecret(c.env, body.secret_key)) {
      await recordFailure(c.env.DB, ip, '(setup)');
      await logEvent(c.env.DB, 'auth', 'First-run setup refused: wrong secret key', { level: 'warn', data: { ip } });
      throw new HTTPException(403, { message: 'That isn’t this deployment’s SECRET_KEY' });
    }
    const email = checkEmail(body.email);
    const password = checkPassword(body.password);
    const username = cleanLine(body.username, 60) || email.split('@')[0];
    checkUsername(username);
    const hash = await hashPassword(password);
    // Guarded insert: only succeeds while the users table is still empty (no race with a second tab).
    const r = await first<{ id: number }>(
      c.env.DB,
      `INSERT INTO users (username, email, password_hash, role)
         SELECT ?, ?, ?, 'admin' WHERE NOT EXISTS (SELECT 1 FROM users) RETURNING id`,
      username,
      email,
      hash,
    );
    if (!r) conflict('PodKit already has an admin. Sign in instead.');
    await createSession(c, r!.id, 'password');
    await logEvent(c.env.DB, 'auth', `First admin ${username} created`, { userId: r!.id });
    return c.json(await sessionInfo(c, { id: r!.id, username, email, role: 'admin' }));
  })

  // One-time password links (invites and resets).
  .get('/password/:token', async (c) => {
    const row = await first<{ purpose: string; username: string; email: string; expires_at: string; used_at: string | null }>(
      c.env.DB,
      `SELECT t.purpose, t.expires_at, t.used_at, u.username, u.email
         FROM user_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`,
      await sha256Hex(c.req.param('token')),
    );
    if (!row || row.used_at || row.expires_at < nowIso()) {
      return c.json({ valid: false, reason: row?.used_at ? 'used' : row ? 'expired' : 'unknown' });
    }
    return c.json({ valid: true, purpose: row.purpose, username: row.username, email: row.email, expires_at: row.expires_at });
  })

  .post('/password/:token', async (c) => {
    const body = await jsonBody<{ password?: string }>(c.req);
    const password = checkPassword(body.password);
    await requirePasswordsOn(c.env);
    const hash = await sha256Hex(c.req.param('token'));
    const row = await first<{ user_id: number; purpose: string }>(
      c.env.DB,
      `UPDATE user_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id, purpose`,
      nowIso(),
      hash,
      nowIso(),
    );
    if (!row) badRequest('This link has expired or has already been used. Ask an admin for a new one.');
    const user = await first<UserRow>(c.env.DB, 'SELECT id, username, email, role, is_active, password_hash FROM users WHERE id = ?', row!.user_id);
    if (!user) notFound('Account not found');
    if (!user!.is_active) badRequest('This account has been deactivated.');
    await run(c.env.DB, 'UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(password), user!.id);
    await run(c.env.DB, 'DELETE FROM user_tokens WHERE user_id = ? AND token_hash != ?', user!.id, hash);
    await revokeUserSessions(c.env.DB, user!.id);
    await createSession(c, user!.id, 'password');
    await logEvent(c.env.DB, 'auth', `${user!.username} set a password (${row!.purpose} link)`, { userId: user!.id });
    return c.json(await sessionInfo(c, { id: user!.id, username: user!.username, email: user!.email, role: user!.role }));
  })

  // Signed-in user: change own password (signs out other devices), or choose a first one.
  .post('/password', requireRole('report'), requireSession('Change your password'), async (c) => {
    const body = await jsonBody<{ current_password?: string; new_password?: string }>(c.req);
    await requirePasswordsOn(c.env);
    const me = c.var.user!;
    const ip = clientIp(c.req.raw) || 'unknown';
    const ident = me.email.toLowerCase();
    const row = await first<{ password_hash: string | null }>(c.env.DB, 'SELECT password_hash FROM users WHERE id = ?', me.id);
    if (!row?.password_hash) await requireRecent(c);
    else {
      if (await tooManyAttempts(c.env.DB, ip, ident)) throw new HTTPException(429, { message: `Too many attempts. Try again in ${WINDOW_MIN} minutes.` });
      if (!(await verifyPassword(String(body.current_password ?? ''), row.password_hash))) {
        await recordFailure(c.env.DB, ip, ident);
        badRequest('Your current password is incorrect');
      }
    }
    const next = checkPassword(body.new_password);
    await run(c.env.DB, 'UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(next), me.id);
    await revokeUserSessions(c.env.DB, me.id);
    await createSession(c, me.id, 'password');
    await logEvent(c.env.DB, 'auth', `${me.username} ${row?.password_hash ? 'changed their' : 'chose a'} password`, { userId: me.id });
    return c.json({ ok: true });
  })

  // Signed-in user: update own display name. Email addresses are a way to sign in, so changing one has
  // its own checks (sign-in/account-api.ts).
  .patch('/profile', requireRole('report'), requireSession('Change your profile'), async (c) => {
    const body = await jsonBody<{ username?: string; email?: string }>(c.req);
    const me = c.var.user!;
    if (body.email !== undefined && checkEmail(body.email) !== me.email.toLowerCase()) badRequest('Change your email address separately, on your Account page');
    const username = body.username === undefined ? me.username : checkUsername(cleanLine(body.username, 60));
    // A name equal to someone's email would make sign-in ambiguous.
    const clash = await first<{ id: number }>(c.env.DB, 'SELECT id FROM users WHERE id != ? AND (username = ? COLLATE NOCASE OR email = ?)', me.id, username, username);
    if (clash) conflict('Another account already uses that name');
    await run(c.env.DB, 'UPDATE users SET username = ? WHERE id = ?', username, me.id);
    return c.json(await sessionInfo(c, { ...me, username }));
  })

  // Signed-in user: sign out every other browser.
  .post('/sessions/revoke-others', requireRole('report'), requireSession('Sign out other devices'), async (c) => {
    await run(c.env.DB, 'DELETE FROM sessions WHERE user_id = ? AND id != ?', c.var.user!.id, (await sessionId(c)) ?? '');
    return c.json({ ok: true });
  });
