/** Signed OAuth `state` for the Google consent round trip: binds it to the admin and expires it. */
import { randomToken, safeEqual, toB64Url } from '../../lib/crypto';

const enc = new TextEncoder();
const STATE_TTL_SECONDS = 15 * 60;

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toB64Url(await crypto.subtle.sign('HMAC', key, enc.encode(`youtube-oauth-state:${message}`)));
}

export async function signState(env: Env, userId: number, now = Date.now()): Promise<string> {
  const body = `${userId}.${Math.floor(now / 1000) + STATE_TTL_SECONDS}.${randomToken(12)}`;
  return `${body}.${await hmac(env.SECRET_KEY, body)}`;
}

/** True when the state was signed by us for this user and hasn't expired. */
export async function verifyState(env: Env, state: string | undefined | null, userId: number, now = Date.now()): Promise<boolean> {
  const parts = (state ?? '').split('.');
  if (parts.length !== 4) return false;
  const [uid, exp, nonce, sig] = parts;
  if (!safeEqual(sig, await hmac(env.SECRET_KEY, `${uid}.${exp}.${nonce}`))) return false;
  if (Number(uid) !== userId) return false;
  return Number(exp) * 1000 >= now;
}
