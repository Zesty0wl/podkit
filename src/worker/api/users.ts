/**
 * /api/users (admin): accounts, roles, deactivation, and one-time invite / reset links.
 * Links are emailed when email sign-in is on; the admin can always copy them too.
 */
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types';
import { requireRole, requireSession, revokeUserSessions, type Role } from '../lib/auth';
import { hashPassword } from '../lib/crypto';
import { all, first, run } from '../lib/db';
import { logEvent } from '../lib/events';
import { badRequest, conflict, jsonBody, notFound } from '../lib/http';
import { nowIso } from '../lib/time';
import { sendMail } from '../sign-in/email';
import { signInMethods } from '../sign-in/settings';
import { checkEmail, checkPassword, checkUsername } from './auth';
import { createLink } from './core/links';
import { cleanLine } from './core/text';

const ROLES: Role[] = ['admin', 'editor', 'report'];

interface UserRow {
  id: number;
  username: string;
  email: string;
  role: Role;
  is_active: number;
  last_login_at: string | null;
  created_at: string;
  has_password: number;
  providers: string | null;
  link_purpose: string | null;
  link_expires_at: string | null;
}

const LIST_SQL = `
  SELECT u.id, u.username, u.email, u.role, u.is_active, u.last_login_at, u.created_at,
         (u.password_hash IS NOT NULL) AS has_password,
         (SELECT group_concat(provider) FROM user_identities i WHERE i.user_id = u.id) AS providers,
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
    providers: r.providers ? r.providers.split(',').sort().reverse() : [],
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

/** Create a one-time link and email it if we can. */
async function sendLink(c: Context<AppEnv>, user: { id: number; username: string; email: string }, purpose: 'invite' | 'reset') {
  const link = await createLink(c, user.id, purpose);
  const by = c.var.user!.username;
  const emailed = await sendMail(
    c.env,
    user.email,
    purpose === 'invite'
      ? { subject: `${by} invited you to PodKit`, lines: [`Hello ${user.username}. Use this link to set up how you sign in. It works once and lasts 7 days.`], button: { label: 'Accept the invite', url: link.url } }
      : { subject: 'Your PodKit sign-in link', lines: [`${by} made this link so you can get back in and choose how you sign in. It works once and lasts 24 hours.`, 'If you weren’t expecting it, ignore this email.'], button: { label: 'Get back in', url: link.url } },
  );
  return { ...link, emailed };
}

async function checkNewPassword(env: Env, v: unknown): Promise<string> {
  if (!(await signInMethods(env)).password) badRequest('Password sign-in is turned off');
  return checkPassword(v);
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
    const password = body.password ? await checkNewPassword(c.env, body.password) : null;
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
    const link = password ? null : await sendLink(c, { id: row!.id, username: name, email }, 'invite');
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
    const newEmail = next.email !== target.email.toLowerCase();
    const newPassword = body.password ? await checkNewPassword(c.env, body.password) : null;
    if (id === me.id) {
      if (newEmail) badRequest('Change your own email on the Account page');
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
    // The account may be moving to someone else: whoever used the old address must not keep a way in.
    if (newEmail) {
      await run(c.env.DB, 'DELETE FROM user_identities WHERE user_id = ?', id);
      await run(c.env.DB, 'DELETE FROM user_tokens WHERE user_id = ? AND used_at IS NULL', id);
    }
    if (newEmail || !next.is_active || next.role !== target.role) await revokeUserSessions(c.env.DB, id);
    if (!next.is_active) await run(c.env.DB, 'UPDATE api_tokens SET revoked = 1 WHERE user_id = ?', id);
    if (newPassword) {
      await run(c.env.DB, 'UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(newPassword), id);
      await revokeUserSessions(c.env.DB, id);
    }
    await logEvent(c.env.DB, 'users', `${me.username} updated ${next.username}`, { userId: me.id, data: { role: next.role, active: next.is_active, ...(newEmail ? { from: target.email, to: next.email } : {}) } });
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
    const link = await sendLink(c, target, target.last_login_at ? 'reset' : 'invite');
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
