/**
 * /api/users (admin): accounts, roles, deactivation, and one-time invite / reset links.
 * There is no email sending: the admin copies the link and passes it on.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireRole, requireSession, revokeUserSessions, type Role } from '../lib/auth';
import { hashPassword, randomToken, sha256Hex } from '../lib/crypto';
import { all, first, run } from '../lib/db';
import { logEvent } from '../lib/events';
import { badRequest, conflict, jsonBody, notFound } from '../lib/http';
import { nowIso, toIso } from '../lib/time';
import { checkEmail, checkPassword, checkUsername } from './auth';
import { cleanLine } from './core/text';

const ROLES: Role[] = ['admin', 'editor', 'report'];
const INVITE_DAYS = 7;
const RESET_HOURS = 24;

interface UserRow {
  id: number;
  username: string;
  email: string;
  role: Role;
  is_active: number;
  last_login_at: string | null;
  created_at: string;
  has_password: number;
  link_purpose: string | null;
  link_expires_at: string | null;
}

const LIST_SQL = `
  SELECT u.id, u.username, u.email, u.role, u.is_active, u.last_login_at, u.created_at,
         (u.password_hash IS NOT NULL) AS has_password,
         (SELECT purpose FROM user_tokens t WHERE t.user_id = u.id AND t.used_at IS NULL AND t.expires_at > ?
            ORDER BY t.created_at DESC LIMIT 1) AS link_purpose,
         (SELECT expires_at FROM user_tokens t WHERE t.user_id = u.id AND t.used_at IS NULL AND t.expires_at > ?
            ORDER BY t.created_at DESC LIMIT 1) AS link_expires_at
    FROM users u`;

function shape(r: UserRow) {
  return {
    id: r.id,
    username: r.username,
    email: r.email,
    role: r.role,
    is_active: !!r.is_active,
    last_login_at: r.last_login_at,
    created_at: r.created_at,
    has_password: !!r.has_password,
    pending_link: r.link_purpose ? { purpose: r.link_purpose, expires_at: r.link_expires_at } : null,
  };
}

async function getUser(db: D1Database, id: number) {
  const now = nowIso();
  const r = await first<UserRow>(db, `${LIST_SQL} WHERE u.id = ?`, now, now, id);
  if (!r) notFound('User not found');
  return r!;
}

async function activeAdmins(db: D1Database, exceptId?: number): Promise<number> {
  const r = await first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND is_active = 1 AND id != ?`, exceptId ?? -1);
  return r?.n ?? 0;
}

/** Create a one-time link; earlier unused links for the user stop working. */
async function createLink(c: { env: Env; req: { url: string } }, userId: number, purpose: 'invite' | 'reset') {
  const token = randomToken(32);
  const expires = new Date(Date.now() + (purpose === 'invite' ? INVITE_DAYS * 86400_000 : RESET_HOURS * 3600_000));
  await run(c.env.DB, 'DELETE FROM user_tokens WHERE user_id = ? AND used_at IS NULL', userId);
  await run(
    c.env.DB,
    'INSERT INTO user_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)',
    await sha256Hex(token),
    userId,
    purpose,
    toIso(expires),
  );
  return { url: `${new URL(c.req.url).origin}/admin/password/${token}`, purpose, expires_at: toIso(expires) };
}

function role(v: unknown): Role {
  if (!ROLES.includes(v as Role)) badRequest('Role must be admin, editor or report');
  return v as Role;
}

function username(v: unknown): string {
  return checkUsername(cleanLine(v, 60));
}

