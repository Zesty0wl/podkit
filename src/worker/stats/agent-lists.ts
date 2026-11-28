/**
 * The app and bot lists behind the stats classifier, kept up to date from GitHub.
 *
 *  - OPAWG's podcast user-agent lists (https://github.com/opawg/user-agents-v2): the shared
 *    industry lists of podcast apps, bots, HTTP libraries and devices.
 *  - PodKit's additions (lists/agents.json in the PodKit repo): bots OPAWG doesn't list yet,
 *    mappings onto PodKit's platform names, extra bot keywords and scraper networks. Every PodKit
 *    deployment reads the main branch, so one commit updates every show.
 *
 * The hourly cron checks each source once a day (refreshAgentLists). A download is only accepted
 * if it parses, its patterns compile, entries match their own examples, no list shrinks sharply,
 * and well-known listener apps still count as listeners. A rejected download leaves the previous
 * lists in place. Until the first download (or if GitHub is unreachable), the copies built into
 * the Worker are used.
 *
 * The accepted lists live in D1 (`agent_lists`); loadClassifier compiles them once per isolate and
 * re-checks the stored versions every few minutes.
 */
import {
  BUILTIN_OPAWG_INFO,
  BUILTIN_OPAWG_LISTS,
  BUILTIN_PODKIT_LIST,
  BUILTIN_VERSION,
  Classifier,
  activeClassifier,
  compilePattern,
  parseCidr,
  setActiveClassifier,
  type ListEntry,
  type OpawgLists,
  type PodkitList,
} from './classify';
import { all, parseJson, run } from '../lib/db';
import { logEvent } from '../lib/events';
import { nowIso } from '../lib/time';

export type ListSource = 'opawg' | 'podkit';
const OPAWG_FILES = ['bots', 'apps', 'libraries', 'devices'] as const;
type OpawgFile = (typeof OPAWG_FILES)[number];

const UA = 'PodKit (+https://github.com/Zesty0wl/podkit)';

export const LIST_SOURCES: Record<ListSource, { label: string; repo: string; path: string; page: string }> = {
  opawg: { label: 'OPAWG podcast lists', repo: 'opawg/user-agents-v2', path: 'src', page: 'https://github.com/opawg/user-agents-v2' },
  podkit: { label: 'PodKit additions', repo: 'Zesty0wl/podkit', path: 'lists/agents.json', page: 'https://github.com/Zesty0wl/podkit/blob/main/lists/agents.json' },
};

/** Raw GitHub first, jsDelivr's GitHub mirror if that fails. */
const opawgUrls = (f: OpawgFile) => [
  `https://raw.githubusercontent.com/opawg/user-agents-v2/master/src/${f}.json`,
  `https://cdn.jsdelivr.net/gh/opawg/user-agents-v2@master/src/${f}.json`,
];
const PODKIT_URLS = ['https://raw.githubusercontent.com/Zesty0wl/podkit/main/lists/agents.json', 'https://cdn.jsdelivr.net/gh/Zesty0wl/podkit@main/lists/agents.json'];

/** A successful check is repeated after this long (the hourly cron makes it roughly daily). */
const CHECK_EVERY_MS = 23.5 * 3600_000;
/** After a failed check, wait this long before trying again. */
const RETRY_AFTER_MS = 6 * 3600_000;
/** How often an isolate looks for newly stored lists. */
const RELOAD_EVERY_MS = 5 * 60_000;
const MAX_BYTES = 4 * 1024 * 1024;

export class ListError extends Error {}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Well-known listener apps and bots. A downloaded list that would change any of these is
 * rejected: a bad pattern upstream must never wipe out a show's real listeners.
 */
