/**
 * Evidence brief for the "explain my stats" analysis (port of Docker PodKit's stats_forensics).
 *
 * Aggregates alone can't separate listeners from scrapers, so the brief adds the forensic detail
 * an analyst would pull by hand: for every spike or dip, what drove it and how concentrated it
 * was; a scan for sources that behave nothing like listeners; a referrer audit; and the context
 * needed to explain real changes. Listener IPs are masked before anything is sent to a provider.
 */
import { all, first } from '../../lib/db';
import { zonedParts } from '../../lib/time';
import { getPodcast } from '../../lib/podcast';
import {
  DL, MEDIA, NET_SQL, addDays, fmt, isLive, launchTable, loadEpisodes, maskIp, mdTable, median, netLabel, netOf, pct,
  pctChange, platformLabel, shortUa, signedPct, totals, weekday, dataBounds,
} from './stats';

const SCAN_DAYS = 60;
const ANOMALY_DAYS = 45;
const MAX_ANOMALIES = 8;

export interface EvidenceSummary {
  downloads_30: number;
  suspect_30: number;
  anomalies: number;
  flagged_ips: number;
  flagged_networks: number;
}

interface DayRow {
  ip: string;
  episode_id: number | null;
  user_agent: string;
  country_code: string;
  ts: string;
  hour: number;
  referrer: string;
  platform: string;
  device_type: string;
  source: string;
  views: number;
}

async function suspectVolume(db: D1Database, start: string, end: string): Promise<{ downloads: number; ips: number }> {
  const r = await first<{ n: number; ips: number }>(
    db,
    `SELECT COALESCE(SUM(n), 0) AS n, COUNT(DISTINCT ip) AS ips FROM (
        SELECT ip, date, COUNT(*) AS n, COUNT(DISTINCT episode_id) AS e FROM downloads
         WHERE ${DL} AND ${MEDIA} AND date BETWEEN ? AND ? GROUP BY ip, date)
      WHERE e >= 10 OR n >= 15`,
    start,
    end,
  );
  return { downloads: r?.n ?? 0, ips: r?.ips ?? 0 };
}

async function listenerBaseline(db: D1Database, start: string, end: string) {
  const hist = await all<{ n: number; c: number }>(
    db,
    `SELECT n, COUNT(*) AS c FROM (SELECT COUNT(*) AS n FROM downloads WHERE ${DL} AND ${MEDIA} AND date BETWEEN ? AND ? GROUP BY ip, date)
      GROUP BY n ORDER BY n`,
    start,
    end,
  );
  const total = hist.reduce((s, h) => s + h.c, 0);
  if (!total) return null;
  const at = (q: number) => {
    const target = Math.floor(total * q);
    let seen = 0;
    for (const h of hist) {
      seen += h.c;
      if (seen > target) return h.n;
    }
    return hist[hist.length - 1].n;
  };
  return { median: at(0.5), p95: at(0.95), p99: at(0.99), ipDays: total };
}

