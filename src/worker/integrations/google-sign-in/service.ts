/**
 * "Sign in with Google" for the admin console (OpenID Connect, authorization code flow + PKCE).
 *
 * Off by default. It never creates accounts: Google proves which email address someone owns, and
 * that address must already belong to an active PodKit user. Settings document `google_sign_in`:
 * enabled, client_id, client_secret_enc.
 */
import { decryptString, encryptString, randomToken, safeEqual, toB64Url } from '../../lib/crypto';
import { getSetting, openSecret, setSetting } from '../../lib/settings';

const KEY = 'google_sign_in';
export const START_PATH = '/admin/auth/google/start';
export const CALLBACK_PATH = '/admin/auth/google/callback';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
export const FLOW_SECONDS = 10 * 60;
const CLOCK_SKEW_SECONDS = 60;

export interface GoogleSignInSettings {
  enabled?: boolean;
  client_id?: string;
  client_secret_enc?: unknown;
}

export const getGoogleSignIn = (db: D1Database) => getSetting<GoogleSignInSettings>(db, KEY, {});
export const saveGoogleSignIn = (db: D1Database, s: GoogleSignInSettings) => setSetting(db, KEY, s);

export function isGoogleSignInOn(s: GoogleSignInSettings): boolean {
  return !!(s.enabled && s.client_id && s.client_secret_enc);
}

/** Only ever send people back to a console page on this site. */
export function safeNext(next: string | undefined | null): string {
  if (!next || !/^\/admin(?:[/?]|$)/.test(next) || /[\\\u0000-\u001f]/.test(next)) return '/admin';
  const url = new URL(next, 'https://podkit.invalid');
  if (url.origin !== 'https://podkit.invalid' || !/^\/admin(?:\/|$)/.test(url.pathname)) return '/admin';
  if (/^\/admin\/(?:login|auth)(?:\/|$)/.test(url.pathname)) return '/admin';
  return url.pathname + url.search;
}

/** What the browser must bring back from Google. Kept in a short-lived, encrypted, HttpOnly cookie. */
export interface Flow {
  state: string;
  nonce: string;
  verifier: string;
  next: string;
  exp: number;
}

export function newFlow(next: string | undefined, now = Date.now()): Flow {
  return { state: randomToken(24), nonce: randomToken(24), verifier: randomToken(48), next: safeNext(next), exp: Math.floor(now / 1000) + FLOW_SECONDS };
}

export const sealFlow = (env: Env, flow: Flow) => encryptString(env.SECRET_KEY, `google-sign-in:${JSON.stringify(flow)}`);

/** The flow this browser started, or null when it is missing, altered, expired or for another state. */
export async function openFlow(env: Env, cookie: string | undefined, state: string | undefined, now = Date.now()): Promise<Flow | null> {
  if (!cookie || !state) return null;
  try {
    const text = await decryptString(env.SECRET_KEY, cookie);
    if (!text.startsWith('google-sign-in:')) return null;
    const flow = JSON.parse(text.slice('google-sign-in:'.length)) as Flow;
    return safeEqual(flow.state, state) && flow.exp * 1000 >= now ? flow : null;
  } catch {
    return null;
  }
}

export async function authUrl(clientId: string, redirectUri: string, flow: Flow): Promise<string> {
  const challenge = toB64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(flow.verifier)));
  return `${AUTH_URL}?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email',
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  })}`;
}

export interface IdClaims {
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  nonce?: unknown;
  email?: unknown;
  email_verified?: unknown;
  hd?: unknown;
}

function decodeClaims(idToken: string): IdClaims {
  const part = idToken.split('.')[1] ?? '';
  const bytes = Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as IdClaims;
}

/**
 * The verified email address in Google's claims; throws when anything doesn't add up.
 *
 * Google only vouches for who controls an address *today* when it runs the mailbox: a Gmail address,
 * or a Google Workspace one (which carries `hd`). A Google account opened with some other provider's
 * address was verified once and may since have changed hands, so it isn't accepted.
 */
export function emailFromClaims(claims: IdClaims, clientId: string, nonce: string, now = Date.now()): string {
  if (!ISSUERS.includes(String(claims.iss))) throw new Error('unexpected issuer');
  if (claims.aud !== clientId) throw new Error('unexpected audience');
  if (typeof claims.exp !== 'number' || (claims.exp + CLOCK_SKEW_SECONDS) * 1000 < now) throw new Error('expired ID token');
  if (typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, nonce)) throw new Error('nonce mismatch');
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (!email || claims.email_verified !== true) throw new Error('email address not verified by Google');
  const workspace = typeof claims.hd === 'string' && claims.hd !== '';
  if (!workspace && !email.endsWith('@gmail.com')) throw new Error('email address not hosted by Google');
  return email;
}

/**
 * Swap the code for an ID token and return the verified email. The token comes straight from Google
 * over TLS in reply to our own request, so OpenID Connect (Core 3.1.3.7) lets TLS stand in for
 * checking its signature. Never reuse this for a token that arrived through the browser.
 */
export async function verifiedEmail(env: Env, s: GoogleSignInSettings, code: string, redirectUri: string, flow: Flow): Promise<string> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: s.client_id ?? '',
      client_secret: (await openSecret(env, s.client_secret_enc)) ?? '',
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: flow.verifier,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as { id_token?: unknown; error?: unknown };
  if (!res.ok || typeof data.id_token !== 'string') throw new Error(`Google refused the sign-in: ${String(data.error ?? `HTTP ${res.status}`).slice(0, 100)}`);
  return emailFromClaims(decodeClaims(data.id_token), s.client_id ?? '', flow.nonce);
}