export const CANARIES: { ua: string; platform?: string; bot: boolean }[] = [
  { ua: 'AppleCoreMedia/1.0.0.21G93 (iPhone; U; CPU OS 17_6 like Mac OS X; en_us)', platform: 'apple', bot: false },
  { ua: 'Podcasts/1765.2 CFNetwork/1568.200.51 Darwin/24.1.0', platform: 'apple', bot: false },
  { ua: 'Spotify/8.9.44 iOS/17.4.1 (iPhone14,5)', platform: 'spotify', bot: false },
  { ua: 'Spotify/9.0.82.1032 Android/34 (SM-A145R)', platform: 'spotify', bot: false },
  { ua: 'iHeartRadio/10.67.0 (Android 16; SM-A166U Build/BP4A.251205.006)', platform: 'iheart', bot: false },
  { ua: 'iHeartRadio/2026090915384502 CFNetwork/3860.700.2 Darwin/25.6.0', platform: 'iheart', bot: false },
  { ua: 'Overcast/3.0 (+http://overcast.fm/; iOS podcast app)', platform: 'overcast', bot: false },
  { ua: 'Pocket Casts/7.58 (Android 12)', platform: 'pocketcasts', bot: false },
  { ua: 'PodcastAddict/v2024.4 (Android 13)', platform: 'podcastaddict', bot: false },
  { ua: 'AntennaPod/3.12.3', platform: 'antennapod', bot: false },
  { ua: 'CastBox/9.17.0-260909124 (Linux;Android 17) ExoPlayerLib/2.10.4', platform: 'castbox', bot: false },
  { ua: 'Dalvik/2.1.0 (Linux; U; Android 17; Pixel 10a Build/CP3A.261005.005)', platform: 'android', bot: false },
  { ua: 'Echo/1.0(APNG)', platform: 'amazon_alexa', bot: false },
  { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36', platform: 'web', bot: false },
  { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', platform: 'web', bot: false },
  { ua: 'atc/1.0 watchOS/10.1 model/Watch6,2', bot: false },
  { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', bot: true },
  { ua: 'curl/8.4.0', bot: true },
  { ua: 'python-requests/2.31.0', bot: true },
];

export function canaryFailures(c: Classifier): string[] {
  const out: string[] = [];
  for (const k of CANARIES) {
    const r = c.classify(k.ua);
    const bot = r.platform === null || r.bot;
    if (bot !== k.bot) out.push(`${k.ua.slice(0, 60)} would count as ${bot ? `a bot (${r.botName ?? 'keyword'})` : 'a listener'}`);
    else if (k.platform && r.platform !== k.platform) out.push(`${k.ua.slice(0, 60)} would move from ${k.platform} to ${r.platform}`);
  }
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

interface Checked {
  entries: ListEntry[];
  dropped: number;
  badExamples: number;
}

/** Keep entries with a name and a pattern that compiles; count patterns that fail their own examples. */
function checkEntries(raw: unknown, what: string, caseInsensitive: boolean): Checked {
  if (!Array.isArray(raw)) throw new ListError(`${what} has no list of entries`);
  const entries: ListEntry[] = [];
  let dropped = 0;
  let badExamples = 0;
  for (const e of raw) {
    if (!isObj(e) || !str(e.name) || !str(e.pattern)) {
      dropped++;
      continue;
    }
    const re = compilePattern(e.pattern, caseInsensitive);
    if (!re) {
      dropped++;
      continue;
    }
    if (Array.isArray(e.examples) && e.examples.some((x) => typeof x === 'string' && !re.test(x))) badExamples++;
    entries.push(str(e.category) ? { name: e.name, pattern: e.pattern, category: e.category } : { name: e.name, pattern: e.pattern });
  }
  return { entries, dropped, badExamples };
}

/** Validate OPAWG's four files and keep only what PodKit uses. */
export function normaliseOpawg(docs: Record<OpawgFile, unknown>, previous: Partial<Record<OpawgFile, number>>): OpawgLists {
  const out = {} as OpawgLists;
  for (const f of OPAWG_FILES) {
    const doc = docs[f];
    if (!isObj(doc)) throw new ListError(`${f}.json isn't a JSON object`);
    const { entries, dropped, badExamples } = checkEntries(doc.entries, `${f}.json`, f === 'bots' || f === 'devices');
    const total = entries.length + dropped;
    if (!entries.length) throw new ListError(`${f}.json is empty`);
    if (dropped > Math.max(2, total * 0.02)) throw new ListError(`${f}.json: ${dropped} of ${total} entries have no usable pattern`);
    if (badExamples > Math.max(3, total * 0.05)) throw new ListError(`${f}.json: ${badExamples} patterns don't match their own examples`);
    const before = previous[f] ?? 0;
    if (before && entries.length < before * 0.7) throw new ListError(`${f}.json has ${entries.length} entries, down from ${before}`);
    out[f] = entries;
  }
  return out;
}

/** Validate PodKit's list. It is ours, so it is held to stricter rules than OPAWG's. */
export function normalisePodkit(doc: unknown): PodkitList {
  if (!isObj(doc)) throw new ListError("agents.json isn't a JSON object");
  if (doc.schema !== 1) throw new ListError(`agents.json uses format ${String(doc.schema)}; this version of PodKit reads format 1. Update PodKit to use it.`);
  const strict = (raw: unknown, what: string) => {
    const r = checkEntries(raw ?? [], what, what === 'bots');
    if (r.dropped || r.badExamples) throw new ListError(`agents.json ${what}: ${r.dropped + r.badExamples} entries have a broken pattern or don't match their examples`);
    return r.entries;
  };
  const platforms: Record<string, string> = {};
  if (doc.platforms !== undefined && !isObj(doc.platforms)) throw new ListError('agents.json platforms must be an object');
  for (const [k, v] of Object.entries((doc.platforms as Record<string, unknown>) ?? {})) {
    if (!str(v) || !/^[a-z0-9_]+$/.test(v)) throw new ListError(`agents.json platforms: "${k}" needs a lower-case key`);
    platforms[k] = v;
  }
  const apps = strict(doc.apps, 'apps').map((e, i) => {
    const p = ((doc.apps as Record<string, unknown>[])[i] ?? {}).platform;
    return str(p) ? { ...e, platform: p } : e;
  });
  const keywords = Array.isArray(doc.bot_keywords) ? doc.bot_keywords : [];
  for (const k of keywords) {
    // A very short keyword (say "a") would turn every listener into a bot.
    if (typeof k !== 'string' || k.trim().length < 5) throw new ListError(`agents.json bot_keywords: "${String(k)}" is too short to be safe`);
  }
  const networks: PodkitList['networks'] = [];
  for (const n of Array.isArray(doc.networks) ? doc.networks : []) {
    if (!isObj(n) || !str(n.cidr) || !str(n.name)) throw new ListError('agents.json networks need a cidr and a name');
    const parsed = parseCidr(n.cidr);
    const len = Number(n.cidr.split('/')[1] ?? (n.cidr.includes(':') ? 128 : 32));
    // Never block more than a /16 (IPv4) or /32 (IPv6) from a shared list.
    if (!parsed || len < (parsed.v6 ? 32 : 16)) throw new ListError(`agents.json networks: ${n.cidr} is too wide or invalid`);
    networks.push({ cidr: n.cidr, name: n.name });
  }
  return {
    schema: 1,
    updated: str(doc.updated) ? doc.updated : '',
    platforms,
    apps,
    bots: strict(doc.bots, 'bots'),
    bot_keywords: keywords.map((k: string) => k.trim()),
    networks,
  };
}

function countsOf(source: ListSource, data: OpawgLists | PodkitList): Record<string, number> {
  if (source === 'opawg') {
    const d = data as OpawgLists;
    return { bots: d.bots.length, apps: d.apps.length, libraries: d.libraries.length, devices: d.devices.length };
  }
  const d = data as PodkitList;
  return { bots: d.bots.length, apps: d.apps.length, platforms: Object.keys(d.platforms).length, keywords: d.bot_keywords.length, networks: d.networks.length };
}

/** Names added and removed per list, for the admin page ("added 3 bots: ..."). */
function diffNames(beforeLists: object, afterLists: object) {
  const before = beforeLists as Record<string, unknown>;
  const after = afterLists as Record<string, unknown>;
  const names = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.map((e) => (isObj(e) ? String(e.name ?? e.cidr ?? '') : String(e)));
    if (isObj(v)) return Object.keys(v);
    return [];
  };
  const out: Record<string, { added: string[]; removed: string[] }> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key === 'schema' || key === 'updated') continue;
    const a = new Set(names(before[key]));
    const b = new Set(names(after[key]));
    const added = [...b].filter((n) => !a.has(n));
    const removed = [...a].filter((n) => !b.has(n));
    if (added.length || removed.length) out[key] = { added: added.slice(0, 25), removed: removed.slice(0, 25) };
  }
  return out;
}

async function sha(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 12);
}

