/**
 * Listener IPs are personal data. Anything that leaves the stats module for someone below the
 * admin role (or for an AI provider) shows them masked: network prefix plus a short keyed hash,
 * e.g. "86.25.116.x#3f9a2c1e". The hash is stable for this deployment, so one listener can still
 * be followed across rows without revealing the address. Same format as Docker PodKit's log tools.
 */
import { toHex } from '../lib/crypto';
import { cidrContains, ipToBigInt, parseCidr } from './classify';

const enc = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let k = keys.get(secret);
  if (!k) {
    k = crypto.subtle.importKey('raw', enc.encode(`listener-mask:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keys.set(secret, k);
  }
  return k;
}

const NON_GLOBAL = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10', '0.0.0.0/8', '::1/128', 'fc00::/7', 'fe80::/10']
  .map((c) => parseCidr(c)!)
  .filter(Boolean);

export function isPublicIp(ip: string): boolean {
  return !!ipToBigInt(ip) && !NON_GLOBAL.some((n) => cidrContains(n, ip));
}

/** Eight hex characters identifying `ip` for this deployment. */
export async function ipHash(ip: string, secret: string): Promise<string> {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(ip));
  return toHex(sig).slice(0, 8);
}

/** Network prefix of an IP: first three octets (IPv4) or first three hextets (IPv6). */
export function ipPrefix(ip: string): string {
  const parsed = ipToBigInt(ip);
  if (!parsed) return ip;
  if (!parsed.v6) return ip.split('.').slice(0, 3).join('.') + '.x';
  const groups: string[] = [];
  let v = parsed.value;
  for (let i = 0; i < 8; i++) {
    groups.unshift((v & 0xffffn).toString(16));
    v >>= 16n;
  }
  return groups.slice(0, 3).join(':') + '::x';
}

/** "86.25.116.x#3f9a2c1e"; private, loopback and non-IP values (e.g. "youtube") pass through. */
export async function maskIp(ip: string, secret: string): Promise<string> {
  if (!ip || !isPublicIp(ip)) return ip;
  return `${ipPrefix(ip)}#${await ipHash(ip, secret)}`;
}

/** Mask many IPs at once (deduplicated). */
export async function maskIps(ips: Iterable<string>, secret: string): Promise<Map<string, string>> {
  const unique = [...new Set(ips)];
  const masked = await Promise.all(unique.map((ip) => maskIp(ip, secret)));
  return new Map(unique.map((ip, i) => [ip, masked[i]]));
}
