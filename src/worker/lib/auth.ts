/**
 * Authentication: cookie sessions for the admin console, bearer API tokens for MCP/automation.
 * Roles: admin (everything) > editor (episodes, social, AI) > report (read-only stats).
 */
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { AppEnv, SessionUser } from '../types';
import { first, run } from './db';
import { randomToken, sha256Hex } from './crypto';
import { nowIso, toIso } from './time';
import { clientIp, forbidden } from './http';
import { HTTPException } from 'hono/http-exception';

export type Role = 'admin' | 'editor' | 'report';
const RANK: Record<Role, number> = { report: 1, editor: 2, admin: 3 };

export const SESSION_COOKIE = 'pk_session';
const SESSION_DAYS = 30;
/** How long after proving who you are you can still change how you sign in. */
const RECENT_MINUTES = 15;

export type SignInMethod = 'password' | 'google' | 'apple' | 'email' | 'link';

export function roleAtLeast(role: Role, needed: Role): boolean {
  return RANK[role] >= RANK[needed];
}

export async function createSession(c: Context<AppEnv>, userId: number, method: SignInMethod): Promise<void> {
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
  await run(
    c.env.DB,
    'INSERT INTO sessions (id, user_id, expires_at, last_seen_at, ip, user_agent, method, auth_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    await sha256Hex(token),
    userId,
    toIso(expires),
    nowIso(),
    clientIp(c.req.raw),
    c.req.header('User-Agent') ?? '',
    method,
    nowIso(),
  );
  await run(c.env.DB, 'UPDATE users SET last_login_at = ? WHERE id = ?', nowIso(), userId);
  setCookie(c, SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    secure: new URL(c.req.url).protocol === 'https:',
    sameSite: 'Lax',
    expires,
  });
}

export async function destroySession(c: Context<AppEnv>): Promise<void> {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) await run(c.env.DB, 'DELETE FROM sessions WHERE id = ?', await sha256Hex(token));
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
}

/** Revoke every session (and optionally API tokens) for a user, e.g. after a password change. */
export async function revokeUserSessions(db: D1Database, userId: number): Promise<void> {
  await run(db, 'DELETE FROM sessions WHERE user_id = ?', userId);
}

/** The database ID of this browser's session. */
export async function sessionId(c: Context<AppEnv>): Promise<string | null> {
  const token = c.var.authMethod === 'session' ? getCookie(c, SESSION_COOKIE) : undefined;
  return token ? sha256Hex(token) : null;
}

/** Whether this browser's owner proved who they are in the last few minutes. */
export async function recentlyConfirmed(c: Context<AppEnv>): Promise<boolean> {
  const id = await sessionId(c);
  if (!id) return false;
  const row = await first<{ at: string }>(c.env.DB, 'SELECT COALESCE(auth_at, created_at) AS at FROM sessions WHERE id = ?', id);
  return !!row && Date.parse(row.at) > Date.now() - RECENT_MINUTES * 60_000;
}

/** Changing how someone signs in needs more than an open session, which may be on a borrowed or stolen browser. */
export async function requireRecent(c: Context<AppEnv>): Promise<void> {
  if (!(await recentlyConfirmed(c))) {
    throw new HTTPException(403, { message: 'Confirm it’s you first', cause: { code: 'confirm_identity' } });
  }
}

export async function markConfirmed(c: Context<AppEnv>): Promise<void> {
  const id = await sessionId(c);
  if (id) await run(c.env.DB, 'UPDATE sessions SET auth_at = ? WHERE id = ?', nowIso(), id);
}

type UserRow = SessionUser & { is_active: number };

/** Populates c.var.user from the session cookie or an Authorization: Bearer pk_… token. */
export const loadUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set('user', null);
  c.set('readOnly', false);
  c.set('authMethod', null);

  const auth = c.req.header('Authorization');
  if (auth?.startsWith('Bearer ')) {
    const raw = auth.slice(7).trim();
    const row = await first<UserRow & { token_id: number; read_only: number; last_used_at: string | null }>(
      c.env.DB,
      `SELECT u.id, u.username, u.email, u.role, u.is_active, t.id AS token_id, t.read_only, t.last_used_at
         FROM api_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = ? AND t.revoked = 0`,
      await sha256Hex(raw),
    );
    if (row && row.is_active) {
      c.set('user', { id: row.id, username: row.username, email: row.email, role: row.role });
      c.set('readOnly', !!row.read_only);
      c.set('authMethod', 'token');
      // Record usage at most every 5 minutes so busy MCP clients don't write on every call.
      if (!row.last_used_at || Date.parse(row.last_used_at) < Date.now() - 300_000) {
        c.executionCtx.waitUntil(run(c.env.DB, 'UPDATE api_tokens SET last_used_at = ? WHERE id = ?', nowIso(), row.token_id));
      }
    }
    return next();
  }

  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const id = await sha256Hex(token);
    const row = await first<UserRow & { expires_at: string; last_seen_at: string | null }>(
      c.env.DB,
      `SELECT u.id, u.username, u.email, u.role, u.is_active, s.expires_at, s.last_seen_at
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = ?`,
      id,
    );
    if (row && row.is_active && row.expires_at > nowIso()) {
      c.set('user', { id: row.id, username: row.username, email: row.email, role: row.role });
      c.set('authMethod', 'session');
      // Touch at most hourly to keep writes low.
      if (!row.last_seen_at || Date.parse(row.last_seen_at) < Date.now() - 3600_000) {
        c.executionCtx.waitUntil(run(c.env.DB, 'UPDATE sessions SET last_seen_at = ? WHERE id = ?', nowIso(), id));
      }
    }
  }
  return next();
};

/** Require a signed-in user with at least `role`. Write methods are refused for read-only tokens. */
export function requireRole(role: Role): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.var.user;
    if (!user) throw new HTTPException(401, { message: 'Sign in required' });
    if (!roleAtLeast(user.role, role)) forbidden(`Requires ${role} role`);
    if (c.var.readOnly && c.req.method !== 'GET' && c.req.method !== 'HEAD') forbidden('This API token is read-only');
    return next();
  };
}

/**
 * Refuse API tokens: account management, restores and token management need an admin signed in
 * in the browser, so a leaked token can't create users, change passwords or replace the database.
 */
export function requireSession(what: string): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.var.authMethod === 'token') forbidden(`${what} from the admin console; API tokens can't do this`);
    return next();
  };
}

/** CSRF defence for cookie-authenticated writes: require same-origin Origin/Sec-Fetch-Site. */
export const sameOrigin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const m = c.req.method;
  if (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS' && c.var.authMethod !== 'token') {
    const site = c.req.header('Sec-Fetch-Site');
    const origin = c.req.header('Origin');
    const self = new URL(c.req.url).origin;
    const ok = site ? site === 'same-origin' || site === 'none' : origin ? origin === self : false;
    if (!ok) forbidden('Cross-site request refused');
  }
  return next();
};