// ---------------------------------------------------------------------------
// Downloading
// ---------------------------------------------------------------------------

async function fetchJson(urls: string[]): Promise<{ doc: unknown; url: string }> {
  const problems: string[] = [];
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) {
        problems.push(`${new URL(url).host}: HTTP ${res.status}`);
        await res.body?.cancel();
        continue;
      }
      const length = Number(res.headers.get('content-length') ?? 0);
      if (length > MAX_BYTES) {
        await res.body?.cancel();
        throw new ListError(`${url} is too large (${length} bytes)`);
      }
      const text = await res.text();
      if (text.length > MAX_BYTES) throw new ListError(`${url} is too large`);
      try {
        return { doc: JSON.parse(text), url };
      } catch {
        problems.push(`${new URL(url).host}: not valid JSON`);
      }
    } catch (err) {
      if (err instanceof ListError) throw err;
      problems.push(`${new URL(url).host}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new ListError(`Couldn't download the list (${problems.join('; ')})`);
}

/** Latest commit touching the list, from the GitHub API. Best effort: its rate limit is shared, so null is normal. */
async function latestCommit(repo: string, path: string): Promise<{ sha: string; date: string } | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/commits?per_page=1&path=${encodeURIComponent(path)}`, {
      headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const body = (await res.json()) as { sha?: string; commit?: { committer?: { date?: string } } }[];
    const c = body[0];
    return c?.sha && c.commit?.committer?.date ? { sha: c.sha, date: c.commit.committer.date } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

interface Row {
  source: ListSource;
  version: string | null;
  data: string | null;
  counts: string;
  changes: string | null;
  upstream_sha: string | null;
  upstream_date: string | null;
  fetched_from: string | null;
  updated_at: string | null;
  checked_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
}

async function readRows(db: D1Database): Promise<Partial<Record<ListSource, Row>>> {
  const rows = await all<Row>(db, 'SELECT * FROM agent_lists');
  return Object.fromEntries(rows.map((r) => [r.source, r]));
}

/** A row's lists, or `fallback` (the built-in copy) when it has none. */
const parsed = <T>(row: Row | undefined, fallback: T): T => (row?.data ? parseJson<T>(row.data, fallback) : fallback);

const combinedVersion = (opawg: string | null | undefined, podkit: string | null | undefined) => `opawg:${opawg || 'built-in'}|podkit:${podkit || 'built-in'}`;

function isDue(row: Row | undefined, now: number): boolean {
  if (!row) return true;
  const ok = row.checked_at ? Date.parse(row.checked_at) : 0;
  const failed = row.last_error_at ? Date.parse(row.last_error_at) : 0;
  if (failed > ok) return now - failed >= RETRY_AFTER_MS;
  return now - ok >= CHECK_EVERY_MS;
}

export interface RefreshResult {
  source: ListSource;
  status: 'unchanged' | 'updated' | 'failed' | 'skipped';
  error?: string;
}

/**
 * Check both sources (only those due, unless `force`), store accepted updates and record
 * failures. Never throws; the result says what happened to each source.
 */
export async function refreshAgentLists(env: Env, opts: { force?: boolean; now?: Date } = {}): Promise<RefreshResult[]> {
  const db = env.DB;
  const now = opts.now ?? new Date();
  const rows = await readRows(db);
  const results: RefreshResult[] = [];
  let changed = false;

  for (const source of ['opawg', 'podkit'] as const) {
    const row = rows[source];
    if (!opts.force && !isDue(row, now.getTime())) {
      results.push({ source, status: 'skipped' });
      continue;
    }
    const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
    try {
      let data: OpawgLists | PodkitList;
      let from: string;
      if (source === 'opawg') {
        const docs = {} as Record<OpawgFile, unknown>;
        const urls: string[] = [];
        for (const f of OPAWG_FILES) {
          const got = await fetchJson(opawgUrls(f));
          docs[f] = got.doc;
          urls.push(got.url);
        }
        const previous = parseJson<Record<string, number>>(row?.counts, {});
        const before = Object.keys(previous).length ? previous : countsOf('opawg', BUILTIN_OPAWG_LISTS);
        data = normaliseOpawg(docs, before);
        from = new URL(urls[0]).host;
      } else {
        const got = await fetchJson(PODKIT_URLS);
        data = normalisePodkit(got.doc);
        from = new URL(got.url).host;
      }

      const otherOpawg = parsed<OpawgLists>(rows.opawg, BUILTIN_OPAWG_LISTS);
      const otherPodkit = parsed<PodkitList>(rows.podkit, BUILTIN_PODKIT_LIST);
      const candidate = source === 'opawg' ? new Classifier(data as OpawgLists, otherPodkit) : new Classifier(otherOpawg, data as PodkitList);
      const failures = canaryFailures(candidate);
      if (failures.length) throw new ListError(`Rejected: ${failures.slice(0, 3).join('; ')}`);

      const text = JSON.stringify(data);
      const version = await sha(text);
      const commit = await latestCommit(LIST_SOURCES[source].repo, LIST_SOURCES[source].path);
      const counts = JSON.stringify(countsOf(source, data));

      if (row?.version === version) {
        await run(
          db,
          `UPDATE agent_lists SET checked_at = ?, last_error = NULL, last_error_at = NULL,
                  upstream_sha = COALESCE(?, upstream_sha), upstream_date = COALESCE(?, upstream_date) WHERE source = ?`,
          at, commit?.sha ?? null, commit?.date ?? null, source,
        );
        results.push({ source, status: 'unchanged' });
        continue;
      }

      const previousData = parsed<object>(row, source === 'opawg' ? BUILTIN_OPAWG_LISTS : BUILTIN_PODKIT_LIST);
      const changes = diffNames(previousData, data);
      await run(
        db,
        `INSERT INTO agent_lists (source, version, data, counts, changes, upstream_sha, upstream_date, fetched_from, updated_at, checked_at, last_error, last_error_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, NULL, NULL)
         ON CONFLICT(source) DO UPDATE SET version = ?2, data = ?3, counts = ?4, changes = ?5,
           upstream_sha = COALESCE(?6, upstream_sha), upstream_date = COALESCE(?7, upstream_date), fetched_from = ?8,
           updated_at = ?9, checked_at = ?9, last_error = NULL, last_error_at = NULL`,
        source, version, text, counts, JSON.stringify(changes), commit?.sha ?? null, commit?.date ?? null, from, at,
      );
      const summary = Object.entries(changes)
        .map(([k, v]) => [v.added.length && `+${v.added.length} ${k}`, v.removed.length && `-${v.removed.length} ${k}`].filter(Boolean).join(' '))
        .filter(Boolean)
        .join(', ');
      await logEvent(db, 'stats', `${LIST_SOURCES[source].label} updated${summary ? `: ${summary}` : ''}`, { data: { version, counts: JSON.parse(counts) } });
      results.push({ source, status: 'updated' });
      changed = true;
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      await run(
        db,
        `INSERT INTO agent_lists (source, last_error, last_error_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(source) DO UPDATE SET last_error = ?2, last_error_at = ?3`,
        source, message, at,
      );
      // Log a new problem once, not on every retry.
      if (row?.last_error !== message) await logEvent(db, 'stats', `Couldn't update the ${LIST_SOURCES[source].label}: ${message}`, { level: 'warn' });
      results.push({ source, status: 'failed', error: message });
    }
  }

  if (changed) await loadClassifier(db, { force: true });
  return results;
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

