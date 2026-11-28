import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import type { WorkflowStep } from 'cloudflare:workers';
import podkitDoc from '../lists/agents.json';
import {
  BUILTIN_OPAWG_LISTS,
  BUILTIN_PODKIT_LIST,
  BUILTIN_VERSION,
  Classifier,
  activeClassifier,
  classifyPlatform,
  isBot,
  platformLabel,
} from '../src/worker/stats/classify';
import {
  ListError,
  canaryFailures,
  listStatus,
  loadClassifier,
  normaliseOpawg,
  normalisePodkit,
  refreshAgentLists,
  resetLoadedLists,
} from '../src/worker/stats/agent-lists';
import { lastReclassify, previewReclassify, reclassifyJob } from '../src/worker/stats/reclassify';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  resetLoadedLists();
});

const opawgDocs = (extra: Partial<Record<'bots' | 'apps', object[]>> = {}) => ({
  bots: { entries: [...BUILTIN_OPAWG_LISTS.bots, ...(extra.bots ?? [])] },
  apps: { entries: [...BUILTIN_OPAWG_LISTS.apps, ...(extra.apps ?? [])] },
  libraries: { entries: BUILTIN_OPAWG_LISTS.libraries },
  devices: { entries: BUILTIN_OPAWG_LISTS.devices },
});