export const usersApi = new Hono<AppEnv>()
  .use('*', requireRole('admin'), requireSession('Manage users'))

  .get('/', async (c) => {
    const now = nowIso();
    const rows = await all<UserRow>(c.env.DB, `${LIST_SQL} ORDER BY u.created_at ASC, u.id ASC`, now, now);
    return c.json({ users: rows.map(shape), me: c.var.user!.id });
  })

  // Create a user. Without a password the response carries an invite link to pass on.
  .post('/', async (c) => {
    const body = await jsonBody<Record<string, unknown>>(c.req);
    const name = username(body.username);
    const email = checkEmail(body.email);
    const r = role(body.role ?? 'report');
    const password = body.password ? checkPassword(body.password) : null;
    const clash = await first<{ id: number }>(
      c.env.DB,
      'SELECT id FROM users WHERE username = ? COLLATE NOCASE OR email = ? OR email = ? COLLATE NOCASE OR username = ? COLLATE NOCASE',
      name,
      email,
      name,
      email,
    );
    if (clash) conflict('A user with that name or email already exists');
    const row = await first<{ id: number }>(
      c.env.DB,
      'INSERT INTO users (username, email, password_hash, role, created_by) VALUES (?, ?, ?, ?, ?) RETURNING id',
      name,
      email,
      password ? await hashPassword(password) : null,
      r,
      c.var.user!.id,
    );
    const link = password ? null : await createLink(c, row!.id, 'invite');
    await logEvent(c.env.DB, 'users', `${c.var.user!.username} created ${r} account ${name}`, { userId: c.var.user!.id });
    return c.json({ user: shape(await getUser(c.env.DB, row!.id)), link }, 201);
  })

  .patch('/:id', async (c) => {
    const id = Number(c.req.param('id'));
    const target = await getUser(c.env.DB, id);
    const body = await jsonBody<Record<string, unknown>>(c.req);
    const me = c.var.user!;
    const next = {
      username: body.username === undefined ? target.username : username(body.username),
      email: body.email === undefined ? target.email : checkEmail(body.email),
      role: body.role === undefined ? target.role : role(body.role),
      is_active: body.is_active === undefined ? !!target.is_active : !!body.is_active,
    };
    if (id === me.id) {
      if (body.password) badRequest('Change your own password on the Account page');
      if (next.role !== 'admin') badRequest('You cannot remove your own admin role');
      if (!next.is_active) badRequest('You cannot deactivate your own account');
    }
    if (target.role === 'admin' && target.is_active && (next.role !== 'admin' || !next.is_active) && (await activeAdmins(c.env.DB, id)) === 0) {
      badRequest('PodKit needs at least one active admin');
    }
    const clash = await first<{ id: number }>(
      c.env.DB,
      'SELECT id FROM users WHERE id != ? AND (username = ? COLLATE NOCASE OR email = ? OR email = ? COLLATE NOCASE OR username = ? COLLATE NOCASE)',
      id,
      next.username,
      next.email,
      next.username,
      next.email,
    );
    if (clash) conflict('Another user already has that name or email');
    await run(
      c.env.DB,
      'UPDATE users SET username = ?, email = ?, role = ?, is_active = ? WHERE id = ?',
      next.username,
      next.email,
      next.role,
      next.is_active ? 1 : 0,
      id,
    );
    if (!next.is_active || next.role !== target.role) await revokeUserSessions(c.env.DB, id);
    if (!next.is_active) await run(c.env.DB, 'UPDATE api_tokens SET revoked = 1 WHERE user_id = ?', id);
    if (body.password) {
      await run(c.env.DB, 'UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(checkPassword(body.password)), id);
      await revokeUserSessions(c.env.DB, id);
    }
    await logEvent(c.env.DB, 'users', `${me.username} updated ${next.username}`, { userId: me.id, data: { role: next.role, active: next.is_active } });
    return c.json({ user: shape(await getUser(c.env.DB, id)) });
  })

  .delete('/:id', async (c) => {
    const id = Number(c.req.param('id'));
    const target = await getUser(c.env.DB, id);
    const me = c.var.user!;
    if (id === me.id) badRequest('You cannot delete your own account');
    if (target.role === 'admin' && target.is_active && (await activeAdmins(c.env.DB, id)) === 0) {
      badRequest('PodKit needs at least one active admin');
    }
    await run(c.env.DB, 'DELETE FROM users WHERE id = ?', id);
    await logEvent(c.env.DB, 'users', `${me.username} deleted ${target.username}`, { userId: me.id });
    return c.json({ ok: true });
  })

  // New one-time link: an invite if the user never set a password, otherwise a reset.
  .post('/:id/link', async (c) => {
    const id = Number(c.req.param('id'));
    const target = await getUser(c.env.DB, id);
    if (!target.is_active) badRequest('Reactivate this account first');
    const link = await createLink(c, id, target.has_password ? 'reset' : 'invite');
    await logEvent(c.env.DB, 'users', `${c.var.user!.username} created a ${link.purpose} link for ${target.username}`, { userId: c.var.user!.id });
    return c.json({ link, user: shape(await getUser(c.env.DB, id)) });
  })

  .delete('/:id/link', async (c) => {
    const id = Number(c.req.param('id'));
    await run(c.env.DB, 'DELETE FROM user_tokens WHERE user_id = ? AND used_at IS NULL', id);
    return c.json({ user: shape(await getUser(c.env.DB, id)) });
  })

  // Sign the user out everywhere.
  .post('/:id/sessions/revoke', async (c) => {
    const id = Number(c.req.param('id'));
    await getUser(c.env.DB, id);
    await revokeUserSessions(c.env.DB, id);
    return c.json({ ok: true });
  });