// Isolate-wide cache of when the stored versions were last compared (configuration, not request state).
let lastLoad = 0;

/** Make the active classifier match the stored lists. Cheap: one tiny read every few minutes. */
export async function loadClassifier(db: D1Database, opts: { force?: boolean } = {}): Promise<Classifier> {
  if (!opts.force && Date.now() - lastLoad < RELOAD_EVERY_MS) return activeClassifier();
  lastLoad = Date.now();
  try {
    const versions = await all<{ source: ListSource; version: string }>(db, 'SELECT source, version FROM agent_lists WHERE data IS NOT NULL');
    const v = Object.fromEntries(versions.map((r) => [r.source, r.version]));
    const want = combinedVersion(v.opawg, v.podkit);
    if (want === activeClassifier().version) return activeClassifier();
    if (want === BUILTIN_VERSION) {
      setActiveClassifier(null);
      return activeClassifier();
    }
    const rows = await readRows(db);
    setActiveClassifier(new Classifier(parsed(rows.opawg, BUILTIN_OPAWG_LISTS), parsed(rows.podkit, BUILTIN_PODKIT_LIST), want));
  } catch (err) {
    // Before the migration has run there's no table: the built-in lists keep working.
    console.error(JSON.stringify({ source: 'stats', message: 'could not load agent lists', error: String(err) }));
  }
  return activeClassifier();
}