/** Serve OPAWG and PodKit list files (and the GitHub API) from memory. */
function serve(opts: { opawg?: ReturnType<typeof opawgDocs> | null; podkit?: unknown; seen?: string[] } = {}) {
  const opawg = opts.opawg === undefined ? opawgDocs() : opts.opawg;
  const podkit = opts.podkit === undefined ? podkitDoc : opts.podkit;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    opts.seen?.push(url);
    if (url.startsWith('https://api.github.com/')) return Response.json([{ sha: 'abc1234def', commit: { committer: { date: '2026-11-24T20:00:53Z' } } }]);
    const m = /user-agents-v2(?:\/master|@master)\/src\/(\w+)\.json$/.exec(url);
    if (m) return opawg ? Response.json(opawg[m[1] as keyof typeof opawg]) : new Response('down', { status: 503 });
    if (url.endsWith('/lists/agents.json')) return podkit === null ? new Response('down', { status: 503 }) : Response.json(podkit);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

const NEW_BOT = { name: 'Test collector', pattern: '^TestCollector/', examples: ['TestCollector/1.0'] };

describe('list validation', () => {
  it('accepts the current OPAWG lists and keeps only what PodKit uses', () => {
    const lists = normaliseOpawg(opawgDocs({ bots: [NEW_BOT] }), {});
    expect(lists.bots.at(-1)).toEqual({ name: 'Test collector', pattern: '^TestCollector/' });
    expect(lists.apps.length).toBe(BUILTIN_OPAWG_LISTS.apps.length);
  });

  it('rejects OPAWG lists with broken patterns, a sharp shrink or a missing file', () => {
    const broken = Array.from({ length: 20 }, (_, i) => ({ name: `Broken ${i}`, pattern: '(' }));
    expect(() => normaliseOpawg(opawgDocs({ bots: broken }), {})).toThrow(/no usable pattern/);
    const half = { ...opawgDocs(), apps: { entries: BUILTIN_OPAWG_LISTS.apps.slice(0, 200) } };
    expect(() => normaliseOpawg(half, { apps: BUILTIN_OPAWG_LISTS.apps.length })).toThrow(/down from/);
    expect(() => normaliseOpawg({ ...opawgDocs(), devices: '<html>' }, {})).toThrow(ListError);
    const lying = Array.from({ length: 30 }, (_, i) => ({ name: `Liar ${i}`, pattern: `^Liar${i}/`, examples: ['Something else'] }));
    expect(() => normaliseOpawg(opawgDocs({ bots: lying }), {})).toThrow(/own examples/);
  });

  it('accepts the PodKit list in the repo', () => {
    const list = normalisePodkit(podkitDoc);
    expect(list.bots.length).toBeGreaterThan(5);
    expect(list.platforms['Apple Podcasts']).toBe('apple');
  });

  it('holds the PodKit list to strict rules', () => {
    expect(() => normalisePodkit({ ...podkitDoc, schema: 2 })).toThrow(/format 2/);
    expect(() => normalisePodkit({ ...podkitDoc, bot_keywords: ['app'] })).toThrow(/too short/);
    expect(() => normalisePodkit({ ...podkitDoc, networks: [{ cidr: '10.0.0.0/8', name: 'everyone' }] })).toThrow(/too wide/);
    expect(() => normalisePodkit({ ...podkitDoc, bots: [{ name: 'X', pattern: '^X/', examples: ['Y/1'] }] })).toThrow(/examples/);
    expect(() => normalisePodkit({ ...podkitDoc, platforms: { Fountain: 'Fountain FM' } })).toThrow(/lower-case/);
  });

  it('finds lists that would turn real listeners into bots', () => {
    expect(canaryFailures(new Classifier(BUILTIN_OPAWG_LISTS, BUILTIN_PODKIT_LIST))).toEqual([]);
    const bad = new Classifier(BUILTIN_OPAWG_LISTS, { ...BUILTIN_PODKIT_LIST, bots: [{ name: 'Oops', pattern: '^Spotify/' }] });
    expect(canaryFailures(bad).join('\n')).toMatch(/Spotify.*a bot \(Oops\)/);
  });
});

describe('classification with the lists', () => {
  it('recognises apps from the OPAWG list and maps them onto PodKit platform names', () => {
    expect(classifyPlatform('Fountain/0.5.0 (Android 13)')).toBe('fountain');
    expect(platformLabel('fountain')).toBe('Fountain');
    expect(classifyPlatform('Acast/2.63.0 (Android 14)')).toBe('acast');
    expect(classifyPlatform('iTunes/12.13 (Windows; Microsoft Windows 11 x64; x64) AppleWebKit/7613.2007')).toBe('apple');
    expect(classifyPlatform('Podcasts/1765.2 CFNetwork/1568.200.51 Darwin/24.1.0')).toBe('apple');
  });

  it('flags the bots PodKit lists and OPAWG libraries marked as bots', () => {
    expect(isBot('Miso-S2S-RSS-Collector/2.0')).toBe(true);
    expect(isBot('SOND-LinkCheck/1.0 (+https://sond.com)')).toBe(true);
    expect(isBot('GuzzleHttp/7')).toBe(true);
    expect(isBot('Some InworldTTS-DataPipeline/2.0')).toBe(true); // bot keyword from the PodKit list
    expect(isBot('Fountain/0.5.0 (Android 13)')).toBe(false);
  });

  it('starts with the built-in lists', () => {
    expect(activeClassifier().version).toBe(BUILTIN_VERSION);
  });
});

describe('daily list updates', () => {
  it('downloads, checks and stores both lists, then uses them', async () => {
    serve({ opawg: opawgDocs({ bots: [NEW_BOT] }) });
    expect(isBot('TestCollector/1.0')).toBe(false);
    const results = await refreshAgentLists(env);
    expect(results.map((r) => r.status)).toEqual(['updated', 'updated']);
    expect(isBot('TestCollector/1.0')).toBe(true);
    expect(activeClassifier().version).toMatch(/^opawg:[0-9a-f]{12}\|podkit:[0-9a-f]{12}$/);

    const [opawg, podkit] = await listStatus(env.DB);
    expect(opawg).toMatchObject({ in_use: 'downloaded', upstream_sha: 'abc1234def', last_error: null });
    expect(opawg.counts.bots).toBe(BUILTIN_OPAWG_LISTS.bots.length + 1);
    expect(opawg.changes?.bots.added).toEqual(['Test collector']);
    expect(podkit.in_use).toBe('downloaded');
    const ev = await env.DB.prepare(`SELECT message FROM events WHERE source = 'stats' AND message LIKE 'OPAWG podcast lists updated%'`).first<{ message: string }>();
    expect(ev?.message).toBe('OPAWG podcast lists updated: +1 bots');

    // A fresh isolate picks the stored lists up from D1.
    resetLoadedLists();
    expect(isBot('TestCollector/1.0')).toBe(false);
    await loadClassifier(env.DB);
    expect(isBot('TestCollector/1.0')).toBe(true);
  });

  it('checks once a day, and a forced check of the same lists changes nothing', async () => {
    const seen: string[] = [];
    serve({ opawg: opawgDocs({ bots: [NEW_BOT] }), seen });
    expect((await refreshAgentLists(env)).map((r) => r.status)).toEqual(['skipped', 'skipped']);
    expect(seen).toEqual([]);
    const later = new Date(Date.now() + 24 * 3600_000);
    expect((await refreshAgentLists(env, { now: later })).map((r) => r.status)).toEqual(['unchanged', 'unchanged']);
    const [opawg] = await listStatus(env.DB, later);
    expect(Date.parse(opawg.checked_at!)).toBeGreaterThan(Date.parse(opawg.updated_at!));
  });

  it('keeps the current lists when a download fails, and reports it once', async () => {
    serve({ opawg: null });
    const r = await refreshAgentLists(env, { force: true });
    expect(r[0]).toMatchObject({ source: 'opawg', status: 'failed' });
    expect(r[0].error).toMatch(/raw\.githubusercontent\.com: HTTP 503.*cdn\.jsdelivr\.net: HTTP 503/);
    await refreshAgentLists(env, { force: true });
    const [opawg] = await listStatus(env.DB);
    expect(opawg).toMatchObject({ in_use: 'downloaded', last_error: r[0].error });
    expect(opawg.counts.bots).toBe(BUILTIN_OPAWG_LISTS.bots.length + 1);
    const warnings = await env.DB.prepare(`SELECT COUNT(*) AS n FROM events WHERE level = 'warn' AND message LIKE 'Couldn''t update the OPAWG%'`).first<{ n: number }>();
    expect(warnings?.n).toBe(1);
    // Retried after six hours, not on every hourly run.
    expect((await refreshAgentLists(env, { now: new Date(Date.now() + 3600_000) }))[0].status).toBe('skipped');
  });

  it('rejects a list that would turn real listeners into bots', async () => {
    serve({ podkit: { ...podkitDoc, bots: [...podkitDoc.bots, { name: 'Oops', pattern: '^Spotify/', examples: ['Spotify/9.0'] }] } });
    const [, podkit] = await refreshAgentLists(env, { force: true });
    expect(podkit.status).toBe('failed');
    expect(podkit.error).toMatch(/^Rejected: Spotify/);
    expect(isBot('Spotify/9.0.82.1032 Android/34 (SM-A145R)')).toBe(false);
  });
});

describe('re-checking past downloads', () => {
  const MISO = 'Miso-S2S-RSS-Collector/2.0';
  const FOUNTAIN = 'Fountain/0.5.0 (Android 13)';
  const APPLE = 'AppleCoreMedia/1.0.0.21G93 (iPhone; U; CPU OS 17_6 like Mac OS X; en_us)';
  const ACAST = 'Acast/2.63.0 (Android 14)';
  const step = { do: async (_name: string, fn: () => Promise<unknown>) => fn() } as unknown as WorkflowStep;

  beforeAll(async () => {
    await env.DB.prepare(`INSERT INTO episodes (id, title, slug, guid, audio_key, status, published_at) VALUES (1, 'One', 'one', 'g1', 'one.mp3', 'published', '2026-11-01T05:00:00Z')`).run();
    const row = (id: number, ua: string, o: { platform: string; unique: number; bot?: number; botName?: string; ip?: string; date?: string }) =>
      env.DB.prepare(
        `INSERT INTO downloads (id, ts, date, hour, episode_id, filename, ip, user_agent, platform, device_type, device_name, bytes_start, bytes_end, bytes_total, bytes_downloaded, is_unique, is_bot, bot_name)
         VALUES (?, ?, ?, 9, 1, 'one.mp3', ?, ?, ?, 'unknown', 'Unknown', 0, 999, 1000, 1000, ?, ?, ?)`,
      ).bind(id, `${o.date ?? '2026-11-20'}T09:00:00Z`, o.date ?? '2026-11-20', o.ip ?? '81.2.69.160', ua, o.platform, o.unique, o.bot ?? 0, o.botName ?? '');
    await env.DB.batch([
      row(1, MISO, { platform: 'other', unique: 1 }),
      row(2, MISO, { platform: 'other', unique: 1, date: '2026-11-21' }),
      row(3, FOUNTAIN, { platform: 'other', unique: 1 }),
      row(4, APPLE, { platform: 'apple', unique: 1 }),
      // Wrongly flagged as a bot by older lists: two requests, so one should count again.
      row(5, ACAST, { platform: 'other', unique: 0, bot: 1, botName: 'Unknown Bot', ip: '81.2.69.200' }),
      row(6, ACAST, { platform: 'other', unique: 0, bot: 1, botName: 'Unknown Bot', ip: '81.2.69.200' }),
      // Blocked networks stay blocked whatever the lists say.
      row(7, APPLE, { platform: 'apple', unique: 0, bot: 1, botName: 'Blocked network (proton-vpn-scraper)', ip: '159.26.100.7' }),
    ]);
    await env.DB.prepare(`UPDATE downloads SET device_type = 'Mobile', device_name = 'iPhone' WHERE user_agent = ?`).bind(APPLE).run();
    await env.DB.prepare(`UPDATE downloads SET device_type = 'Mobile', device_name = 'Unknown' WHERE user_agent IN (?, ?)`).bind(FOUNTAIN, ACAST).run();
    await env.DB.prepare(`UPDATE downloads SET device_type = 'unknown', device_name = 'Unknown' WHERE user_agent = ?`).bind(MISO).run();
  });

  it('previews the changes without making them', async () => {
    const p = await previewReclassify(env.DB);
    expect(p.counted_downloads).toBe(4);
    expect(p.new_bots).toEqual({ downloads: 2, top: [{ name: 'Miso RSS collector', downloads: 2 }] });
    expect(p.no_longer_bots.rows).toBe(2);
    expect(p.platform_moves).toEqual([{ from: 'Other', to: 'Fountain', downloads: 1 }]);
    expect(p.user_agents_changed).toBe(3);
    const counted = await env.DB.prepare('SELECT SUM(is_unique) AS n FROM downloads').first<{ n: number }>();
    expect(counted?.n).toBe(4);
  });

  it('rewrites the rows and records the lists it used', async () => {
    const result = (await reclassifyJob({ env, jobId: 'j1', params: { user_id: 1 }, step, progress: async () => {} })) as { rows_changed: number };
    expect(result.rows_changed).toBeGreaterThanOrEqual(5);
    const rows = (await env.DB.prepare('SELECT id, platform, is_unique, is_bot, bot_name, is_metadata FROM downloads ORDER BY id').all()).results;
    expect(rows).toEqual([
      { id: 1, platform: 'other', is_unique: 0, is_bot: 1, bot_name: 'Miso RSS collector', is_metadata: 0 },
      { id: 2, platform: 'other', is_unique: 0, is_bot: 1, bot_name: 'Miso RSS collector', is_metadata: 0 },
      { id: 3, platform: 'fountain', is_unique: 1, is_bot: 0, bot_name: '', is_metadata: 0 },
      { id: 4, platform: 'apple', is_unique: 1, is_bot: 0, bot_name: '', is_metadata: 0 },
      { id: 5, platform: 'acast', is_unique: 1, is_bot: 0, bot_name: '', is_metadata: 0 },
      { id: 6, platform: 'acast', is_unique: 0, is_bot: 0, bot_name: '', is_metadata: 0 },
      { id: 7, platform: 'apple', is_unique: 0, is_bot: 1, bot_name: 'Blocked network (proton-vpn-scraper)', is_metadata: 0 },
    ]);
    // D1 persists across this file, so the lists stored by the update tests are the ones in use.
    expect(await lastReclassify(env.DB)).toMatchObject({ version: (await loadClassifier(env.DB)).version, user_id: 1 });
    expect((await previewReclassify(env.DB)).rows_changed).toBe(0);
  });
});
