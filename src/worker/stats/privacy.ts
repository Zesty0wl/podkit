/**
 * Listener privacy.
 *
 * Every download row gets a listener ID when it is recorded: a keyed hash (HMAC-SHA256 with the
 * deployment's SECRET_KEY, domain-separated with a "listener:" prefix) of the IP address and user
 * agent, cut to 12 hex characters. The same device and app keep the same ID for as long as the
 * deployment keeps its SECRET_KEY, so one listener can be followed across rows, and the stats count
 * listeners by it. Without the key the ID can't be turned back into an address.
 *
 * Alongside it each row stores a coarse `network` (IPv4 /16, the first three IPv6 hextets) for the
 * Networks view. The raw IP is kept for IP_RETENTION_HOURS only, for an admin looking into misuse
 * (an audited reveal), then blanked by the scrub (scrub.ts). Nothing else ever shows an address
 * or part of one.
 *
 * Stored listener values: 12 hex characters for audio requests, 'youtube' for YouTube view rows
 * (they carry no IP), '' for rows the scrub hasn't reached yet. Shown as "L-3f9a2c1e04b7".
 */
import { toHex } from '../lib/crypto';
import { cidrContains, ipToBigInt, parseCidr } from './classify';

/** How long a raw listener IP is kept. */
export const IP_RETENTION_HOURS = 24;
/** The listener value of YouTube view rows. */
export const YOUTUBE_LISTENER = 'youtube';

const enc = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let k = keys.get(secret);
  if (!k) {
    // Prefixed so the key is never empty (an empty HMAC key is refused, which would stop downloads being recorded).
    k = crypto.subtle.importKey('raw', enc.encode(`podkit:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keys.set(secret, k);
  }
  return k;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  return toHex(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(message)));
}

/** The stored listener ID for an IP address and user agent: 12 hex characters. */
export async function listenerHash(ip: string, userAgent: string, secret: string): Promise<string> {
  return (await hmacHex(secret, `listener:${ip}\n${userAgent}`)).slice(0, 12);
}

/** How a stored listener value is shown: "L-3f9a2c1e04b7"; YouTube rows and unscrubbed rows show nothing. */
export function listenerLabel(stored: string | null | undefined): string {
  return stored && /^[0-9a-f]{12}$/.test(stored) ? `L-${stored}` : '';
}

/** A listener ID as typed or pasted ("L-3f9a2c1e04b7" or the bare 12 hex characters), or null. */
export function parseListener(input: string | null | undefined): string | null {
  const m = /^(?:L-)?([0-9a-f]{12})$/i.exec((input ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}

/** Coarse network of an IP: "86.25" (IPv4 /16) or "2a02:c7c:1234" (first three IPv6 hextets); '' for anything else. */
export function networkOf(ip: string): string {
  const parsed = ipToBigInt(ip);
  if (!parsed) return '';
  if (!parsed.v6) return `${(parsed.value >> 24n) & 0xffn}.${(parsed.value >> 16n) & 0xffn}`;
  const groups: string[] = [];
  let v = parsed.value >> 80n;
  for (let i = 0; i < 3; i++) {
    groups.unshift((v & 0xffffn).toString(16));
    v >>= 16n;
  }
  return groups.join(':');
}

/** A stored network as shown: "86.25.x.x" or "2a02:c7c:1234::/48". */
export function networkLabel(net: string | null | undefined): string {
  if (!net) return '?';
  return net.includes(':') ? `${net}::/48` : `${net}.x.x`;
}

/** Oldest `ts` whose raw IP may still be held. */
export function ipCutoff(now: Date = new Date()): string {
  return new Date(now.getTime() - IP_RETENTION_HOURS * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const NON_GLOBAL = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10', '0.0.0.0/8', '::1/128', 'fc00::/7', 'fe80::/10']
  .map((c) => parseCidr(c)!)
  .filter(Boolean);

export function isPublicIp(ip: string): boolean {
  return !!ipToBigInt(ip) && !NON_GLOBAL.some((n) => cidrContains(n, ip));
}

/** Eight hex characters identifying `ip` for this deployment (no user agent; for free text such as the activity log). */
export async function ipHash(ip: string, secret: string): Promise<string> {
  return (await hmacHex(secret, `ip-mask:${ip}`)).slice(0, 8);
}

/** "IP-3f9a2c1e": no part of the address; private, loopback and non-IP values pass through. */
export async function maskIp(ip: string, secret: string): Promise<string> {
  if (!ip || !isPublicIp(ip)) return ip;
  return `IP-${await ipHash(ip, secret)}`;
}

/** Mask many IPs at once (deduplicated). */
export async function maskIps(ips: Iterable<string>, secret: string): Promise<Map<string, string>> {
  const unique = [...new Set(ips)];
  const masked = await Promise.all(unique.map((ip) => maskIp(ip, secret)));
  return new Map(unique.map((ip, i) => [ip, masked[i]]));
}
