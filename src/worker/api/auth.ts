/**
 * /api/auth: session info, sign in/out, first-run admin, password links and password changes.
 */
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from '../types';
import { createSession, destroySession, requireRole, revokeUserSessions } from '../lib/auth';
import { hashPassword, sha256Hex, verifyPassword } from '../lib/crypto';
import { first, run } from '../lib/db';
import { logEvent } from '../lib/events';
import { badRequest, clientIp, conflict, jsonBody, notFound } from '../lib/http';
import { nowIso } from '../lib/time';
import { needsFirstAdmin, sessionInfo } from './core/session';
import { cleanLine } from './core/text';

export const MIN_PASSWORD = 8;
const WINDOW_MIN = 15;
const MAX_PER_IDENT = 10;
const MAX_PER_IP = 50;

export function checkPassword(pw: unknown): string {
  if (typeof pw !== 'string' || pw.length < MIN_PASSWORD) badRequest(`Password must be at least ${MIN_PASSWORD} characters`);
  if ((pw as string).length > 200) badRequest('Password is too long');
  return pw as string;
}

export function checkEmail(v: unknown): string {
  const e = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 254) badRequest('Enter a valid email address');
  return e;
}

type UserRow = { id: number; username: string; email: string; role: 'admin' | 'editor' | 'report'; is_active: number; password_hash: string | null };

async function tooManyAttempts(db: D1Database, ip: string, ident: string): Promise<boolean> {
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
    // Always run a hash so response time doesn't reveal whether the account exists.
    const ok = user?.password_hash
      ? await verifyPassword(password, user.password_hash)
      : (await verifyPassword(password, 'pbkdf2-sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='), false);
    if (!user || !ok) {
      await run(db, 'INSERT INTO login_attempts (ip, ident, ts) VALUES (?, ?, ?)', ip, ident, new Date().toISOString());
      await logEvent(db, 'auth', 'Failed sign-in', { level: 'warn', data: { ident, ip } });
      throw new HTTPException(401, { message: 'Incorrect email or password' });
    }
    if (!user.is_active) throw new HTTPException(403, { message: 'This account has been deactivated. Ask an admin to restore it.' });
    await run(db, 'DELETE FROM login_attempts WHERE ip = ? AND ident = ?', ip, ident);
    await createSession(c, user.id);
    await logEvent(db, 'auth', `${user.username} signed in`, { userId: user.id });
    return c.json(await sessionInfo(c, { id: user.id, username: user.username, email: user.email, role: user.role }));
  })

  .post('/logout', async (c) => {
    await destroySession(c);
    return c.json({ ok: true });
  })

  // First run only: create the first admin and sign them in.
  .post('/setup', async (c) => {
    const body = await jsonBody<{ email?: string; password?: string; username?: string }>(c.req);
    const email = checkEmail(body.email);
    const password = checkPassword(body.password);
    const username = cleanLine(body.username, 60) || email.split('@')[0];
    if (!(await needsFirstAdmin(c.env.DB))) conflict('PodKit already has an admin. Sign in instead.');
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
    await createSession(c, r!.id);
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
    await createSession(c, user!.id);
    await logEvent(c.env.DB, 'auth', `${user!.username} set a password (${row!.purpose} link)`, { userId: user!.id });
    return c.json(await sessionInfo(c, { id: user!.id, username: user!.username, email: user!.email, role: user!.role }));
  })

  // Signed-in user: change own password (signs out other devices).
  .post('/password', requireRole('report'), async (c) => {
    if (c.var.authMethod !== 'session') badRequest('Sign in with a password to change it');
    const body = await jsonBody<{ current_password?: string; new_password?: string }>(c.req);
    const me = c.var.user!;
    const row = await first<{ password_hash: string | null }>(c.env.DB, 'SELECT password_hash FROM users WHERE id = ?', me.id);
    if (!(await verifyPassword(String(body.current_password ?? ''), row?.password_hash ?? null))) {
      badRequest('Your current password is incorrect');
    }
    const next = checkPassword(body.new_password);
    await run(c.env.DB, 'UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(next), me.id);
    await revokeUserSessions(c.env.DB, me.id);
    await createSession(c, me.id);
    await logEvent(c.env.DB, 'auth', `${me.username} changed their password`, { userId: me.id });
    return c.json({ ok: true });
  })

  // Signed-in user: update own display name and email.
  .patch('/profile', requireRole('report'), async (c) => {
    const body = await jsonBody<{ username?: string; email?: string }>(c.req);
    const me = c.var.user!;
    const username = body.username === undefined ? me.username : cleanLine(body.username, 60);
    if (username.length < 3) badRequest('Display name must be at least 3 characters');
    const email = body.email === undefined ? me.email : checkEmail(body.email);
    const clash = await first<{ id: number }>(
      c.env.DB,
      'SELECT id FROM users WHERE id != ? AND (username = ? COLLATE NOCASE OR email = ?)',
      me.id,
      username,
      email,
    );
    if (clash) conflict('Another account already uses that name or email');
    await run(c.env.DB, 'UPDATE users SET username = ?, email = ? WHERE id = ?', username, email, me.id);
    return c.json(await sessionInfo(c, { ...me, username, email }));
  })

  // Signed-in user: sign out every other browser.
  .post('/sessions/revoke-others', requireRole('report'), async (c) => {
    const me = c.var.user!;
    await revokeUserSessions(c.env.DB, me.id);
    await createSession(c, me.id);
    return c.json({ ok: true });
  });
