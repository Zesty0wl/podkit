/**
 * Re-check past downloads with the current app and bot lists.
 *
 * Every download keeps its raw user agent, so when the lists improve (a new bot, an app OPAWG has
 * learned to recognise) the old rows can be classified again. This changes historical totals, so
 * the admin page shows a preview first and an admin starts the rewrite (the reclassify_downloads
 * job) explicitly.
 *
 * What changes, per user agent:
 *  - platform, device type and device name are rewritten;
 *  - rows that are now bots stop counting (is_bot = 1, is_unique = 0);
 *  - rows that are no longer bots (bot rows are only kept for 30 days) get their metadata flag
 *    back and are counted again, once per episode, listener and day, as when they were recorded.
 * Rows from excluded IPs, rows without a user agent and rows from blocked networks are left as they
 * are: those rules don't depend on the lists' app and bot entries.
 */
import { all, first } from '../lib/db';
import { logEvent } from '../lib/events';
import { nowIso } from '../lib/time';
import { getSetting, setSetting } from '../lib/settings';
import type { JobHandler } from '../jobs/types';
import { loadClassifier } from './agent-lists';
import type { Classifier } from './classify';

export const RECLASSIFIED_SETTING = 'agent_lists_reclassified';

export interface ReclassifyRecord {
  version: string;
  at: string;
  rows_changed: number;
  user_agents_changed: number;
  user_id: number;
}

interface Group {
  user_agent: string;
  platform: string;
  device_type: string;
  device_name: string;
  is_bot: number;
  bot_name: string;
  n: number;
  u: number;
}

interface Target {
  platform: string;
  deviceType: string;
  deviceName: string;
  bot: boolean;
  botName: string;
}

/** Rows whose bot flag comes from rules that don't depend on the lists' app/bot entries. */
const KEEP_BOT_FLAG = (botName: string) => botName.startsWith('Blocked network') || botName === 'No user agent';

function target(c: Classifier, ua: string): Target {
  const r = c.classify(ua);
  const bot = r.platform === null || r.bot;
  return { platform: r.platform ?? 'bot', deviceType: r.deviceType, deviceName: r.deviceName, bot, botName: bot ? (r.botName ?? 'Unknown Bot') : '' };
}

const GROUP_SQL = `SELECT user_agent, platform, device_type, device_name, is_bot, COALESCE(bot_name, '') AS bot_name,
         COUNT(*) AS n, COALESCE(SUM(is_unique), 0) AS u
    FROM downloads
   WHERE source = 'media' AND is_filtered = 0 AND user_agent NOT IN ('', '-') %RANGE%
   GROUP BY user_agent, platform, device_type, device_name, is_bot, bot_name`;

function changes(g: Group, t: Target) {
  const keep = KEEP_BOT_FLAG(g.bot_name);
  const labels = g.platform !== t.platform || g.device_type !== t.deviceType || g.device_name !== t.deviceName;
  const becomesBot = !keep && !g.is_bot && t.bot;
  const stopsBeingBot = !keep && !!g.is_bot && !t.bot;
  const renamed = !keep && !!g.is_bot && t.bot && g.bot_name !== t.botName;
  return { labels, becomesBot, stopsBeingBot, renamed, any: labels || becomesBot || stopsBeingBot || renamed };
}

export interface ReclassifyPreview {
  version: string;
  scanned_rows: number;
  counted_downloads: number;
  rows_changed: number;
  user_agents_changed: number;
  /** Counted downloads that would become bots, by bot name. */
  new_bots: { downloads: number; top: { name: string; downloads: number }[] };
  /** Bot rows (last 30 days) that would count again. */
  no_longer_bots: { rows: number; top: { user_agent: string; rows: number }[] };
  /** Counted downloads moving between platforms. */
  platform_moves: { from: string; to: string; downloads: number }[];
}

/** What a re-check would change, without changing anything. */
export async function previewReclassify(db: D1Database): Promise<ReclassifyPreview> {
  const c = await loadClassifier(db);
  const groups = await all<Group>(db, GROUP_SQL.replace('%RANGE%', ''));
  let scanned = 0;
  let counted = 0;
  let rowsChanged = 0;
  const uas = new Set<string>();
  const bots = new Map<string, number>();
  const unbots = new Map<string, number>();
  const moves = new Map<string, number>();
  let newBotDownloads = 0;
  let unbotRows = 0;

  for (const g of groups) {
    scanned += g.n;
    if (!g.is_bot) counted += g.u;
    const t = target(c, g.user_agent);
    const ch = changes(g, t);
    if (!ch.any) continue;
    rowsChanged += g.n;
    uas.add(g.user_agent);
    if (ch.becomesBot) {
      newBotDownloads += g.u;
      bots.set(t.botName, (bots.get(t.botName) ?? 0) + g.u);
    } else if (ch.stopsBeingBot) {
      unbotRows += g.n;
      unbots.set(g.user_agent, (unbots.get(g.user_agent) ?? 0) + g.n);
    } else if (!g.is_bot && g.platform !== t.platform && g.u) {
      const k = `${c.label(g.platform)}\u0000${c.label(t.platform)}`;
      moves.set(k, (moves.get(k) ?? 0) + g.u);
    }
  }

  const top = <K>(m: Map<K, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n);
  return {
    version: c.version,
    scanned_rows: scanned,
    counted_downloads: counted,
    rows_changed: rowsChanged,
    user_agents_changed: uas.size,
    new_bots: { downloads: newBotDownloads, top: top(bots, 10).filter(([, d]) => d > 0).map(([name, downloads]) => ({ name, downloads })) },
    no_longer_bots: { rows: unbotRows, top: top(unbots, 10).map(([user_agent, rows]) => ({ user_agent, rows })) },
    platform_moves: top(moves, 12).map(([k, downloads]) => {
      const [from, to] = k.split('\u0000');
      return { from, to, downloads };
    }),
  };
}

