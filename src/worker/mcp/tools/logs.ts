/**
 * Raw log tools (admins, including read-only admin tokens).
 *
 * The Docker version read nginx and container log files. Here the same tools read D1:
 *   get_download_log    every logged media request (`downloads`), with listener IPs masked
 *   get_processor_log   how each request was counted (listen, duplicate, bot, metadata, filtered)
 *   get_container_logs  the app activity log (`events`): jobs, syncs, social posting, MCP calls, errors
 */
import { all, type SqlValue } from '../../lib/db';
import { ipHash, maskIp, maskIpsInText, parseDateTime, clampInt, type ToolContext } from '../context';
import { ToolError, type ToolDef } from '../registry';

const MAX_LINES = 1000;
const LISTENER_SCAN = 20_000;
const IP_NOTE =
  'Public IPs are masked as network.x#hash; the hash is stable per address, so pass it as listener to follow one ' +
  'listener. include_full_ips shows real addresses (personal data).';

function like(s: string): string {
  return `%${s.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
}

async function window(ctx: ToolContext, args: Record<string, unknown>): Promise<{ since: string | null; until: string | null }> {
  const tz = await ctx.tz();
  return {
    since: args.since ? parseDateTime(args.since, 'since', tz) : null,
    until: args.until ? parseDateTime(args.until, 'until', tz) : null,
  };
}

/** Addresses whose masked hash matches `listener` (scans the most recent distinct addresses). */
async function ipsForListener(ctx: ToolContext, listener: string, since: string | null): Promise<string[]> {
  const rows = await all<{ ip: string }>(
    ctx.db,
    `SELECT DISTINCT ip FROM downloads WHERE ip != '' ${since ? 'AND ts >= ?' : ''} ORDER BY ip LIMIT ?`,
    ...(since ? [since] : []),
    LISTENER_SCAN,
  );
  const out: string[] = [];
  for (const r of rows) if ((await ipHash(r.ip, ctx.env.SECRET_KEY)) === listener) out.push(r.ip);
  return out;
}

function category(r: { is_unique: number; is_bot: number; is_metadata: number; episode_id: number | null }): string {
  if (r.is_unique) return 'listen';
  if (r.is_bot) return 'bot';
  if (r.is_metadata) return 'metadata';
  if (r.episode_id === null) return 'filtered';
  return 'duplicate';
}

const CATEGORY_SQL: Record<string, string> = {
  listen: 'is_unique = 1',
  bot: 'is_unique = 0 AND is_bot = 1',
  metadata: 'is_unique = 0 AND is_bot = 0 AND is_metadata = 1',
  filtered: 'is_unique = 0 AND is_bot = 0 AND is_metadata = 0 AND episode_id IS NULL',
  duplicate: 'is_unique = 0 AND is_bot = 0 AND is_metadata = 0 AND episode_id IS NOT NULL',
};

type DownloadRow = {
  ts: string;
  ip: string;
  source: string;
  episode_id: number | null;
  episode_slug: string | null;
  filename: string;
  platform: string;
  device_type: string;
  device_name: string;
  country_code: string;
  country_name: string;
  city: string;
  asn: number | null;
  as_org: string;
  user_agent: string;
  referrer: string;
  bytes_start: number;
  bytes_end: number;
  bytes_total: number;
  bytes_downloaded: number;
  is_unique: number;
  is_complete: number;
  is_metadata: number;
  is_bot: number;
  views: number;
};

export const logTools: ToolDef[] = [
  {
    name: 'get_download_log',
    description:
      'Raw media request log, newest first: one entry per audio request with time (UTC), listener IP, file, app, ' +
      'user agent, referrer, byte range, network and how it was counted. Use it to investigate odd download ' +
      'patterns, unknown apps or suspected bots. ' + IP_NOTE,
    properties: {
      lines: { type: 'integer', minimum: 1, maximum: MAX_LINES, description: 'Default 100' },
      search: { type: 'string', description: 'Case-insensitive text to match in the file, episode, user agent, referrer, app, place, network or IP' },
      listener: { type: 'string', description: 'The 8-character hash after # in a masked IP' },
      since: { type: 'string', description: "ISO date-time; only requests at or after it (show's timezone unless an offset is given)" },
      until: { type: 'string', description: 'ISO date-time; only requests at or before it' },
      source: { type: 'string', enum: ['media', 'youtube', 'all'], description: 'media (default) = audio requests; youtube = imported YouTube view rows' },
      exclude_bots: { type: 'boolean' },
      include_full_ips: { type: 'boolean' },
    },
    access: 'logs',
    handler: async (args, ctx) => {
      const limit = clampInt(args.lines, 100, 1, MAX_LINES, 'lines');
      const { since, until } = await window(ctx, args);
      const source = (args.source as string) || 'media';
      const where: string[] = [];
      const params: SqlValue[] = [];
      if (source !== 'all') {
        where.push('source = ?');
        params.push(source);
      }
      if (since) {
        where.push('ts >= ?');
        params.push(since);
      }
      if (until) {
        where.push('ts <= ?');
        params.push(until);
      }
      if (args.exclude_bots) where.push('is_bot = 0');
      let search = String(args.search ?? '').trim();
      let listener = String(args.listener ?? '').trim().replace(/^#/, '');
      // A pasted masked IP ("86.25.116.x#3f9a2c1e") means "this listener".
      const masked = /#([0-9a-f]{8})$/.exec(search);
      if (masked && !listener) {
        listener = masked[1];
        search = '';
      }
      if (search) {
        const cols = ['filename', 'episode_slug', 'user_agent', 'referrer', 'platform', 'device_name', 'country_name', 'city', 'as_org', 'ip'];
        where.push(`(${cols.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
        params.push(...cols.map(() => like(search)));
      }
      if (listener) {
        if (!/^[0-9a-f]{8}$/i.test(listener)) throw new ToolError('listener must be the 8-character hash after # in a masked IP');
        const ips = await ipsForListener(ctx, listener.toLowerCase(), since);
        if (!ips.length) return { entries: [], returned: 0, ips_masked: !args.include_full_ips, note: 'No recent requests from that listener.' };
        where.push(`ip IN (${ips.map(() => '?').join(',')})`);
        params.push(...ips);
      }
      const rows = await all<DownloadRow>(
        ctx.db,
        `SELECT * FROM downloads ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC, id DESC LIMIT ?`,
        ...params,
        limit,
      );
      const full = !!args.include_full_ips;
      const secret = ctx.env.SECRET_KEY;
      const entries = await Promise.all(
        rows.map(async (r) => ({
          ts: r.ts,
          ip: full ? r.ip : await maskIp(r.ip, secret),
          source: r.source,
          episode: r.episode_slug,
          file: r.filename,
          platform: r.platform,
          device_type: r.device_type,
          device_name: r.device_name || null,
          country: r.country_code || null,
          city: r.city || null,
          network: r.as_org ? `AS${r.asn ?? '?'} ${r.as_org}` : null,
          user_agent: r.user_agent,
          referrer: r.referrer || null,
          range: r.bytes_total ? `${r.bytes_start}-${r.bytes_end}/${r.bytes_total}` : null,
          bytes_downloaded: r.bytes_downloaded,
          counted_as: category(r),
          complete: !!r.is_complete,
          views: r.views,
        })),
      );
      if (full) console.log(JSON.stringify({ source: 'mcp', message: `${ctx.user.username} read the download log with full IPs` }));
      return {
        entries,
        returned: entries.length,
        ips_masked: !full,
        note: 'Times are UTC. Download rows are kept indefinitely; they are the source of every stats figure.',
      };
    },
  },
  {
    name: 'get_processor_log',
    description:
      "How each logged media request was counted, newest first: a listen, or dropped as a duplicate, bot, metadata " +
      'probe or filtered request (not an episode file), with platform, episode, country and device. No IPs.',
    properties: {
      lines: { type: 'integer', minimum: 1, maximum: MAX_LINES, description: 'Default 100' },
      category: { type: 'string', enum: ['listen', 'duplicate', 'bot', 'metadata', 'filtered'] },
      search: { type: 'string', description: 'Case-insensitive text, e.g. an episode slug or platform' },
    },
    access: 'logs',
    handler: async (args, ctx) => {
      const limit = clampInt(args.lines, 100, 1, MAX_LINES, 'lines');
      const where = [`source = 'media'`];
      const params: SqlValue[] = [];
      if (args.category) where.push(CATEGORY_SQL[String(args.category)]);
      const search = String(args.search ?? '').trim();
      if (search) {
        const cols = ['episode_slug', 'filename', 'platform', 'device_name', 'country_name', 'user_agent'];
        where.push(`(${cols.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
        params.push(...cols.map(() => like(search)));
      }
      const rows = await all<DownloadRow>(
        ctx.db,
        `SELECT ts, episode_id, episode_slug, filename, platform, device_type, country_code, user_agent, bytes_start, bytes_end,
                bytes_total, is_unique, is_bot, is_metadata, is_complete
           FROM downloads WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`,
        ...params,
        limit,
      );
      const entries = rows.map((r) => ({
        ts: r.ts,
        category: category(r),
        episode: r.episode_slug,
        file: r.filename,
        platform: r.platform,
        device_type: r.device_type,
        country: r.country_code || null,
        range: r.bytes_total ? `${r.bytes_start}-${r.bytes_end}/${r.bytes_total}` : null,
        complete: !!r.is_complete,
        user_agent: r.user_agent,
      }));
      return { entries, returned: entries.length, note: 'Times are UTC.' };
    },
  },
  {
    name: 'get_container_logs',
    description:
      "PodKit's activity log, newest first: background jobs (audio downloads, transcription, AI, imports), YouTube " +
      'syncs, social posting, MCP changes, sign-ins, warnings and errors. ' + IP_NOTE,
    properties: {
      lines: { type: 'integer', minimum: 1, maximum: MAX_LINES, description: 'Default 200' },
      search: { type: 'string', description: 'Case-insensitive text, e.g. "error", "youtube", an episode title' },
      since: { type: 'string', description: "ISO date-time; only entries after it (show's timezone unless an offset is given)" },
      level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'], description: 'Minimum level (default info, or debug when hide_noise is false)' },
      source: { type: 'string', description: 'Only one area, e.g. jobs, youtube, social, auth, mcp, episodes' },
      hide_noise: { type: 'boolean', description: 'Drop debug-level entries (default true)' },
      include_full_ips: { type: 'boolean' },
    },
    access: 'logs',
    handler: async (args, ctx) => {
      const limit = clampInt(args.lines, 200, 1, MAX_LINES, 'lines');
      const { since } = await window(ctx, { since: args.since });
      const levels = ['debug', 'info', 'warn', 'error'];
      const min = (args.level as string) || (args.hide_noise === false ? 'debug' : 'info');
      const where = [`e.level IN (${levels.slice(levels.indexOf(min)).map((l) => `'${l}'`).join(',')})`];
      const params: SqlValue[] = [];
      if (since) {
        where.push('e.ts > ?');
        params.push(since);
      }
      if (args.source) {
        where.push('e.source = ?');
        params.push(String(args.source));
      }
      const search = String(args.search ?? '').trim();
      if (search) {
        where.push(`(e.message LIKE ? ESCAPE '\\' OR e.source LIKE ? ESCAPE '\\' OR e.data LIKE ? ESCAPE '\\' OR e.level = ?)`);
        params.push(like(search), like(search), like(search), search.toLowerCase());
      }
      const rows = await all<{ ts: string; level: string; source: string; message: string; data: string | null; user_id: number | null; username: string | null }>(
        ctx.db,
        `SELECT e.ts, e.level, e.source, e.message, e.data, e.user_id, u.username
           FROM events e LEFT JOIN users u ON u.id = e.user_id
          WHERE ${where.join(' AND ')}
          ORDER BY e.ts DESC, e.id DESC LIMIT ?`,
        ...params,
        limit,
      );
      const full = !!args.include_full_ips;
      const lines = await Promise.all(
        rows.map(async (r) => {
          const line = `${r.ts} [${r.level.toUpperCase()}] ${r.source}: ${r.message}${r.username ? ` (by ${r.username})` : ''}${r.data ? ` ${r.data}` : ''}`;
          return full ? line : maskIpsInText(ctx.env.SECRET_KEY, line);
        }),
      );
      return {
        lines,
        returned: lines.length,
        ips_masked: !full,
        note: 'Times are UTC. Entries are kept for 90 days. Request-level Worker logs are in Cloudflare Workers Logs, not here.',
      };
    },
  },
];
