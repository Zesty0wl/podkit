/**
 * Google and Apple for the admin console (OpenID Connect, authorization code flow).
 *
 * What the browser must bring back (state, nonce, PKCE verifier) lives in a short-lived, encrypted,
 * HttpOnly cookie. ID tokens are checked against the provider's published keys.
 */
import { SignJWT, createRemoteJWKSet, importPKCS8, jwtVerify, type JWTPayload } from 'jose';
import { decryptString, encryptString, randomToken, safeEqual, toB64Url } from '../lib/crypto';
import { openSecret } from '../lib/settings';
import type { AppleSettings, GoogleSettings, Provider, SignInConfig } from './settings';

const APPLE = 'https://appleid.apple.com';
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const appleKeys = createRemoteJWKSet(new URL(`${APPLE}/auth/keys`));
export const FLOW_SECONDS = 10 * 60;

export const AUTH_PATH = '/admin/auth';
export const callbackPath = (p: Provider) => `${AUTH_PATH}/${p}/callback`;

/** Only ever send people back to a console page on this site. */
export function safeNext(next: string | undefined | null): string {
  if (!next || next.length > 1000 || !/^\/admin(?:[/?]|$)/.test(next) || /[\\\u0000-\u001f]/.test(next)) return '/admin';
  const url = new URL(next, 'https://podkit.invalid');
  if (url.origin !== 'https://podkit.invalid' || !/^\/admin(?:\/|$)/.test(url.pathname)) return '/admin';
  if (/^\/admin\/(?:login|auth|email-link|recover)(?:\/|$)/.test(url.pathname)) return '/admin';
  return url.pathname + url.search;
}

/* ---- The round trip ---- */

/**
 * signin: anyone. connect: add this account to the signed-in user. confirm: the signed-in user proves
 * it's them. invite: use a one-time invite or reset link, connecting this account to its user.
 */
export type Intent = 'signin' | 'connect' | 'confirm' | 'invite';

export interface Flow {
  provider: Provider;
  intent: Intent;
  state: string;
  nonce: string;
  verifier: string;
  next: string;
  exp: number;
  /** connect, confirm: who started it. */
  user?: number;
  /** invite: the link's token. */
  invite?: string;
}

export function newFlow(f: Pick<Flow, 'provider' | 'intent' | 'user' | 'invite'> & { next?: string }, now = Date.now()): Flow {
  return { ...f, state: randomToken(24), nonce: randomToken(24), verifier: randomToken(48), next: safeNext(f.next), exp: Math.floor(now / 1000) + FLOW_SECONDS };
}

const PREFIX = 'sign-in-flow:';
export const sealFlow = (env: Env, flow: Flow) => encryptString(env.SECRET_KEY, PREFIX + JSON.stringify(flow));

/** The flow in this browser's cookie, or null when it is missing, altered or expired. */
export async function openFlow(env: Env, provider: Provider, cookie: string | undefined, now = Date.now()): Promise<Flow | null> {
  if (!cookie) return null;
  try {
    const text = await decryptString(env.SECRET_KEY, cookie);
    if (!text.startsWith(PREFIX)) return null;
    const flow = JSON.parse(text.slice(PREFIX.length)) as Flow;
    return flow.provider === provider && flow.exp * 1000 >= now ? flow : null;
  } catch {
    return null;
  }
}

export const stateMatches = (flow: Flow, state: string | undefined) => !!state && safeEqual(flow.state, state);

export async function authUrl(s: SignInConfig, flow: Flow, origin: string): Promise<string> {
  const redirect_uri = origin + callbackPath(flow.provider);
  if (flow.provider === 'apple') {
    // Apple only shares the email address when it can POST the answer back.
    return `${APPLE}/auth/authorize?${new URLSearchParams({
      client_id: s.apple.services_id!, redirect_uri, response_type: 'code', response_mode: 'form_post', scope: 'email', state: flow.state, nonce: flow.nonce,
    })}`;
  }
  const challenge = toB64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(flow.verifier)));
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: s.google.client_id!, redirect_uri, response_type: 'code', scope: 'openid email', state: flow.state, nonce: flow.nonce,
    code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account',
  })}`;
}

/* ---- The answer ---- */

export interface Profile {
  provider: Provider;
  subject: string;
  /** Verified by the provider; null when it isn't, or wasn't shared. */
  email: string | null;
  /**
   * The provider runs this mailbox, so it vouches for who has the address today. An account opened with
   * another provider's address was verified once and the address may since have changed hands, so it
   * must be connected by hand instead of matched by email.
   */
  hosted: boolean;
}

async function tokenRequest(url: string, form: Record<string, string>): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as { id_token?: unknown; error?: unknown };
  if (!res.ok || typeof data.id_token !== 'string') throw new Error(`refused the sign-in: ${String(data.error ?? `HTTP ${res.status}`).slice(0, 100)}`);
  return data.id_token;
}

/** Apple's client secret: a short-lived JWT signed with the team's key. Throws if the key is no good. */
export async function appleClientSecret(s: AppleSettings, privateKey: string): Promise<string> {
  const key = await importPKCS8(privateKey, 'ES256');
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: s.key_id! })
    .setIssuer(s.team_id!)
    .setSubject(s.services_id!)
    .setAudience(APPLE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}

function claimsToProfile(provider: Provider, claims: JWTPayload, nonce: string): Profile {
  if (typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, nonce)) throw new Error('nonce mismatch');
  if (!claims.sub) throw new Error('no account ID');
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  const email = verified && typeof claims.email === 'string' && claims.email ? claims.email.trim().toLowerCase() : null;
  const domain = email?.split('@').pop() ?? '';
  const hosted =
    provider === 'google'
      ? (typeof claims.hd === 'string' && claims.hd !== '') || domain === 'gmail.com' || domain === 'googlemail.com'
      : ['icloud.com', 'me.com', 'mac.com'].includes(domain);
  return { provider, subject: claims.sub, email, hosted: !!email && hosted };
}

/** Swap the code for an ID token and check it. Throws when anything doesn't add up. */
export async function fetchProfile(env: Env, s: SignInConfig, flow: Flow, code: string, origin: string): Promise<Profile> {
  const redirect_uri = origin + callbackPath(flow.provider);
  const check = { algorithms: ['RS256'], clockTolerance: 60, requiredClaims: ['exp', 'sub', 'nonce'] };
  if (flow.provider === 'apple') {
    const a = s.apple;
    const idToken = await tokenRequest(`${APPLE}/auth/token`, {
      code, client_id: a.services_id!, client_secret: await appleClientSecret(a, (await openSecret(env, a.private_key_enc)) ?? ''), redirect_uri, grant_type: 'authorization_code',
    });
    const { payload } = await jwtVerify(idToken, appleKeys, { ...check, issuer: APPLE, audience: a.services_id! });
    return claimsToProfile('apple', payload, flow.nonce);
  }
  const g: GoogleSettings = s.google;
  const idToken = await tokenRequest('https://oauth2.googleapis.com/token', {
    code, client_id: g.client_id!, client_secret: (await openSecret(env, g.client_secret_enc)) ?? '', redirect_uri, grant_type: 'authorization_code', code_verifier: flow.verifier,
  });
  const { payload } = await jwtVerify(idToken, googleKeys, { ...check, issuer: ['https://accounts.google.com', 'accounts.google.com'], audience: g.client_id! });
  return claimsToProfile('google', payload, flow.nonce);
}