/** Statements that bring one user agent's rows in line with `t`. */
function updates(db: D1Database, ua: string, t: Target, ch: ReturnType<typeof changes>[]): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  if (ch.some((x) => x.labels)) {
    out.push(
      db
        .prepare(
          `UPDATE downloads SET platform = ?2, device_type = ?3, device_name = ?4
            WHERE user_agent = ?1 AND source = 'media' AND (platform <> ?2 OR device_type <> ?3 OR device_name <> ?4)`,
        )
        .bind(ua, t.platform, t.deviceType, t.deviceName),
    );
  }
  const keepFlag = `COALESCE(bot_name, '') NOT LIKE 'Blocked network%' AND COALESCE(bot_name, '') <> 'No user agent'`;
  if (t.bot && ch.some((x) => x.becomesBot || x.renamed)) {
    out.push(
      db
        .prepare(
          `UPDATE downloads SET is_bot = 1, is_unique = 0, is_metadata = 0, bot_name = ?2
            WHERE user_agent = ?1 AND source = 'media' AND is_filtered = 0 AND ${keepFlag}
              AND (is_bot = 0 OR COALESCE(bot_name, '') <> ?2)`,
        )
        .bind(ua, t.botName),
    );
  }
  if (!t.bot && ch.some((x) => x.stopsBeingBot)) {
    out.push(
      db
        .prepare(
          `UPDATE downloads SET is_bot = 0, bot_name = '',
                  is_metadata = CASE WHEN bytes_start = 0 AND bytes_end <= 1 AND bytes_total > 0 THEN 1 ELSE 0 END
            WHERE user_agent = ?1 AND source = 'media' AND is_filtered = 0 AND is_bot = 1 AND ${keepFlag}`,
        )
        .bind(ua),
      // Count the first request per episode, listener and day, as recordDownload would have.
      db
        .prepare(
          `UPDATE downloads SET is_unique = 1 WHERE id IN (
             SELECT MIN(id) FROM downloads
              WHERE user_agent = ?1 AND source = 'media' AND is_bot = 0 AND is_filtered = 0 AND is_metadata = 0 AND episode_id IS NOT NULL
              GROUP BY listener, episode_id, date HAVING MAX(is_unique) = 0)`,
        )
        .bind(ua),
    );
  }
  return out;
}

const PAGE = 150;

/** The reclassify_downloads job: walks user agents in order, a page per durable step. */
export const reclassifyJob: JobHandler = async ({ env, step, progress, params }) => {
  const db = env.DB;
  const total = await step.do('count user agents', async () => {
    const r = await first<{ n: number }>(db, `SELECT COUNT(DISTINCT user_agent) AS n FROM downloads WHERE source = 'media' AND user_agent NOT IN ('', '-')`);
    return r?.n ?? 0;
  });

  let cursor = '';
  let done = 0;
  let rows = 0;
  let uas = 0;
  let version = '';
  for (let page = 0; ; page++) {
    const r = await step.do(`page ${page}`, async () => {
      const c = await loadClassifier(db);
      const last = await first<{ ua: string | null; n: number }>(
        db,
        `SELECT MAX(user_agent) AS ua, COUNT(*) AS n FROM (
           SELECT DISTINCT user_agent FROM downloads WHERE source = 'media' AND user_agent NOT IN ('', '-') AND user_agent > ? ORDER BY user_agent LIMIT ${PAGE})`,
        cursor,
      );
      if (!last?.ua) return { next: null, seen: 0, rows: 0, uas: 0, version: c.version };
      const groups = await all<Group>(db, GROUP_SQL.replace('%RANGE%', 'AND user_agent > ?1 AND user_agent <= ?2'), cursor, last.ua);
      const byUa = new Map<string, Group[]>();
      for (const g of groups) byUa.set(g.user_agent, [...(byUa.get(g.user_agent) ?? []), g]);
      const stmts: D1PreparedStatement[] = [];
      let changedUas = 0;
      for (const [ua, gs] of byUa) {
        const t = target(c, ua);
        const ch = gs.map((g) => changes(g, t)).filter((x) => x.any);
        if (!ch.length) continue;
        changedUas++;
        stmts.push(...updates(db, ua, t, ch));
      }
      let changedRows = 0;
      // D1 batches run as one transaction; keep each one modest.
      for (let i = 0; i < stmts.length; i += 40) {
        const res = await db.batch(stmts.slice(i, i + 40));
        for (const x of res) changedRows += x.meta.changes ?? 0;
      }
      await progress(total ? Math.min(0.99, (done + last.n) / total) : 0.5, `Checked ${done + last.n} of ${total} user agents`);
      return { next: last.ua, seen: last.n, rows: changedRows, uas: changedUas, version: c.version };
    });
    done += r.seen;
    rows += r.rows;
    uas += r.uas;
    version = r.version;
    if (!r.next || r.seen < PAGE) break;
    cursor = r.next;
  }

  const record: ReclassifyRecord = { version, at: nowIso(), rows_changed: rows, user_agents_changed: uas, user_id: Number(params.user_id ?? 0) };
  await step.do('record', async () => {
    await setSetting(db, RECLASSIFIED_SETTING, record);
    await logEvent(db, 'stats', `Re-checked past downloads with the current app and bot lists: ${rows} rows changed (${uas} user agents)`, {
      data: { version, rows, user_agents: uas },
      userId: record.user_id || null,
    });
    return null;
  });
  return record;
};

export async function lastReclassify(db: D1Database): Promise<ReclassifyRecord | null> {
  return getSetting<ReclassifyRecord | null>(db, RECLASSIFIED_SETTING, null);
}
