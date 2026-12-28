/**
 * Emailed six-digit codes, and the link that goes with a sign-in code. Both work once, for 15 minutes.
 *
 * A code only works together with the ID given to the browser that asked for it, so asking for a code
 * for someone else's address neither cancels theirs nor lets anyone guess at it.
 */
import { hmacHex, randomToken, safeEqual } from '../lib/crypto';
import { first, run } from '../lib/db';
import { nowIso, toIso } from '../lib/time';

export const CODE_MINUTES = 15;
const TRIES = 5;
const PER_ADDRESS_HOUR = 5;
const PER_IP_HOUR = 30;

export type Purpose = 'signin' | 'confirm' | 'email_change';
export interface CodeRow {
  id: string;
  user_id: number | null;
  email: string;
  next_path: string | null;
}

function sixDigits(): string {
  const max = 4_294_000_000; // the largest multiple of 1,000,000 below 2^32, so every code is equally likely
  for (;;) {
    const [n] = crypto.getRandomValues(new Uint32Array(1));
    if (n < max) return String(n % 1_000_000).padStart(6, '0');
  }
}

const codeHash = (env: Env, id: string, code: string) => hmacHex(env.SECRET_KEY, `sign-in-code:${id}:${code}`);
const linkHash = (env: Env, token: string) => hmacHex(env.SECRET_KEY, `sign-in-link:${token}`);

/** Record a new code. Null when this address or IP has had too many in the last hour. */
export async function startCode(
  env: Env,
  o: { purpose: Purpose; email: string; userId: number | null; ip: string; next?: string },
): Promise<{ id: string; code: string; link: string } | null> {
  const id = randomToken(24);
  const code = sixDigits();
  const link = randomToken(32);
  const hourAgo = toIso(new Date(Date.now() - 3600_000));
  // Counted and added in one statement, so a burst of requests can't slip under the limits.
  const r = await run(
    env.DB,
    `INSERT INTO login_codes (id, purpose, user_id, email, code_hash, link_hash, next_path, ip, created_at, expires_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
      WHERE (SELECT COUNT(*) FROM login_codes WHERE email = ?4 AND created_at > ?11) < ${PER_ADDRESS_HOUR}
        AND (SELECT COUNT(*) FROM login_codes WHERE ip = ?8 AND created_at > ?11) < ${PER_IP_HOUR}`,
    id, o.purpose, o.userId, o.email, await codeHash(env, id, code), o.purpose === 'signin' ? await linkHash(env, link) : null, o.next ?? null, o.ip,
    nowIso(), toIso(new Date(Date.now() + CODE_MINUTES * 60_000)), hourAgo,
  );
  return r.meta.changes === 1 ? { id, code, link } : null;
}

const COLUMNS = 'id, user_id, email, next_path';

export async function checkCode(env: Env, purpose: Purpose, id: string, raw: string): Promise<CodeRow | null> {
  // Spend one of the tries before comparing, so parallel guesses can't get more than TRIES between them.
  const row = await first<CodeRow & { code_hash: string }>(
    env.DB,
    `UPDATE login_codes SET attempts = attempts + 1 WHERE id = ? AND purpose = ? AND used_at IS NULL AND expires_at > ? AND attempts < ${TRIES} RETURNING ${COLUMNS}, code_hash`,
    id, purpose, nowIso(),
  );
  if (!row || !safeEqual(await codeHash(env, id, raw.replace(/\D/g, '')), row.code_hash)) return null;
  const used = await run(env.DB, 'UPDATE login_codes SET used_at = ? WHERE id = ? AND used_at IS NULL', nowIso(), id);
  return used.meta.changes === 1 ? row : null;
}

export const checkLink = async (env: Env, token: string): Promise<CodeRow | null> =>
  first<CodeRow>(
    env.DB,
    `UPDATE login_codes SET used_at = ? WHERE link_hash = ? AND purpose = 'signin' AND used_at IS NULL AND expires_at > ? RETURNING ${COLUMNS}`,
    nowIso(), await linkHash(env, token), nowIso(),
  );
