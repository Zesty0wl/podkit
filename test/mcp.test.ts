import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { run, first } from '../src/worker/lib/db';
import { sha256Hex } from '../src/worker/lib/crypto';
import { issueToken, setMcpEnabled } from '../src/worker/mcp/tokens';
import { ToolContext } from '../src/worker/mcp/context';
import { handleMcpPost } from '../src/worker/mcp/server';
import type { SessionUser } from '../src/worker/types';
import { scrubAll } from '../src/worker/stats/scrub';

const URL_MCP = 'https://podkit.test/mcp';
const MODERN = '2026-07-28';

const users: Record<'admin' | 'editor' | 'report', SessionUser> = {} as never;
const tokens: Record<string, string> = {};

async function addUser(username: string, role: 'admin' | 'editor' | 'report'): Promise<SessionUser> {
  const res = await run(env.DB, 'INSERT INTO users (username, email, role) VALUES (?, ?, ?)', username, `${username}@example.com`, role);
  return { id: Number(res.meta.last_row_id), username, email: `${username}@example.com`, role };
}

function post(token: string | null, body: unknown, headers: Record<string, string> = {}) {
  return exports.default.fetch(URL_MCP, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function modern(token: string, id: number, method: string, params: Record<string, unknown> = {}, extraHeaders: Record<string, string> = {}) {
  const body = {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {} },
    },
  };
  const headers: Record<string, string> = { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': method };
  if (method === 'tools/call') headers['Mcp-Name'] = String(params.name);
  return post(token, body, { ...headers, ...extraHeaders });
}

async function legacyCall(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await post(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return (await res.json()) as { result?: { isError: boolean; structuredContent?: any; content: { text: string }[] }; error?: { code: number; message: string } };
}

async function toolNames(token: string): Promise<Set<string>> {
  const res = await post(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const data = (await res.json()) as { result: { tools: { name: string }[] } };
  return new Set(data.result.tools.map((t) => t.name));
}

beforeAll(async () => {
  users.admin = await addUser('admin', 'admin');
  users.editor = await addUser('editor', 'editor');
  users.report = await addUser('reporter', 'report');
  tokens.admin = (await issueToken(env.DB, users.admin.id, 'admin', false)).token;
  tokens.adminRo = (await issueToken(env.DB, users.admin.id, 'admin ro', true)).token;
  tokens.editor = (await issueToken(env.DB, users.editor.id, 'editor', false)).token;
  tokens.report = (await issueToken(env.DB, users.report.id, 'report', false)).token;

  // Analytics fixtures: two episodes, downloads in early November 2026, plus YouTube views.
  await run(env.DB, `UPDATE podcast SET title = 'Test Show', base_url = 'https://show.example' WHERE id = 1`);
  await run(env.DB, `INSERT INTO episodes (id, title, slug, guid, status, published_at, audio_key) VALUES
    (1, 'First Episode', 'first-episode', 'guid-1', 'published', '2026-10-30T07:00:00Z', 'first.mp3'),
    (2, 'Second Episode', 'second-episode', 'guid-2', 'published', '2026-11-05T07:00:00Z', 'second.mp3')`);
  const rows: [string, number, string, string, string, number, number][] = [
    // date, episode, platform, ip, country, views, unique
    ['2026-11-02', 1, 'spotify', '86.1.1.1', 'GB', 1, 1],
    ['2026-11-02', 1, 'apple', '86.1.1.2', 'GB', 1, 1],
    ['2026-11-03', 1, 'apple', '86.1.1.2', 'GB', 1, 0], // duplicate, not counted
    ['2026-11-05', 2, 'spotify', '86.1.1.3', 'US', 1, 1],
    ['2026-11-06', 2, 'web', '86.1.1.4', 'US', 1, 1],
    ['2026-11-06', 2, 'youtube', '', 'US', 5, 1], // a YouTube bucket of 5 views
    ['2026-10-28', 1, 'spotify', '86.1.1.5', 'DE', 1, 1], // previous period
  ];
  for (const [date, ep, platform, ip, cc, views, unique] of rows) {
    await run(
      env.DB,
      `INSERT INTO downloads (ts, date, hour, episode_id, episode_guid, episode_slug, filename, ip, country_code, country_name, platform, source, views, is_unique, referrer)
       VALUES (?, ?, 9, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `${date}T09:00:00Z`, date, ep, `guid-${ep}`, ep === 1 ? 'first-episode' : 'second-episode',
      platform === 'youtube' ? 'youtube:vid1' : `ep${ep}.mp3`, ip, cc, cc, platform,
      platform === 'youtube' ? 'youtube' : 'media', views, unique,
      platform === 'web' ? 'https://www.blog.example/post' : '',
    );
  }
  // Listener IDs for the rows (the privacy scrub's job); their IPs are older than a day, so they go.
  await scrubAll(env.DB, env.SECRET_KEY);
});

describe('MCP transport', () => {
  it('answers 404 while the server is disabled', async () => {
    const res = await post(tokens.admin, { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(res.status).toBe(404);
    await setMcpEnabled(env.DB, true);
  });

  it('requires a bearer token', async () => {
    const res = await post(null, { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('Bearer');
    const bad = await post('pk_nope', { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(bad.status).toBe(401);
  });

  it('refuses foreign browser origins and non-POST methods', async () => {
    expect((await post(tokens.admin, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post(tokens.admin, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://show.example' })).status).toBe(200);
    const get = await exports.default.fetch(URL_MCP, { headers: { Authorization: `Bearer ${tokens.admin}` } });
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST');
  });

  it('does the legacy initialize handshake, negotiating the version', async () => {
    const res = await post(tokens.admin, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    const data = (await res.json()) as any;
    expect(data.result.protocolVersion).toBe('2025-06-18');
    expect(data.result.serverInfo.name).toBe('podkit');
    expect(data.result.serverInfo.title).toBe('PodKit: Test Show');
    expect(data.result.capabilities.tools).toBeDefined();
    expect(data.result.instructions).toContain('get_podcast');

    const unknown = (await (await post(tokens.admin, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).json()) as any;
    expect(unknown.result.protocolVersion).toBe('2025-11-25');

    const note = await post(tokens.admin, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'MCP-Protocol-Version': '2025-06-18' });
    expect(note.status).toBe(202);

    const badHeader = await post(tokens.admin, { jsonrpc: '2.0', id: 3, method: 'ping' }, { 'MCP-Protocol-Version': '1999-01-01' });
    expect(badHeader.status).toBe(400);
  });

  it('handles legacy JSON-RPC batches', async () => {
    const res = await post(tokens.admin, [
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'nope' },
    ]);
    const data = (await res.json()) as any[];
    expect(data).toHaveLength(2);
    expect(data[0].result).toEqual({});
    expect(data[1].error.code).toBe(-32601);
  });

  it('serves modern (2026-07-28) stateless requests', async () => {
    const res = await modern(tokens.admin, 1, 'server/discover');
    expect(res.status).toBe(200);
    const d = (await res.json()) as any;
    expect(d.result.resultType).toBe('complete');
    expect(d.result.supportedVersions).toContain(MODERN);
    expect(d.result.supportedVersions).toContain('2025-11-25');
    expect(d.result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('podkit');
    expect(d.result.ttlMs).toBeGreaterThanOrEqual(0);

    const list = (await (await modern(tokens.report, 2, 'tools/list')).json()) as any;
    expect(list.result.cacheScope).toBe('private');
    expect(list.result.tools.length).toBeGreaterThan(5);

    const call = (await (await modern(tokens.report, 3, 'tools/call', { name: 'get_podcast', arguments: {} })).json()) as any;
    expect(call.result.resultType).toBe('complete');
    expect(call.result.structuredContent.title).toBe('Test Show');
  });

  it('rejects malformed modern requests with modern errors', async () => {
    const body = (version: string) => ({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/list',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} } },
    });
    const unsupported = await post(tokens.admin, body('2099-01-01'), { 'MCP-Protocol-Version': '2099-01-01', 'Mcp-Method': 'tools/list' });
    expect(unsupported.status).toBe(400);
    const u = (await unsupported.json()) as any;
    expect(u.error.code).toBe(-32022);
    expect(u.error.data.supported).toContain(MODERN);

    const mismatch = await post(tokens.admin, body(MODERN), { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/call' });
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as any).error.code).toBe(-32020);

    const nameMismatch = await modern(tokens.admin, 10, 'tools/call', { name: 'get_podcast', arguments: {} }, { 'Mcp-Name': 'list_episodes' });
    expect(((await nameMismatch.json()) as any).error.code).toBe(-32020);

    const base64Name = await modern(tokens.admin, 11, 'tools/call', { name: 'get_podcast', arguments: {} }, { 'Mcp-Name': `=?base64?${btoa('get_podcast')}?=` });
    expect(base64Name.status).toBe(200);

    const unknown = await modern(tokens.admin, 12, 'resources/list');
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as any).error.code).toBe(-32601);
  });
});

describe('MCP tools', () => {
  it('filters tools by role and read-only flag', async () => {
    const report = await toolNames(tokens.report);
    const editor = await toolNames(tokens.editor);
    const admin = await toolNames(tokens.admin);
    const adminRo = await toolNames(tokens.adminRo);
    expect(report.has('stats_overview')).toBe(true);
    expect(report.has('create_episode')).toBe(false);
    expect(report.has('get_download_log')).toBe(false);
    expect(editor.has('create_episode')).toBe(true);
    expect(editor.has('update_podcast')).toBe(false);
    expect(admin.has('update_podcast')).toBe(true);
    expect(admin.has('youtube_sync')).toBe(true);
    expect([...report].every((n) => editor.has(n)) && editor.size > report.size).toBe(true);
    expect([...editor].every((n) => admin.has(n)) && admin.size > editor.size).toBe(true);
    // Read-only tokens: analytics plus (for admins) the read-only log tools.
    const logs = ['get_download_log', 'get_processor_log', 'get_container_logs'];
    expect(new Set([...adminRo].filter((n) => !logs.includes(n)))).toEqual(report);
    expect(logs.every((n) => adminRo.has(n))).toBe(true);
  });

  it('describes tools with annotations and strict schemas', async () => {
    const res = await post(tokens.admin, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = ((await res.json()) as any).result.tools as any[];
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get('delete_episode').annotations.destructiveHint).toBe(true);
    expect(byName.get('stats_overview').annotations.readOnlyHint).toBe(true);
    expect(byName.get('create_episode').annotations.readOnlyHint).toBe(false);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.inputSchema.additionalProperties).toBe(false);
      expect(t.description.length).toBeGreaterThan(10);
      for (const r of t.inputSchema.required) expect(t.inputSchema.properties).toHaveProperty(r);
    }
  });

  it('hides tools the caller may not use and validates arguments', async () => {
    const hidden = await legacyCall(tokens.report, 'delete_episode', { episode: 1, confirm_title: 'x' });
    expect(hidden.error?.code).toBe(-32602);
    const missing = await legacyCall(tokens.admin, 'get_episode', {});
    expect(missing.result?.isError).toBe(true);
    const extra = await legacyCall(tokens.admin, 'get_episode', { episode: 1, bogus: true });
    expect(extra.result?.content[0].text).toContain('bogus');
    const ro = await legacyCall(tokens.adminRo, 'create_episode', { title: 'Nope' });
    expect(ro.error?.code).toBe(-32602);
  });

  it('stats_overview counts unique downloads, weighting YouTube views', async () => {
    const r = await legacyCall(tokens.report, 'stats_overview', { start_date: '2026-11-01', end_date: '2026-11-10' });
    const s = r.result!.structuredContent;
    expect(s.period.downloads).toBe(9); // 4 media + 5 YouTube views
    expect(s.period.youtube_views).toBe(5);
    expect(s.period.listeners).toBe(4);
    expect(s.previous_period.start_date).toBe('2026-10-22');
    expect(s.previous_period.downloads).toBe(1);
    expect(s.change_percent).toBe(800);
    expect(s.all_time).toBe(10);
    expect(s.timezone).toBe('Europe/London');
  });

  it('top_episodes, platform_breakdown and referrer_breakdown', async () => {
    const top = (await legacyCall(tokens.report, 'top_episodes', { start_date: '2026-11-01', end_date: '2026-11-10' })).result!.structuredContent;
    expect(top.episodes[0]).toMatchObject({ rank: 1, id: 2, title: 'Second Episode', downloads: 7 });
    expect(top.episodes[1]).toMatchObject({ rank: 2, id: 1, downloads: 2 });

    const plat = (await legacyCall(tokens.report, 'platform_breakdown', { start_date: '2026-11-01', end_date: '2026-11-10', episode: 'second-episode' })).result!.structuredContent;
    expect(plat.episode.id).toBe(2);
    expect(plat.platforms[0]).toMatchObject({ platform: 'YouTube', key: 'youtube', downloads: 5 });

    const ref = (await legacyCall(tokens.report, 'referrer_breakdown', { start_date: '2026-11-01', end_date: '2026-11-10' })).result!.structuredContent;
    expect(ref.downloads).toBe(4);
    expect(ref.with_referrer).toBe(1);
    expect(ref.referrers[0]).toMatchObject({ domain: 'blog.example', own_site: false });

    const ts = (await legacyCall(tokens.report, 'downloads_timeseries', { start_date: '2026-11-01', end_date: '2026-11-07' })).result!.structuredContent;
    expect(ts.series).toHaveLength(7);
    expect(ts.total).toBe(9);
    const weeks = (await legacyCall(tokens.report, 'downloads_timeseries', { start_date: '2026-11-01', end_date: '2026-11-10', interval: 'week' })).result!.structuredContent;
    expect(weeks.series.map((p: any) => p.date)).toEqual(['2026-11-02']);
  });

  it('list_episodes and episode_stats include totals', async () => {
    const list = (await legacyCall(tokens.report, 'list_episodes')).result!.structuredContent;
    expect(list.total).toBe(2);
    expect(list.episodes[0]).toMatchObject({ id: 2, total_downloads: 7, url: 'https://show.example/episode/second-episode' });
    const st = (await legacyCall(tokens.report, 'episode_stats', { episode: 'guid-1' })).result!.structuredContent;
    expect(st.episode.total_downloads).toBe(3);
    expect(st.launch_curve[0]).toMatchObject({ day: 1, date: '2026-10-30' });
  });

  it('reports a due scheduled episode as published', async () => {
    await run(env.DB, `INSERT INTO episodes (id, title, slug, guid, status, published_at) VALUES
      (90, 'Due Episode', 'due-episode', 'guid-90', 'scheduled', '2026-11-01T07:00:00Z'),
      (91, 'Future Episode', 'future-episode', 'guid-91', 'scheduled', '2099-01-01T07:00:00Z')`);
    try {
      const due = (await legacyCall(tokens.report, 'get_episode', { episode: 90 })).result!.structuredContent;
      expect(due).toMatchObject({ status: 'published', is_live: true });
      const later = (await legacyCall(tokens.report, 'get_episode', { episode: 91 })).result!.structuredContent;
      expect(later).toMatchObject({ status: 'scheduled', is_live: false });
      const published = (await legacyCall(tokens.report, 'list_episodes', { status: 'published' })).result!.structuredContent;
      expect(published.episodes.map((e: any) => e.id)).toContain(90);
      const scheduled = (await legacyCall(tokens.report, 'list_episodes', { status: 'scheduled' })).result!.structuredContent;
      expect(scheduled.episodes.map((e: any) => e.id)).toEqual([91]);
    } finally {
      await run(env.DB, 'DELETE FROM episodes WHERE id IN (90, 91)');
    }
  });

  it('shows listener IDs, not IPs, in the download log', async () => {
    const log = (await legacyCall(tokens.adminRo, 'get_download_log', { lines: 5 })).result!.structuredContent;
    expect(log.ips_included).toBe(0);
    expect(log.entries[0].listener).toMatch(/^L-[0-9a-f]{12}$/);
    expect(log.entries[0]).not.toHaveProperty('ip');
    expect(JSON.stringify(log)).not.toContain('86.1.1');
    const id = log.entries[0].listener;
    for (const args of [{ listener: id }, { listener: id.slice(2) }, { search: id }]) {
      const follow = (await legacyCall(tokens.adminRo, 'get_download_log', args)).result!.structuredContent;
      expect(follow.entries.length).toBeGreaterThan(0);
      expect(new Set(follow.entries.map((e: any) => e.listener))).toEqual(new Set([id]));
    }
    expect((await legacyCall(tokens.adminRo, 'get_download_log', { listener: '86.1.1.1' })).result!.isError).toBe(true);
    // The search never matches addresses.
    expect((await legacyCall(tokens.adminRo, 'get_download_log', { search: '86.1.1' })).result!.structuredContent.returned).toBe(0);
    // Nothing a reporter's analytics tools return carries an address either.
    for (const name of ['stats_overview', 'top_episodes', 'platform_breakdown', 'referrer_breakdown', 'downloads_timeseries']) {
      const r = await legacyCall(tokens.report, name, { start_date: '2026-11-01', end_date: '2026-11-10' });
      expect(JSON.stringify(r), name).not.toMatch(/86\.1\.1|\d+\.\d+\.\d+\.\d+/);
    }
    const dupes = (await legacyCall(tokens.admin, 'get_processor_log', { category: 'duplicate' })).result!.structuredContent;
    expect(dupes.returned).toBe(1);
  });

  it('includes IPs from the last 24 hours only when asked, and records each read', async () => {
    const ts = new Date(Date.now() - 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    await run(
      env.DB,
      `INSERT INTO downloads (ts, date, hour, episode_id, filename, ip, user_agent, platform, source, is_unique) VALUES (?, ?, 9, 1, 'ep1.mp3', '86.1.1.9', 'Recent/1', 'other', 'media', 1)`,
      ts,
      ts.slice(0, 10),
    );
    await scrubAll(env.DB, env.SECRET_KEY);
    try {
      const plain = (await legacyCall(tokens.adminRo, 'get_download_log', { lines: 50 })).result!.structuredContent;
      expect(JSON.stringify(plain)).not.toContain('86.1.1.9');
      const full = (await legacyCall(tokens.adminRo, 'get_download_log', { lines: 50, include_full_ips: true })).result!.structuredContent;
      expect(full.ips_included).toBe(1);
      expect(full.entries.filter((e: any) => e.ip).map((e: any) => e.ip)).toEqual(['86.1.1.9']);
      expect(full.entries.filter((e: any) => e.ip === null).length).toBe(full.entries.length - 1);
      const ev = await first<{ message: string; data: string; user_id: number }>(env.DB, `SELECT message, data, user_id FROM events WHERE source = 'privacy' ORDER BY id DESC LIMIT 1`);
      expect(ev!.message).toContain('admin read 1 IP address');
      expect(ev!.user_id).toBe(users.admin.id);
      expect(ev!.data).not.toContain('86.1.1');
    } finally {
      await run(env.DB, `DELETE FROM downloads WHERE user_agent = 'Recent/1'`);
    }
  });
});

describe('MCP episode writes', () => {
  function stubbedContext(user: SessionUser) {
    const created: { id: string; params: unknown }[] = [];
    const jobs = { create: async (o: { id: string; params: unknown }) => (created.push(o), { id: o.id }) };
    const stubEnv = { ...env, JOBS: jobs } as unknown as Env;
    return { ctx: new ToolContext(stubEnv, user, false, URL_MCP), created };
  }

  async function call(ctx: ToolContext, name: string, args: Record<string, unknown>) {
    const reply = await handleMcpPost(
      { headers: new Headers(), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) },
      ctx,
    );
    return (reply.body as any).result as { isError: boolean; structuredContent: any; content: { text: string }[] };
  }

  it('creates a draft and starts a fetch_audio job that publishes once audio arrives', async () => {
    const { ctx, created } = stubbedContext(users.editor);
    const r = await call(ctx, 'create_episode', {
      title: 'Brand New Episode',
      description: '<p>Notes</p>',
      episode_number: 3,
      audio_url: 'https://cdn.example/new.mp3',
      status: 'published',
    });
    expect(r.isError).toBe(false);
    const ep = r.structuredContent;
    expect(ep.status).toBe('draft');
    expect(ep.slug).toBe('brand-new-episode');
    expect(ep.has_audio).toBe(false);
    expect(ep.audio_import.state).toBe('downloading');
    expect(ep.audio_import.publish_after).toBe('published');
    expect(r.structuredContent.note).toContain('published once it has arrived');

    expect(created).toHaveLength(1);
    const job = await first<{ type: string; params: string; episode_id: number; user_id: number }>(env.DB, 'SELECT type, params, episode_id, user_id FROM jobs WHERE id = ?', created[0].id);
    expect(job).toMatchObject({ type: 'fetch_audio', episode_id: ep.id, user_id: users.editor.id });
    expect(JSON.parse(job!.params)).toEqual({ episode_id: ep.id, url: 'https://cdn.example/new.mp3' });
    // The publish request waits in meta until fetch_audio stores the audio.
    const row = await first<{ meta: string; status: string }>(env.DB, 'SELECT meta, status FROM episodes WHERE id = ?', ep.id);
    expect(row!.status).toBe('draft');
    expect(JSON.parse(row!.meta).publish_after_audio).toMatchObject({ status: 'published' });

    // A second download for the same episode is refused while the first runs.
    const again = await call(ctx, 'update_episode', { episode: ep.id, audio_url: 'https://cdn.example/other.mp3' });
    expect(again.isError).toBe(true);

    // It can't be published by hand before the audio arrives.
    const pub = await call(ctx, 'set_episode_status', { episode: ep.id, status: 'published' });
    expect(pub.isError).toBe(true);
    expect(pub.content[0].text).toContain('still downloading');

    // Same title gets a unique slug.
    const dup = await call(ctx, 'create_episode', { title: 'Brand New Episode' });
    expect(dup.structuredContent.slug).toBe('brand-new-episode-2');
  });

  it('refuses to publish without audio and schedules in the show timezone', async () => {
    const { ctx } = stubbedContext(users.editor);
    const noAudio = await call(ctx, 'create_episode', { title: 'No Audio', status: 'published' });
    expect(noAudio.isError).toBe(true);

    const sched = await call(ctx, 'set_episode_status', { episode: 'first-episode', status: 'scheduled', published_at: '2030-07-01T14:00' });
    expect(sched.isError).toBe(false);
    expect(sched.structuredContent.published_at).toBe('2030-07-01T13:00:00Z'); // BST
    expect(sched.structuredContent.is_live).toBe(false);

    const past = await call(ctx, 'set_episode_status', { episode: 1, status: 'scheduled', published_at: '2020-01-01T00:00Z' });
    expect(past.isError).toBe(true);
  });

  it('delete_episode needs the exact title', async () => {
    const { ctx } = stubbedContext(users.admin);
    const created = await call(ctx, 'create_episode', { title: 'Doomed' });
    const id = created.structuredContent.id;
    expect((await call(ctx, 'delete_episode', { episode: id, confirm_title: 'Wrong' })).isError).toBe(true);
    const ok = await call(ctx, 'delete_episode', { episode: id, confirm_title: 'Doomed' });
    expect(ok.structuredContent.deleted).toEqual({ id, title: 'Doomed' });
    expect(await first(env.DB, 'SELECT id FROM episodes WHERE id = ?', id)).toBeNull();
  });
});

describe('MCP admin API', () => {
  async function adminSession(): Promise<Record<string, string>> {
    const raw = `session-${crypto.randomUUID()}`;
    await run(env.DB, 'INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', await sha256Hex(raw), users.admin.id, '2099-01-01T00:00:00Z');
    return { Cookie: `pk_session=${raw}`, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' };
  }

  it('creates, lists and revokes tokens; revoked tokens are refused', async () => {
    const h = await adminSession();
    const created = await exports.default.fetch('https://podkit.test/api/mcp/tokens', {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ name: 'Laptop', user_id: users.report.id, read_only: true }),
    });
    expect(created.status).toBe(201);
    const { token, raw_token } = (await created.json()) as any;
    expect(raw_token).toMatch(/^pk_[A-Za-z0-9_-]{43}$/);
    expect(token).toMatchObject({ name: 'Laptop', read_only: true, token_prefix: raw_token.slice(0, 10), user: { username: 'reporter' } });

    const listed = (await (await exports.default.fetch('https://podkit.test/api/mcp', { headers: h })).json()) as any;
    expect(listed.enabled).toBe(true);
    expect(listed.endpoint).toBe('https://podkit.test/mcp');
    expect(listed.tokens.some((t: any) => t.id === token.id)).toBe(true);
    expect(JSON.stringify(listed)).not.toContain(raw_token);
    expect(listed.clients[0].template).toContain('{{endpoint}}');

    expect((await post(raw_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200);
    const del = await exports.default.fetch(`https://podkit.test/api/mcp/tokens/${token.id}`, { method: 'DELETE', headers: h });
    expect(del.status).toBe(200);
    expect((await post(raw_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
  });

  it('API tokens cannot manage tokens; non-admins cannot read settings', async () => {
    const viaToken = await exports.default.fetch('https://podkit.test/api/mcp/tokens', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokens.admin}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'sneaky' }),
    });
    expect(viaToken.status).toBe(403);
    const asEditor = await exports.default.fetch('https://podkit.test/api/mcp', { headers: { Authorization: `Bearer ${tokens.editor}` } });
    expect(asEditor.status).toBe(403);
  });

  it('disabling the server refuses MCP requests', async () => {
    const h = await adminSession();
    const off = await exports.default.fetch('https://podkit.test/api/mcp/settings', { method: 'PUT', headers: h, body: JSON.stringify({ enabled: false }) });
    expect(off.status).toBe(200);
    expect((await post(tokens.admin, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(404);
    await setMcpEnabled(env.DB, true);
  });
});