function localTime(ts: string, tz: string): string {
  const p = zonedParts(new Date(ts), tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function minutesBetween(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 60000);
}

/** Concentration of one day's downloads (the fingerprint of a spike or dip). */
async function fingerprint(secret: string, rows: DayRow[], ages: Map<number, string>, day: string, tz: string) {
  const total = rows.reduce((s, r) => s + r.views, 0);
  const media = rows.filter((r) => r.source === 'media');
  const byIp = new Map<string, DayRow[]>();
  for (const r of media) (byIp.get(r.ip) ?? byIp.set(r.ip, []).get(r.ip)!).push(r);
  const ips = byIp.size;
  const topIps = [...byIp.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 3);
  const byNet = new Map<string, DayRow[]>();
  for (const r of media) {
    const n = netOf(r.ip);
    (byNet.get(n) ?? byNet.set(n, []).get(n)!).push(r);
  }
  const topNets = [...byNet.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 3);
  const hours = new Map<number, number>();
  for (const r of media) hours.set(r.hour, (hours.get(r.hour) ?? 0) + 1);
  const peak = [...hours.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;
  let sweeperIps = 0;
  let sweeperDownloads = 0;
  for (const list of byIp.values()) {
    if (new Set(list.map((r) => r.episode_id)).size >= 10) {
      sweeperIps++;
      sweeperDownloads += list.length;
    }
  }
  const episodes = new Set(rows.filter((r) => r.episode_id !== null).map((r) => r.episode_id));
  const cutoff = addDays(day, -30);
  const back = rows.filter((r) => r.episode_id !== null && (ages.get(r.episode_id) ?? '9999') < cutoff).reduce((s, r) => s + r.views, 0);
  const sorted = (xs: DayRow[]) => [...xs].sort((a, b) => (a.ts < b.ts ? -1 : 1));
  return {
    total,
    mediaDownloads: media.length,
    ips,
    perIp: ips ? Math.round((media.length / ips) * 100) / 100 : 0,
    distinctEpisodes: episodes.size,
    backShare: pct(back, total),
    peakHour: peak,
    sweeperIps,
    sweeperDownloads,
    topIps: await Promise.all(
      topIps.map(async ([ip, list]) => {
        const s = sorted(list);
        return {
          ip: await maskIp(secret, ip),
          downloads: list.length,
          episodes: new Set(list.map((r) => r.episode_id)).size,
          userAgents: new Set(list.map((r) => r.user_agent)).size,
          country: list[0].country_code || '??',
          first: localTime(s[0].ts, tz),
          last: localTime(s[s.length - 1].ts, tz),
          ua: shortUa(list[0].user_agent, 60),
          referrer: list[0].referrer || '-',
        };
      }),
    ),
    topNets: topNets.map(([net, list]) => ({
      net: netLabel(net),
      downloads: list.length,
      ips: new Set(list.map((r) => r.ip)).size,
      userAgents: new Set(list.map((r) => r.user_agent)).size,
      episodes: new Set(list.map((r) => r.episode_id)).size,
      countries: [...new Set(list.map((r) => r.country_code || '??'))].join(','),
    })),
  };
}

const DIMENSIONS = [
  ['episode', 'Episodes', 'CAST(episode_id AS TEXT)'],
  ['platform', 'Platforms', 'platform'],
  ['country', 'Countries', 'country_code'],
  ['device_type', 'Device types', 'device_type'],
  ['referrer', 'Referrers', "NULLIF(TRIM(referrer), '')"],
] as const;

/** That day vs the average of the 14 days before, for each dimension. */
async function explainDay(db: D1Database, day: string) {
  const start = addDays(day, -14);
  const sql = DIMENSIONS.map(
    ([dim, , expr]) =>
      `SELECT '${dim}' AS dim, ${expr} AS k,
              COALESCE(SUM(CASE WHEN date = ?1 THEN views END), 0) AS day,
              COALESCE(SUM(CASE WHEN date < ?1 THEN views END), 0) / 14.0 AS typical
         FROM downloads WHERE ${DL} AND date BETWEEN ?2 AND ?1 AND ${expr} IS NOT NULL GROUP BY ${expr}`,
  ).join(' UNION ALL ');
  return all<{ dim: string; k: string; day: number; typical: number }>(db, sql, day, start);
}

export async function buildEvidenceBrief(env: Env, now = new Date()): Promise<{ brief: string; summary: EvidenceSummary }> {
  const db = env.DB;
  const podcast = await getPodcast(db);
  const tz = podcast.timezone || 'Europe/London';
  const today = zonedParts(now, tz).date;
  const nowIso = now.toISOString();
  const d30 = addDays(today, -29);
  const d7 = addDays(today, -6);
  const p30s = addDays(today, -59);
  const p30e = addDays(today, -30);
  const p7s = addDays(today, -13);
  const p7e = addDays(today, -7);
  const scanStart = addDays(today, -(SCAN_DAYS - 1));
  const anomalyStart = addDays(today, -(ANOMALY_DAYS - 1));

  const episodes = await loadEpisodes(db, tz);
  const titleOf = new Map(episodes.map((e) => [e.id, e.title]));
  const ages = new Map(episodes.filter((e) => e.pub).map((e) => [e.id, e.pub as string]));
  const releasesByDay = new Map<string, string[]>();
  for (const e of episodes) {
    if (e.pub && isLive(e, nowIso)) (releasesByDay.get(e.pub) ?? releasesByDay.set(e.pub, []).get(e.pub)!).push(e.title);
  }

  const [t30, p30, t7, p7, suspect30, suspectPrev, baseline, unknownCountry, bounds] = await Promise.all([
    totals(db, d30, today),
    totals(db, p30s, p30e),
    totals(db, d7, today),
    totals(db, p7s, p7e),
    suspectVolume(db, d30, today),
    suspectVolume(db, p30s, p30e),
    listenerBaseline(db, scanStart, today),
    first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM downloads WHERE ${DL} AND ${MEDIA} AND date BETWEEN ? AND ? AND country_code = ''`, d30, today),
    dataBounds(db),
  ]);

  // Daily series with concentration columns (plus 14 days before the window for baselines).
  const seriesStart = addDays(anomalyStart, -14);
  const [daily, maxPerIp, topCountry] = await Promise.all([
    all<{ date: string; downloads: number; ips: number; yt: number }>(
      db,
      `SELECT date, SUM(views) AS downloads, COUNT(DISTINCT CASE WHEN ${MEDIA} THEN ip END) AS ips,
              COALESCE(SUM(CASE WHEN source = 'youtube' THEN views END), 0) AS yt
         FROM downloads WHERE ${DL} AND date BETWEEN ? AND ? GROUP BY date ORDER BY date`,
      seriesStart,
      today,
    ),
    all<{ date: string; n: number }>(
      db,
      `SELECT date, MAX(n) AS n FROM (SELECT date, ip, COUNT(*) AS n FROM downloads WHERE ${DL} AND ${MEDIA} AND date BETWEEN ? AND ? GROUP BY date, ip) GROUP BY date`,
      anomalyStart,
      today,
    ),
    all<{ date: string; cc: string; n: number }>(
      db,
      `SELECT date, cc, n FROM (
          SELECT date, COALESCE(NULLIF(country_code, ''), '??') AS cc, SUM(views) AS n,
                 ROW_NUMBER() OVER (PARTITION BY date ORDER BY SUM(views) DESC) AS rn
            FROM downloads WHERE ${DL} AND date BETWEEN ? AND ? GROUP BY date, cc) WHERE rn = 1`,
      anomalyStart,
      today,
    ),
  ]);
  const dayCount = new Map(daily.map((d) => [d.date, d.downloads]));
  const maxIpByDay = new Map(maxPerIp.map((r) => [r.date, r.n]));
  const countryByDay = new Map(topCountry.map((r) => [r.date, r]));

  // Spikes and dips: >= 1.75x or <= 0.5x the median of the 14 days before.
  const anomalies: { date: string; kind: 'spike' | 'dip'; downloads: number; typical: number }[] = [];
  for (let d = anomalyStart; d <= today; d = addDays(d, 1)) {
    const prior = Array.from({ length: 14 }, (_, i) => dayCount.get(addDays(d, -14 + i)) ?? 0);
    const typical = median(prior) ?? 0;
    const n = dayCount.get(d) ?? 0;
    if (typical < 5) continue;
    if (n >= typical * 1.75) anomalies.push({ date: d, kind: 'spike', downloads: n, typical });
    else if (n <= typical * 0.5 && d !== today) anomalies.push({ date: d, kind: 'dip', downloads: n, typical });
  }
  const shown = [...anomalies]
    .sort((a, b) => Math.abs(b.downloads - b.typical) - Math.abs(a.downloads - a.typical))
    .slice(0, MAX_ANOMALIES)
    .sort((a, b) => (a.date < b.date ? -1 : 1));

  const anomalyDetail = await Promise.all(
    shown.map(async (a) => {
      const [rows, dims] = await Promise.all([
        all<DayRow>(
          db,
          `SELECT ip, episode_id, user_agent, country_code, ts, hour, referrer, platform, device_type, source, views
             FROM downloads WHERE ${DL} AND date = ?`,
          a.date,
        ),
        explainDay(db, a.date),
      ]);
      return { a, fp: await fingerprint(env.SECRET_KEY, rows, ages, a.date, tz), dims };
    }),
  );

  // Sources that don't behave like listeners.
  const ipScan = await all<{ ip: string; total: number; peak: number; peak_eps: number; days: number }>(
    db,
    `WITH per AS (SELECT ip, date, COUNT(*) AS n, COUNT(DISTINCT episode_id) AS e FROM downloads
                   WHERE ${DL} AND ${MEDIA} AND date BETWEEN ? AND ? GROUP BY ip, date)
     SELECT ip, SUM(n) AS total, MAX(n) AS peak, MAX(e) AS peak_eps, COUNT(*) AS days FROM per
      GROUP BY ip HAVING MAX(e) >= 10 OR MAX(n) >= 15 ORDER BY total DESC LIMIT 15`,
    scanStart,
    today,
  );
  const ipDetail = ipScan.length
    ? await all<{ ip: string; user_agent: string; referrer: string; platform: string; country_code: string; date: string; n: number; complete: number; first_ts: string; last_ts: string }>(
        db,
        `SELECT ip, user_agent, referrer, platform, country_code, date, COUNT(*) AS n, SUM(is_complete) AS complete, MIN(ts) AS first_ts, MAX(ts) AS last_ts
           FROM downloads WHERE ${DL} AND ${MEDIA} AND date BETWEEN ? AND ? AND ip IN (${ipScan.map(() => '?').join(',')})
          GROUP BY ip, user_agent, referrer, platform, country_code, date`,
        scanStart,
        today,
        ...ipScan.map((r) => r.ip),
      )
    : [];
  const mode = <T extends string>(pairs: [T, number][]): T | '' => {
    const m = new Map<T, number>();
    for (const [k, n] of pairs) m.set(k, (m.get(k) ?? 0) + n);
    return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
  };
  const ipRows = await Promise.all(
    ipScan.map(async (r) => {
      const d = ipDetail.filter((x) => x.ip === r.ip);
      const dayTotals = new Map<string, { n: number; first: string; last: string }>();
      for (const x of d) {
        const cur = dayTotals.get(x.date) ?? { n: 0, first: x.first_ts, last: x.last_ts };
        cur.n += x.n;
        if (x.first_ts < cur.first) cur.first = x.first_ts;
        if (x.last_ts > cur.last) cur.last = x.last_ts;
        dayTotals.set(x.date, cur);
      }
      const peakDay = [...dayTotals.entries()].sort((a, b) => b[1].n - a[1].n)[0];
      const span = peakDay ? `${peakDay[0]} ${localTime(peakDay[1].first, tz)}–${localTime(peakDay[1].last, tz)} (${minutesBetween(peakDay[1].first, peakDay[1].last)} min)` : '';
      const complete = d.reduce((s, x) => s + (x.complete ?? 0), 0);
      return [
        await maskIp(env.SECRET_KEY, r.ip),
        d[0]?.country_code || '??',
        r.total,
        r.peak,
        r.peak_eps,
        r.days,
        new Set(d.map((x) => x.user_agent)).size,
        shortUa(mode(d.map((x) => [x.user_agent, x.n])), 55),
        mode(d.map((x) => [x.referrer || '-', x.n])) || '-',
        platformLabel(mode(d.map((x) => [x.platform, x.n]))),
        pct(complete, r.total),
        span,
      ];
    }),
  );

  const nets = await all<{ net: string; n: number; ips: number; uas: number; eps: number; days: number; peak: number; peak_day: string; countries: string; pairs: number }>(
    db,
    `WITH base AS (SELECT ${NET_SQL} AS net, ip, user_agent, episode_id, date, country_code FROM downloads
                    WHERE ${DL} AND ${MEDIA} AND date BETWEEN ? AND ?),
          per_day AS (SELECT net, date, COUNT(*) AS c FROM base GROUP BY net, date),
          peak AS (SELECT net, c AS peak, date AS peak_day FROM (
                     SELECT net, date, c, ROW_NUMBER() OVER (PARTITION BY net ORDER BY c DESC) AS rn FROM per_day) WHERE rn = 1)
     SELECT b.net, COUNT(*) AS n, COUNT(DISTINCT b.ip) AS ips, COUNT(DISTINCT b.user_agent) AS uas,
            COUNT(DISTINCT b.episode_id) AS eps, COUNT(DISTINCT b.date) AS days, MAX(p.peak) AS peak, MAX(p.peak_day) AS peak_day,
            GROUP_CONCAT(DISTINCT b.country_code) AS countries, COUNT(DISTINCT b.ip || '|' || b.user_agent) AS pairs
       FROM base b JOIN peak p ON p.net = b.net
      GROUP BY b.net HAVING COUNT(*) >= 25 ORDER BY n DESC LIMIT 40`,
    scanStart,
    today,
  );
  const netRows: (string | number)[][] = [];
  for (const r of nets) {
    const reasons: string[] = [];
    // A one-day burst only matters when its IPs fetch heavily too; release days look bursty.
    if (r.peak / r.n >= 0.5 && r.peak >= 25 && r.n / r.ips >= 2) reasons.push(`${pct(r.peak, r.n)} on ${r.peak_day}`);
    if (r.n / r.ips >= 5) reasons.push(`${Math.round(r.n / r.ips)} downloads per IP`);
    if (r.ips && r.pairs / r.ips >= 2) reasons.push(`each IP used ${(r.pairs / r.ips).toFixed(1)} user agents on average (${r.uas} distinct)`);
    if (r.eps >= 15 && r.days <= 3) reasons.push(`${r.eps} episodes in ${r.days} day(s)`);
    if (reasons.length) netRows.push([netLabel(r.net), r.countries || '', r.n, r.ips, r.uas, r.eps, r.days, reasons.join('; ')]);
  }
  const netScan = netRows.slice(0, 12);

  const [refs, outdated, outdatedUa, platformShift, countryShift] = await Promise.all([
    all<{ ref: string; n: number; ips: number; uas: number; days: number; countries: string; eps: number }>(
      db,
      `SELECT referrer AS ref, COUNT(*) AS n, COUNT(DISTINCT ip) AS ips, COUNT(DISTINCT user_agent) AS uas, COUNT(DISTINCT date) AS days,
              GROUP_CONCAT(DISTINCT country_code) AS countries, COUNT(DISTINCT episode_id) AS eps
         FROM downloads WHERE ${DL} AND date BETWEEN ? AND ? AND TRIM(referrer) NOT IN ('', '-')
        GROUP BY referrer ORDER BY n DESC LIMIT 15`,
      scanStart,
      today,
    ),
    first<{ n: number; ips: number }>(db, `SELECT COUNT(*) AS n, COUNT(DISTINCT ip) AS ips FROM downloads WHERE ${DL} AND ${MEDIA} AND date BETWEEN ? AND ? AND ${OUTDATED}`, scanStart, today),
    first<{ ua: string }>(db, `SELECT user_agent AS ua FROM downloads WHERE ${DL} AND ${MEDIA} AND date BETWEEN ? AND ? AND ${OUTDATED} GROUP BY user_agent ORDER BY COUNT(*) DESC LIMIT 1`, scanStart, today),
    shift(db, 'platform', d30, today, p30s),
    shift(db, "COALESCE(NULLIF(country_name, ''), NULLIF(country_code, ''), 'Unknown')", d30, today, p30s),
  ]);
  const refRows = refs.map((r) => {
    const notes: string[] = [];
    if (!r.ref.includes('://')) notes.push('no scheme (browsers send full URLs like https://www.google.com/)');
    if (r.ips === 1 && r.n >= 10) notes.push('single IP');
    if (r.eps >= 10 && r.days === 1) notes.push(`${r.eps} episodes in one day`);
    return [r.ref.slice(0, 60), r.n, r.ips, r.uas, r.days, r.countries || '', notes.join('; ') || '-'];
  });

  const launch = await launchTable(db, episodes.filter((e) => isLive(e, nowIso)), today);
  const prior20 = launch.slice(1, 21);
  const meds = {
    d1: median(prior20.map((r) => r.day_1)),
    d7: median(prior20.map((r) => r.day_7)),
    d30: median(prior20.map((r) => r.day_30)),
  };

  // ---- Write the brief ----
  const lines: string[] = [];
  const add = (s = '') => lines.push(s);
  const local = zonedParts(now, tz);
  add(`Generated ${local.date} ${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')} (${tz}). Show: ${podcast.title}.`);
  add(
    "Counts are unique downloads: one per IP + user agent + episode per day after bot filtering. YouTube views are imported daily totals (source 'youtube'), with no IP and no real time of day.",
  );
  if (bounds) add(`Stats records run from ${bounds.start} to ${bounds.end}.`);
  add();
  add('## 1. Headline numbers');
  add(
    mdTable(['Period', 'Downloads', 'Before', 'Change', 'Distinct IPs', 'Before'], [
      ['Last 7 days', t7.downloads, p7.downloads, signedPct(pctChange(t7.downloads, p7.downloads)), t7.ips, p7.ips],
      ['Last 30 days', t30.downloads, p30.downloads, signedPct(pctChange(t30.downloads, p30.downloads)), t30.ips, p30.ips],
    ]),
  );
  add(`- YouTube views in the last 30 days: ${fmt(t30.youtube)} (${pct(t30.youtube, t30.downloads)} of downloads).`);
  add(`- Downloads with no known country (excluding YouTube): ${fmt(unknownCountry?.n ?? 0)}.`);
  add(
    `- Downloads from IP-days that look automated (an IP fetching ≥10 episodes or ≥15 files in one day): ${fmt(suspect30.downloads)} in the last 30 days from ${suspect30.ips} IPs ` +
      `(${pct(suspect30.downloads, t30.downloads)} of the total); ${fmt(suspectPrev.downloads)} in the 30 days before. Without them the 30-day total would be ` +
      `${fmt(t30.downloads - suspect30.downloads)} vs ${fmt(p30.downloads - suspectPrev.downloads)} before (${signedPct(pctChange(t30.downloads - suspect30.downloads, p30.downloads - suspectPrev.downloads))}).`,
  );
  if (baseline) {
    add(
      `- Normal listener behaviour for contrast: across ${fmt(baseline.ipDays)} IP-days, an IP downloads a median of ${baseline.median} file(s) a day; ` +
        `95% of IP-days are ≤${baseline.p95} and 99% are ≤${baseline.p99}.`,
    );
  }
  add();
  add(`## 2. Daily series (last ${ANOMALY_DAYS} days)`);
  add('Columns: downloads; distinct IPs (excl. YouTube); YouTube views; most files fetched by a single IP that day; top country and its count; releases that day.');
  const drows: (string | number)[][] = [];
  for (const d of daily.filter((x) => x.date >= anomalyStart)) {
    const tc = countryByDay.get(d.date);
    drows.push([`${d.date} ${weekday(d.date).slice(0, 3)}`, d.downloads, d.ips, d.yt, maxIpByDay.get(d.date) ?? 0, tc ? `${tc.cc} ${tc.n}` : '', (releasesByDay.get(d.date) ?? []).join('; ')]);
  }
  add(mdTable(['Date', 'Downloads', 'IPs', 'YouTube', 'Max per IP', 'Top country', 'Released'], drows));
  add();
  add(`## 3. Spikes and dips (last ${ANOMALY_DAYS} days, ≥1.75× or ≤0.5× the median of the 14 days before)`);
  if (!anomalyDetail.length) add('(none detected)');
  if (anomalies.length > shown.length) add(`Showing the ${shown.length} largest of ${anomalies.length}.`);
  for (const { a, fp, dims } of anomalyDetail) {
    add(`### ${a.date} (${weekday(a.date)}): ${a.kind.toUpperCase()}, ${fmt(a.downloads)} downloads vs a typical ${fmt(a.typical)}`);
    const rel = releasesByDay.get(a.date);
    if (rel?.length) add(`- Released that day: ${rel.join('; ')}`);
    for (const [dim, label] of DIMENSIONS) {
      const rows = dims
        .filter((r) => r.dim === dim)
        .map((r) => ({
          label: dim === 'episode' ? titleOf.get(Number(r.k)) ?? `Episode ${r.k}` : dim === 'platform' ? platformLabel(r.k) : r.k,
          day: r.day,
          typical: r.typical,
          excess: r.day - r.typical,
        }));
      const top =
        a.kind === 'spike'
          ? rows.filter((r) => r.excess > 0).sort((x, y) => y.excess - x.excess).slice(0, 4)
          : rows.sort((x, y) => x.excess - y.excess).slice(0, 4);
      if (top.length) add(`- ${label} (that day vs typical): ${top.map((r) => `${String(r.label).slice(0, 60)} ${r.day} vs ${Math.round(r.typical * 10) / 10}`).join('; ')}`);
    }
    add(`- Concentration: ${fp.ips} IPs, ${fp.perIp} downloads per IP; ${fp.distinctEpisodes} episodes touched; back catalogue (released >30 days earlier) ${fp.backShare} of the day.`);
    if (fp.peakHour) add(`- Busiest hour ${String(fp.peakHour[0]).padStart(2, '0')}:00 with ${fp.peakHour[1]} downloads (${pct(fp.peakHour[1], fp.mediaDownloads)} of the day's non-YouTube downloads).`);
    if (fp.sweeperIps) add(`- ${fp.sweeperIps} IP(s) fetched ≥10 different episodes that day, accounting for ${fp.sweeperDownloads} downloads.`);
    for (const t of fp.topIps.slice(0, 2)) {
      add(`- Top IP ${t.ip} (${t.country}): ${t.downloads} files, ${t.episodes} episodes, ${t.userAgents} user agent(s), ${t.first}–${t.last}, UA "${t.ua}", referrer "${t.referrer}"`);
    }
    for (const t of fp.topNets.slice(0, 2)) {
      add(`- Top network ${t.net} (${t.countries}): ${t.downloads} files from ${t.ips} IPs, ${t.userAgents} user agents, ${t.episodes} episodes`);
    }
  }
  add();
  add(`## 4. Sources that do not behave like listeners (last ${SCAN_DAYS} days)`);
  add('### Single IPs with a day of ≥10 different episodes or ≥15 files');
  add(mdTable(['IP (masked)', 'Country', 'Total', 'Peak day', 'Peak-day episodes', 'Active days', 'User agents', 'Main user agent', 'Main referrer', 'Classified as', 'Whole file', 'Peak window'], ipRows));
  add('### Networks with automated-looking traffic');
  add(mdTable(['Network', 'Countries', 'Downloads', 'IPs', 'User agents', 'Episodes', 'Days', 'Why flagged'], netScan));
  add('### Referrers');
  add(mdTable(['Referrer', 'Downloads', 'IPs', 'User agents', 'Days', 'Countries', 'Notes'], refRows));
  add(
    `### Outdated browsers (Firefox or Chrome older than v100, common in scrapers)\n${fmt(outdated?.n ?? 0)} downloads from ${outdated?.ips ?? 0} IPs` +
      (outdatedUa?.ua ? `, most commonly "${shortUa(outdatedUa.ua, 80)}"` : '') +
      '.',
  );
  add();
  add('## 5. Platform and country shifts (last 30 days vs the 30 before)');
  add(mdTable(['Platform', 'Downloads', 'Before', 'Change'], platformShift.map((r) => [platformLabel(r.k), r.now, r.before, `${r.now - r.before >= 0 ? '+' : ''}${r.now - r.before}`])));
  add();
  add(mdTable(['Country', 'Downloads', 'Before', 'Change'], countryShift.map((r) => [r.k, r.now, r.before, `${r.now - r.before >= 0 ? '+' : ''}${r.now - r.before}`])));
  add();
  add('## 6. Recent releases (downloads in the first 1/7/30 days)');
  add(mdTable(['Episode', 'Released', 'Day 1', 'Day 7', 'Day 30', 'Total'], launch.slice(0, 6).map((r) => [r.title, r.pub, fmt(r.day_1), fmt(r.day_7), fmt(r.day_30), r.total])));
  add(`Typical release (median of the 20 before the latest): day 1 ${fmt(meds.d1)}, day 7 ${fmt(meds.d7)}, day 30 ${fmt(meds.d30)}.`);
  add();
  add('## 7. Data pipeline and caveats');
  add('- Unique downloads count one per IP + user agent + episode per day, so one machine rotating user agents is counted several times.');
  add('- YouTube views are spread across each day; they say nothing about time of day, IP or city.');
  add('- Country comes from Cloudflare geolocation of the IP address; "??" or blank means it was unknown.');
  add(`- Dates and hours are in the show's time zone (${tz}).`);

  return {
    brief: lines.join('\n'),
    summary: {
      downloads_30: t30.downloads,
      suspect_30: suspect30.downloads,
      anomalies: anomalyDetail.length,
      flagged_ips: ipRows.length,
      flagged_networks: netScan.length,
    },
  };
}

const OUTDATED = `(user_agent GLOB '*Firefox/[0-9].*' OR user_agent GLOB '*Firefox/[0-9][0-9].*' OR user_agent GLOB '*Chrome/[0-9].*' OR user_agent GLOB '*Chrome/[0-9][0-9].*')`;

async function shift(db: D1Database, expr: string, start: string, end: string, prevStart: string) {
  return all<{ k: string; now: number; before: number }>(
    db,
    `SELECT ${expr} AS k, COALESCE(SUM(CASE WHEN date >= ?1 THEN views END), 0) AS now, COALESCE(SUM(CASE WHEN date < ?1 THEN views END), 0) AS before
       FROM downloads WHERE ${DL} AND date BETWEEN ?3 AND ?2 GROUP BY k ORDER BY now DESC LIMIT 12`,
    start,
    end,
    prevStart,
  );
}
