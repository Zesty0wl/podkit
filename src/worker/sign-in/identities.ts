/** Google and Apple accounts connected to PodKit users, and one-time invite and reset links. */
import { sha256Hex } from '../lib/crypto';
import { all, first, run, stmt } from '../lib/db';
import { nowIso } from '../lib/time';
import type { Profile } from './providers';
import type { Provider } from './settings';

export interface IdentityUser {
  id: number;
  username: string;
  email: string;
  is_active: number;
}
export type Identity = { provider: Provider; email: string | null; created_at: string; last_used_at: string | null };

export const identitiesOf = (db: D1Database, userId: number) =>
  all<Identity>(db, 'SELECT provider, email, created_at, last_used_at FROM user_identities WHERE user_id = ? ORDER BY provider DESC', userId);

export const userByIdentity = (db: D1Database, p: Profile) =>
  first<IdentityUser>(db, 'SELECT u.id, u.username, u.email, u.is_active FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = ? AND i.subject = ?', p.provider, p.subject);

export const touchIdentity = (db: D1Database, p: Profile) =>
  run(db, 'UPDATE user_identities SET last_used_at = ?, email = COALESCE(?, email) WHERE provider = ? AND subject = ?', nowIso(), p.email, p.provider, p.subject);

/** gmail.com and googlemail.com are the same mailbox. */
function sameMailbox(email: string): [string, string] {
  const other = email.replace(/@(gmail|googlemail)\.com$/, (_, d) => (d === 'gmail' ? '@googlemail.com' : '@gmail.com'));
  return [email, other];
}

/** The one user with this address (none when a Gmail address could mean two of them). */
export async function userByMailbox(db: D1Database, email: string): Promise<IdentityUser | null> {
  const rows = await all<IdentityUser>(db, 'SELECT id, username, email, is_active FROM users WHERE email IN (?, ?)', ...sameMailbox(email));
  return rows.length === 1 ? rows[0] : null;
}

/** Connect a first account of this kind. False when the user or the account already has a different one. */
export async function connectFirst(db: D1Database, userId: number, p: Profile): Promise<boolean> {
  const r = await run(
    db,
    'INSERT INTO user_identities (user_id, provider, subject, email, last_used_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    userId, p.provider, p.subject, p.email, nowIso(),
  );
  return r.meta.changes === 1;
}

/** Connect an account, replacing the user's previous one of this kind. False when it is someone else's. */
export async function connect(db: D1Database, userId: number, p: Profile): Promise<boolean> {
  const owner = await userByIdentity(db, p);
  if (owner && owner.id !== userId) return false;
  await db.batch([
    stmt(db, 'DELETE FROM user_identities WHERE user_id = ? AND provider = ?', userId, p.provider),
    stmt(db, 'INSERT INTO user_identities (user_id, provider, subject, email, last_used_at) VALUES (?, ?, ?, ?, ?)', userId, p.provider, p.subject, p.email, nowIso()),
  ]);
  return true;
}

/* ---- One-time links (made in api/users.ts) ---- */

/** Whose live link this is. */
export const linkUser = async (db: D1Database, token: string) =>
  first<IdentityUser>(
    db,
    `SELECT u.id, u.username, u.email, u.is_active FROM user_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.used_at IS NULL AND t.expires_at > ? AND u.is_active = 1`,
    await sha256Hex(token),
    nowIso(),
  );

/** Use a link once, and cancel the user's other ones. False if it was used or expired meanwhile. */
export async function useLink(db: D1Database, token: string, userId: number): Promise<boolean> {
  const hash = await sha256Hex(token);
  const r = await run(db, 'UPDATE user_tokens SET used_at = ? WHERE token_hash = ? AND user_id = ? AND used_at IS NULL AND expires_at > ?', nowIso(), hash, userId, nowIso());
  if (r.meta.changes !== 1) return false;
  await run(db, 'DELETE FROM user_tokens WHERE user_id = ? AND token_hash != ?', userId, hash);
  return true;
}
