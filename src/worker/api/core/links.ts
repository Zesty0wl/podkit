/** One-time invite and reset links. */
import { randomToken, sha256Hex } from '../../lib/crypto';
import { run } from '../../lib/db';
import { toIso } from '../../lib/time';

const INVITE_DAYS = 7;
const RESET_HOURS = 24;

/** Create a one-time link; earlier unused links for the user stop working. */
export async function createLink(c: { env: Env; req: { url: string } }, userId: number, purpose: 'invite' | 'reset') {
  const token = randomToken(32);
  const expires = toIso(new Date(Date.now() + (purpose === 'invite' ? INVITE_DAYS * 86400_000 : RESET_HOURS * 3600_000)));
  await run(c.env.DB, 'DELETE FROM user_tokens WHERE user_id = ? AND used_at IS NULL', userId);
  await run(c.env.DB, 'INSERT INTO user_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)', await sha256Hex(token), userId, purpose, expires);
  return { url: `${new URL(c.req.url).origin}/admin/password/${token}`, purpose, expires_at: expires };
}
