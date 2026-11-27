/**
 * Stats helpers for Zen briefs: small SQL queries against `downloads` plus formatting.
 * A "download" is a row with is_unique = 1, weighted by `views` (YouTube rows carry several).
 */
import { all, first } from '../../lib/db';
import { zonedParts } from '../../lib/time';
import { toHex } from '../../lib/crypto';

export const DL = 'is_unique = 1';
export const MEDIA = "source = 'media'";

/** /16 network for IPv4 ("64.110"), first three hextets for IPv6, in SQL. */
const V4_NET = `substr(ip, 1, instr(ip, '.') + instr(substr(ip, instr(ip, '.') + 1), '.') - 1)`;
const V6_R1 = `substr(ip, instr(ip, ':') + 1)`;
const V6_NET = `substr(ip, 1, instr(ip, ':') + instr(${V6_R1}, ':') + instr(substr(${V6_R1}, instr(${V6_R1}, ':') + 1), ':') - 1)`;
export const NET_SQL = `(CASE WHEN instr(ip, ':') > 0 THEN ${V6_NET} ELSE ${V4_NET} END)`;

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function weekday(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
}

export function median(values: (number | null | undefined)[]): number | null {
  const v = values.filter((x): x is number => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export function fmt(n: number | null | undefined): string {
  return n === null || n === undefined ? '–' : Math.round(n).toLocaleString('en-GB');
}

export function pct(part: number, whole: number): string {
  return whole ? `${Math.round((part / whole) * 100)}%` : '0%';
}

export function pctChange(now: number, before: number): number | null {
  return before ? ((now - before) / before) * 100 : null;
}

export function signedPct(v: number | null): string {
  const n = Math.round(v ?? 0);
  return `${n >= 0 ? '+' : ''}${n}%`;
}

export function shortUa(ua: string | null | undefined, n = 70): string {
  const s = ua || '(none)';
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

/** Markdown table; '|' in cells is replaced so outsider-controlled text can't break the layout. */
export function mdTable(headers: string[], rows: (string | number | null | undefined)[][]): string {
  if (!rows.length) return '(none)';
  const cell = (c: string | number | null | undefined) => String(c ?? '').replace(/\|/g, '/').replace(/\s*\n\s*/g, ' ');
  return [
    `| ${headers.join(' | ')} |`,
    `|${headers.map(() => '---').join('|')}|`,
    ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
  ].join('\n');
}

export function platformLabel(key: string | null | undefined): string {
  if (!key) return 'Other';
  return key
    .split(/[_-]/)
    .map((w) => (w.length <= 3 && w === w.toLowerCase() && /^(ios|tv|cli|api|rss)$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

/** Network label as shown to the model: "64.110.x.x" or "2a01:4f8:c17::/48". */
export function netLabel(net: string | null | undefined): string {
  if (!net) return '?';
  return net.includes(':') ? `${net}::/48` : `${net}.x.x`;
}

const hmacKeys = new Map<string, Promise<CryptoKey>>();
function hmacKey(secret: string): Promise<CryptoKey> {
  let k = hmacKeys.get(secret);
  if (!k) {
    k = crypto.subtle.importKey('raw', new TextEncoder().encode(`ip-mask:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    hmacKeys.set(secret, k);
  }
  return k;
}

/**
 * Mask a listener IP before it is sent to an AI provider: keeps the network (enough to group and
 * discuss) plus a keyed hash (stable, not reversible). "64.110.207.x#3f9a2c1e".
 */
export async function maskIp(secret: string, ip: string): Promise<string> {
  if (!ip) return '(none)';
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(ip));
  const tag = toHex(sig).slice(0, 8);
  if (ip.includes(':')) return `${ip.split(':').slice(0, 3).join(':')}::x#${tag}`;
  const p = ip.split('.');
  return `${p.slice(0, 3).join('.')}.x#${tag}`;
}

export function netOf(ip: string): string {
  if (!ip) return '';
  if (ip.includes(':')) return ip.split(':').slice(0, 3).join(':');
  return ip.split('.').slice(0, 2).join('.');
}

export interface Totals {
  downloads: number;
  ips: number;
  youtube: number;
}

export async function totals(db: D1Database, start: string, end: string): Promise<Totals> {
  const r = await first<Totals>(
    db,
    `SELECT COALESCE(SUM(views), 0) AS downloads,
            COUNT(DISTINCT CASE WHEN ${MEDIA} THEN ip END) AS ips,
            COALESCE(SUM(CASE WHEN source = 'youtube' THEN views END), 0) AS youtube
       FROM downloads WHERE ${DL} AND date BETWEEN ? AND ?`,
    start,
    end,
  );
  return r ?? { downloads: 0, ips: 0, youtube: 0 };
}

/** First and last stats dates (show-local), or null when there is no data. */
export async function dataBounds(db: D1Database): Promise<{ start: string; end: string } | null> {
  const r = await first<{ s: string | null; e: string | null }>(db, `SELECT MIN(date) AS s, MAX(date) AS e FROM downloads WHERE ${DL}`);
  return r?.s && r.e ? { start: r.s, end: r.e } : null;
}

export interface EpisodeLite {
  id: number;
  title: string;
  slug: string;
  status: string;
  published_at: string | null;
  /** Show-local release date (YYYY-MM-DD). */
  pub: string | null;
}

export async function loadEpisodes(db: D1Database, tz: string): Promise<EpisodeLite[]> {
  const rows = await all<Omit<EpisodeLite, 'pub'>>(db, 'SELECT id, title, slug, status, published_at FROM episodes ORDER BY published_at DESC, id DESC');
  return rows.map((r) => ({ ...r, pub: r.published_at ? zonedParts(new Date(r.published_at), tz).date : null }));
}

export function isLive(e: EpisodeLite, nowIso: string): boolean {
  return e.status === 'published' || (e.status === 'scheduled' && !!e.published_at && e.published_at <= nowIso);
}

export interface LaunchRow {
  id: number;
  title: string;
  pub: string;
  day_1: number | null;
  day_7: number | null;
  day_30: number | null;
  day_90: number | null;
  total: number;
  last90: number;
  youtube: number;
}

/**
 * Downloads in each live episode's first 1/7/30/90 days (null when the window hasn't closed),
 * plus total, last-90-day and YouTube counts. Newest first.
 */
export async function launchTable(db: D1Database, episodes: EpisodeLite[], today: string): Promise<LaunchRow[]> {
  const live = episodes.filter((e) => e.pub);
  if (!live.length) return [];
  const since90 = addDays(today, -89);
  const rows = await all<{ id: number; d1: number; d7: number; d30: number; d90: number; total: number; last90: number; yt: number }>(
    db,
    `WITH eps AS (SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.pub') AS pub FROM json_each(?))
     SELECT e.id,
            COALESCE(SUM(CASE WHEN d.date >= e.pub AND d.date < date(e.pub, '+1 day') THEN d.views END), 0) AS d1,
            COALESCE(SUM(CASE WHEN d.date >= e.pub AND d.date < date(e.pub, '+7 day') THEN d.views END), 0) AS d7,
            COALESCE(SUM(CASE WHEN d.date >= e.pub AND d.date < date(e.pub, '+30 day') THEN d.views END), 0) AS d30,
            COALESCE(SUM(CASE WHEN d.date >= e.pub AND d.date < date(e.pub, '+90 day') THEN d.views END), 0) AS d90,
            COALESCE(SUM(d.views), 0) AS total,
            COALESCE(SUM(CASE WHEN d.date >= ? THEN d.views END), 0) AS last90,
            COALESCE(SUM(CASE WHEN d.source = 'youtube' THEN d.views END), 0) AS yt
       FROM eps e LEFT JOIN downloads d ON d.episode_id = e.id AND d.${DL}
      GROUP BY e.id`,
    JSON.stringify(live.map((e) => ({ id: e.id, pub: e.pub }))),
    since90,
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const closed = (pub: string, n: number) => addDays(pub, n - 1) <= today;
  return live
    .map((e) => {
      const r = byId.get(e.id);
      const pub = e.pub as string;
      return {
        id: e.id,
        title: e.title,
        pub,
        day_1: r && closed(pub, 1) ? r.d1 : null,
        day_7: r && closed(pub, 7) ? r.d7 : null,
        day_30: r && closed(pub, 30) ? r.d30 : null,
        day_90: r && closed(pub, 90) ? r.d90 : null,
        total: r?.total ?? 0,
        last90: r?.last90 ?? 0,
        youtube: r?.yt ?? 0,
      };
    })
    .sort((a, b) => (a.pub < b.pub ? 1 : a.pub > b.pub ? -1 : b.id - a.id));
}

/**
 * First month whose counts look like the show's real audience (a show migrated from another
 * host has near-empty early months): the first month reaching a quarter of the median of the
 * last six full months.
 */
export async function representativeSince(db: D1Database, today: string): Promise<string | null> {
  const rows = await all<{ m: string; n: number }>(db, `SELECT substr(date, 1, 7) AS m, SUM(views) AS n FROM downloads WHERE ${DL} GROUP BY m ORDER BY m`);
  if (!rows.length) return null;
  const thisMonth = today.slice(0, 7);
  const full = rows.filter((r) => r.m < thisMonth).slice(-6).map((r) => r.n);
  if (!full.length) return `${rows[0].m}-01`;
  const threshold = (median(full) ?? 0) / 4;
  const hit = rows.find((r) => r.n >= threshold) ?? rows[0];
  return `${hit.m}-01`;
}