/** Forget the loaded lists (tests). */
export function resetLoadedLists(): void {
  lastLoad = 0;
  setActiveClassifier(null);
}

// ---------------------------------------------------------------------------
// Status for the admin page
// ---------------------------------------------------------------------------

export interface ListStatus {
  source: ListSource;
  label: string;
  page: string;
  /** 'downloaded' once a check has succeeded; 'built-in' until then. */
  in_use: 'downloaded' | 'built-in';
  version: string | null;
  counts: Record<string, number>;
  changes: Record<string, { added: string[]; removed: string[] }> | null;
  upstream_sha: string | null;
  upstream_date: string | null;
  updated_at: string | null;
  checked_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  next_check_at: string;
  builtin: { date: string | null; counts: Record<string, number> };
}

export async function listStatus(db: D1Database, now = new Date()): Promise<ListStatus[]> {
  let rows: Partial<Record<ListSource, Row>> = {};
  try {
    rows = await readRows(db);
  } catch {
    /* table not created yet */
  }
  return (['opawg', 'podkit'] as const).map((source) => {
    const r = rows[source];
    const ok = r?.checked_at ? Date.parse(r.checked_at) : 0;
    const failed = r?.last_error_at ? Date.parse(r.last_error_at) : 0;
    const next = !r ? now.getTime() : failed > ok ? failed + RETRY_AFTER_MS : ok + CHECK_EVERY_MS;
    const builtinData = source === 'opawg' ? BUILTIN_OPAWG_LISTS : BUILTIN_PODKIT_LIST;
    return {
      source,
      label: LIST_SOURCES[source].label,
      page: LIST_SOURCES[source].page,
      in_use: r?.data ? 'downloaded' : 'built-in',
      version: r?.version ?? null,
      counts: r?.data ? parseJson<Record<string, number>>(r.counts, {}) : countsOf(source, builtinData),
      changes: parseJson<ListStatus['changes']>(r?.changes, null),
      upstream_sha: r?.upstream_sha ?? (source === 'opawg' && !r?.data ? BUILTIN_OPAWG_INFO.commit : null),
      upstream_date: r?.upstream_date ?? (source === 'opawg' && !r?.data ? BUILTIN_OPAWG_INFO.committed_at : null),
      updated_at: r?.updated_at ?? null,
      checked_at: r?.checked_at ?? null,
      last_error: r?.last_error ?? null,
      last_error_at: r?.last_error_at ?? null,
      next_check_at: new Date(Math.max(next, now.getTime())).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      builtin: {
        date: source === 'opawg' ? BUILTIN_OPAWG_INFO.fetched_at : BUILTIN_PODKIT_LIST.updated || null,
        counts: countsOf(source, builtinData),
      },
    };
  });
}
