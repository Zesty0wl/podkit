import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { hashPassword } from '../src/worker/lib/crypto';
import { isMediaKey, isPublicMediaKey } from '../src/worker/lib/media-keys';
import { adminCsp, adminShell } from '../src/worker/lib/admin-shell';
import { deleteUnusedMedia, freshKey } from '../src/worker/api/core/episodes';
import { readCapped } from '../src/worker/api/core/r2-stream';
import { prepareArtwork } from '../src/worker/integrations/social/service';
import { issueToken } from '../src/worker/mcp/tokens';
import { listenerHash, listenerLabel } from '../src/worker/stats/privacy';
import { scrubAll } from '../src/worker/stats/scrub';
import { getEpisode, getPodcast } from '../src/worker/lib/podcast';
import { sanitizeHtml } from '../src/worker/site/sanitize';
import { safeUrl } from '../src/worker/site/text';
import { safeHref } from '../src/shared/zen-markdown';

const ALLOWED_TAGS = new Set([
  'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup',
  'a', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote', 'q', 'cite', 'abbr', 'time', 'code', 'pre',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'span', 'div', 'figure', 'figcaption', 'img',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
]);
const ALLOWED_ATTRS = new Set(['href', 'title', 'src', 'alt', 'width', 'height', 'colspan', 'rowspan', 'scope', 'datetime', 'start', 'reversed', 'cite', 'rel', 'loading', 'decoding']);

/** Parse sanitiser output again, the way a browser would, and list every element and attribute in it. */
async function reparse(html: string) {
  const found: { tag: string; attrs: [string, string][] }[] = [];
  await new HTMLRewriter()
    .on('*', { element(el) { found.push({ tag: el.tagName.toLowerCase(), attrs: [...el.attributes] as [string, string][] }); } })
    .transform(new Response(html))
    .arrayBuffer();
  return found;
}

async function expectSafe(input: string) {
  const out = await sanitizeHtml(input);
  for (const { tag, attrs } of await reparse(out)) {
    expect(ALLOWED_TAGS.has(tag), `${tag} in ${out}`).toBe(true);
    for (const [name, value] of attrs) {
      expect(ALLOWED_ATTRS.has(name), `${name} in ${out}`).toBe(true);
      if (name === 'href' || name === 'src') expect(value, out).toMatch(/^(https?:\/\/|\/(?![/\\])|mailto:|#)/i);
    }
  }
  return out;
}

describe('show-notes sanitiser', () => {
  it('re-serialises tags so attribute text cannot break out (review finding)', async () => {
    const payload = `<a/title='<zz q="'/href="/>' x><img src=x onerror=alert(1)><meta/http-equiv=refresh content='5;url=https://evil.example/'><a y=">hi</a>`;
    const out = await expectSafe(payload);
    expect(out).not.toMatch(/<img|<meta/i);
    expect(out).toContain('title="&lt;zz q=&quot;"');
    expect(out.endsWith('>hi</a>')).toBe(true);
  });

  it('survives classic mXSS and obfuscation payloads', async () => {
    const payloads = [
      '<svg><p><style><img src=x onerror=alert(1)></style></p></svg>',
      '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
      '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
      '<style><img src="</style><img src=x onerror=alert(1)//">',
      '<!--><img src=x onerror=alert(1)>-->',
      '<![CDATA[<img src=x onerror=alert(1)>]]>',
      '<<img src=x onerror=alert(1)>>',
      '<img src="/ok.png" alt="&quot; onerror=alert(1) x=&quot;">',
      '<img src=x" onerror="alert(1)>',
      '<IMG SRC=JaVaScRiPt:alert(1)>',
      '<a href="java&#115;cript:alert(1)">a</a><a href="&#x6A;avascript:alert(1)">b</a><a href=" javascript:alert(1)">c</a>',
      '<a href="java\tscript:alert(1)">d</a><a href="javascript&colon;alert(1)">e</a><a href="&#106avascript:alert(1)">f</a>',
      '<a href="data:text/html,<script>alert(1)</script>">g</a><a href="vbscript:x">h</a>',
      '<template><img src=x onerror=alert(1)></template><textarea><img src=x onerror=alert(1)></textarea>',
      '<p title="</p><img src=x onerror=alert(1)>">t</p>',
      '<a title="a\'b" href=\'https://ok.test/?a=1&amp;b="2"\'>q</a>',
      '<div><p>a</div><img/src=/a.png/onerror=alert(1)>',
      '<plaintext><img src=x onerror=alert(1)>',
    ];
    for (const p of payloads) await expectSafe(p);
    expect(await sanitizeHtml('<a title="a\'b" href=\'https://ok.test/?a=1&amp;b="2"\'>q</a>'))
      .toBe('<a title="a\'b" href="https://ok.test/?a=1&amp;b=&quot;2&quot;" rel="noopener nofollow ugc">q</a>');
    expect(await sanitizeHtml('<b><i>x</b>y</i></main>z')).toBe('<b><i>x</i></b>yz');
    expect(await sanitizeHtml('a < b &amp; c')).toBe('a &lt; b &amp; c');
  });

  it('refuses protocol-relative and backslash URLs', async () => {
    for (const href of ['//evil.example', '/\\evil.example', '/&#92;evil.example', '/\t/evil.example', '\\\\evil.example', '/&#47;evil.example']) {
      const out = await sanitizeHtml(`<a href="${href}">x</a><img src="${href}">`);
      expect(out, href).toBe('<a>x</a>');
    }
    expect(await sanitizeHtml('<a href="/episode/x">x</a>')).toBe('<a href="/episode/x">x</a>');
    for (const u of ['//evil.example', '/\\evil.example', '/\t/evil.example', '\n//evil.example', 'javascript:alert(1)']) {
      expect(safeUrl(u), u).toBeNull();
      expect(safeHref(u), u).toBeNull();
    }
    expect(safeUrl(' https://ok.test/a ')).toBe('https://ok.test/a');
    expect(safeHref('/stats')).toBe('/stats');
    expect(safeHref('mailto:a@b.test')).toBe('mailto:a@b.test');
  });
});

// ---------------------------------------------------------------------------
// API-level regressions
// ---------------------------------------------------------------------------

const BASE = 'https://podkit.test';

/** Cookie-jar client that passes the same-origin check, from a chosen IP. */
function client(ip = '203.0.113.9') {
  let cookie = '';
  const fetcher = async (path: string, init: RequestInit & { json?: unknown } = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Sec-Fetch-Site', 'same-origin');
    if (!headers.has('CF-Connecting-IP')) headers.set('CF-Connecting-IP', ip);
    if (cookie) headers.set('Cookie', cookie);
    let body = init.body;
    if (init.json !== undefined) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(init.json);
    }
    const res = await exports.default.fetch(`${BASE}${path}`, { ...init, headers, body });
    const set = res.headers.get('Set-Cookie');
    if (set) {
      const m = /pk_session=([^;]*)/.exec(set);
      if (m) cookie = m[1] ? `pk_session=${m[1]}` : '';
    }
    return res;
  };
  return fetcher;
}

const PASSWORD = 'password1234';
const ids: Record<string, number> = {};

async function addUser(name: string, role: string) {
  const r = await env.DB.prepare('INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, ?) RETURNING id')
    .bind(name, `${name}@x.test`, await hashPassword(PASSWORD), role)
    .first<{ id: number }>();
  ids[name] = r!.id;
}

async function signIn(name: string, ip?: string) {
  const c = client(ip);
  const r = await c('/api/auth/login', { method: 'POST', json: { email: `${name}@x.test`, password: PASSWORD } });
  expect(r.status).toBe(200);
  return c;
}

describe('security regressions (API)', () => {
  let admin: ReturnType<typeof client>;
  let editor: ReturnType<typeof client>;
  let reporter: ReturnType<typeof client>;

  beforeAll(async () => {
    await addUser('admin1', 'admin');
    await addUser('editor1', 'editor');
    await addUser('report1', 'report');
    admin = await signIn('admin1');
    editor = await signIn('editor1');
    reporter = await signIn('report1');
  });

  it('only lets clients point artwork at public media, never at backups (finding 2)', async () => {
    await env.MEDIA.put('backups/podkit-20261127-030000Z.ndjson.gz', 'SECRET BACKUP');
    await env.MEDIA.put('riff096-nin-the-downward-spiral.jpg', 'jpeg');
    await env.MEDIA.put('episodes/2024/ep1.jpg', 'jpeg');
    const created = await (await editor('/api/episodes', { method: 'POST', json: { title: 'Key test' } })).json<{ episode: { id: number } }>();
    const id = created.episode.id;
    // Same answer whether or not the private object exists: no existence oracle.
    for (const key of ['backups/podkit-20261127-030000Z.ndjson.gz', 'backups/nope.ndjson.gz', '_private/x.jpg', 'private/x.jpg', 'tmp/x.jpg', 'imports/x.jpg', 'audio/../backups/x', '/abs.jpg', 'a\\b.jpg']) {
      const r = await editor(`/api/episodes/${id}`, { method: 'PATCH', json: { artwork_key: key } });
      expect(r.status, key).toBe(400);
    }
    // Imported Docker keys keep working.
    expect((await editor(`/api/episodes/${id}`, { method: 'PATCH', json: { artwork_key: 'riff096-nin-the-downward-spiral.jpg' } })).status).toBe(200);
    expect((await editor(`/api/episodes/${id}`, { method: 'PATCH', json: { artwork_key: 'episodes/2024/ep1.jpg' } })).status).toBe(200);
    // Even a row that already points at a backup can't get it deleted or sent to a third party.
    await env.DB.prepare('UPDATE episodes SET artwork_key = ? WHERE id = ?').bind('backups/podkit-20261127-030000Z.ndjson.gz', id).run();
    expect((await editor(`/api/episodes/${id}/artwork`, { method: 'DELETE' })).status).toBe(200);
    await deleteUnusedMedia(env, ['backups/podkit-20261127-030000Z.ndjson.gz', 'tmp/x'], -1);
    expect(await env.MEDIA.head('backups/podkit-20261127-030000Z.ndjson.gz')).not.toBeNull();
    await env.DB.prepare('UPDATE episodes SET artwork_key = ? WHERE id = ?').bind('backups/podkit-20261127-030000Z.ndjson.gz', id).run();
    expect(await prepareArtwork(env, (await getEpisode(env.DB, id))!, await getPodcast(env.DB))).toBeNull();
    await env.DB.prepare('DELETE FROM episodes WHERE id = ?').bind(id).run();

    expect(isPublicMediaKey('artwork/x-abc.jpg')).toBe(true);
    expect(isPublicMediaKey('transcripts/x.vtt')).toBe(true);
    expect(isPublicMediaKey('podcast/cover.jpg')).toBe(true);
    expect(isPublicMediaKey('someotherdir/x.jpg')).toBe(false);
    expect(isMediaKey('someotherdir/x.jpg')).toBe(true);
    expect(isMediaKey('backups/x')).toBe(false);
  });

  it('gives new media unguessable keys (finding 6)', () => {
    expect(freshKey('audio/', 'riff-1', 'mp3')).toMatch(/^audio\/riff-1-[a-z2-9]{10}\.mp3$/);
    expect(freshKey('audio/', 'riff-1', 'mp3')).not.toBe(freshKey('audio/', 'riff-1', 'mp3'));
  });

  it('never lets anyone recover listener IPs from the stats (finding 3)', async () => {
    await env.DB.prepare(
      `INSERT INTO downloads (ts, date, hour, ip, user_agent, is_unique, source) VALUES ('2026-11-27T10:00:00Z', '2026-11-27', 10, '86.25.116.47', 'Overcast/3.0', 1, 'media')`,
    ).run();
    await scrubAll(env.DB, env.SECRET_KEY);
    const expected = listenerLabel(await listenerHash('86.25.116.47', 'Overcast/3.0', env.SECRET_KEY));
    const j = await (await reporter('/api/stats/downloads')).json<{ entries: Record<string, unknown>[]; can_reveal_ip: boolean }>();
    expect(j.can_reveal_ip).toBe(false);
    expect(j.entries[0]).not.toHaveProperty('ip');
    expect(j.entries[0].listener).toBe(expected);
    // The search never matches addresses, for admins either.
    for (const q of ['86.25.116.4', '86.25.116.47', '116.47']) {
      for (const who of [reporter, admin]) {
        const k = await (await who(`/api/stats/downloads?q=${encodeURIComponent(q)}`)).json<{ entries: unknown[] }>();
        expect(k.entries, q).toHaveLength(0);
      }
    }
    // A raw IP is not a listener ID.
    expect((await admin('/api/stats/downloads?listener=86.25.116.47')).status).toBe(400);
    // The recent-listens id is the keyed listener ID: not the bare SHA-256 of ip:ua that anyone could brute-force.
    const rec = await (await reporter('/api/stats/recent')).json<{ listens: { listener_id: string }[] }>();
    const id = rec.listens[0].listener_id;
    const bare = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('86.25.116.47\nOvercast/3.0'))).slice(0, 6), (x) => x.toString(16).padStart(2, '0')).join('');
    expect(id).toBe(expected);
    expect(id).not.toContain(bare);
    // Nothing a stats user can read carries any part of the address.
    for (const path of ['/api/stats/downloads', '/api/stats/recent', '/api/stats/pipeline', '/api/stats/explore?start=2026-11-27&end=2026-11-27', '/api/stats/forensics', '/api/stats/forensics?format=markdown']) {
      for (const who of [reporter, admin]) {
        const text = await (await who(path)).text();
        expect(text, path).not.toContain('86.25.116');
      }
    }
    await env.DB.prepare(`DELETE FROM downloads WHERE user_agent = 'Overcast/3.0'`).run();
  });

  it('lets only admins reveal an IP, within 24 hours, and records every reveal', async () => {
    const recent = new Date(Date.now() - 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const old = new Date(Date.now() - 30 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    await env.DB.prepare(`INSERT INTO episodes (id, title, slug, guid, status) VALUES (7001, 'Reveal test', 'reveal-test', 'guid-reveal', 'published')`).run();
    const insert = (ts: string, ip: string) =>
      env.DB.prepare(
        `INSERT INTO downloads (ts, date, hour, episode_id, episode_slug, ip, user_agent, is_unique, source)
         VALUES (?, ?, 10, 7001, 'reveal-test', ?, 'RevealApp/1', 1, 'media') RETURNING id`,
      )
        .bind(ts, ts.slice(0, 10), ip)
        .first<{ id: number }>();
    const fresh = (await insert(recent, '81.2.69.77'))!.id;
    const stale = (await insert(old, '81.2.69.78'))!.id;
    await scrubAll(env.DB, env.SECRET_KEY);
    // A row older than 24 hours whose IP the scrub hasn't reached yet must not be revealed either.
    const lagging = (await insert(old, '81.2.69.79'))!.id;
    await env.DB.prepare(`UPDATE downloads SET listener = 'abcdefabcdef' WHERE id = ?`).bind(lagging).run();
    const reveal = (who: ReturnType<typeof client>, id: number) => who(`/api/stats/downloads/${id}/ip`, { method: 'POST' });

    expect((await reveal(editor, fresh)).status).toBe(403);
    expect((await reveal(reporter, fresh)).status).toBe(403);
    const r = await reveal(admin, fresh);
    expect(r.status).toBe(200);
    const body = await r.json<{ ip: string; listener: string }>();
    expect(body.ip).toBe('81.2.69.77');
    expect(body.listener).toBe(listenerLabel(await listenerHash('81.2.69.77', 'RevealApp/1', env.SECRET_KEY)));

    const ev = await env.DB.prepare(`SELECT message, data, user_id, level FROM events WHERE source = 'privacy' ORDER BY id DESC LIMIT 1`).first<{ message: string; data: string; user_id: number; level: string }>();
    expect(ev!.user_id).toBe(ids.admin1);
    expect(ev!.message).toContain('admin1');
    expect(ev!.message).toContain(body.listener);
    expect(ev!.message).toContain('Reveal test');
    expect(JSON.parse(ev!.data)).toMatchObject({ download_id: fresh, listener: body.listener, episode_id: 7001 });
    expect(`${ev!.message} ${ev!.data}`).not.toContain('81.2.69');

    // After 24 hours the address is gone, whether or not the scrub has run yet.
    const before = await env.DB.prepare(`SELECT COUNT(*) AS n FROM events WHERE source = 'privacy'`).first<{ n: number }>();
    for (const id of [stale, lagging]) {
      const g = await reveal(admin, id);
      expect(g.status).toBe(410);
      expect((await g.json<{ error: string }>()).error).toContain('deleted 24 hours');
    }
    expect((await env.DB.prepare(`SELECT ip FROM downloads WHERE id = ?`).bind(stale).first<{ ip: string }>())!.ip).toBe('');
    const after = await env.DB.prepare(`SELECT COUNT(*) AS n FROM events WHERE source = 'privacy'`).first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
    expect((await reveal(admin, 999999)).status).toBe(404);

    // API tokens can't use it, even an admin's (MCP has its own audited path).
    const { token } = await issueToken(env.DB, ids.admin1, 'reveal test', false);
    const viaToken = await exports.default.fetch(`${BASE}/api/stats/downloads/${fresh}/ip`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    expect(viaToken.status).toBe(403);
    await env.DB.prepare(`DELETE FROM downloads WHERE episode_id = 7001`).run();
    await env.DB.prepare(`DELETE FROM episodes WHERE id = 7001`).run();
  });

  it('locks an account after repeated failures from many IPs (finding 5)', async () => {
    await addUser('target1', 'editor');
    for (let i = 0; i < 20; i++) {
      const r = await client(`198.51.100.${i + 1}`)('/api/auth/login', { method: 'POST', json: { email: i % 2 ? 'target1@x.test' : 'TARGET1', password: 'wrong password' } });
      expect(r.status).toBe(401);
    }
    // Even the right password from a fresh address is refused while the lock lasts.
    const locked = await client('192.0.2.200')('/api/auth/login', { method: 'POST', json: { email: 'target1@x.test', password: PASSWORD } });
    expect(locked.status).toBe(429);
    // Other accounts are unaffected.
    await signIn('editor1', '192.0.2.201');
    // New passwords need 10 characters.
    expect((await admin(`/api/users/${ids.target1}`, { method: 'PATCH', json: { password: 'nine char' } })).status).toBe(400);
  });

  it('keeps API tokens away from user management and restores (finding 8)', async () => {
    const { token } = await issueToken(env.DB, ids.admin1, 'automation', false);
    const bearer = (path: string, init: RequestInit = {}) =>
      exports.default.fetch(`${BASE}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) } });
    expect((await bearer('/api/users')).status).toBe(403);
    expect((await bearer('/api/users', { method: 'POST', body: JSON.stringify({ username: 'Mallory', email: 'm@x.test', role: 'admin' }) })).status).toBe(403);
    expect((await bearer('/api/backup/restore', { method: 'POST', body: JSON.stringify({ key: 'backups/x.ndjson', confirm: 'RESTORE' }) })).status).toBe(403);
    // Ordinary admin API work with the token still works.
    expect((await bearer('/api/backup')).status).toBe(200);
  });

  it('refuses usernames that look like email addresses (finding 10)', async () => {
    expect((await editor('/api/auth/profile', { method: 'PATCH', json: { username: 'admin1@x.test' } })).status).toBe(400);
    expect((await admin('/api/users', { method: 'POST', json: { username: 'a@b', email: 'ab@x.test', role: 'report' } })).status).toBe(400);
    expect((await admin(`/api/users/${ids.report1}`, { method: 'PATCH', json: { username: 'editor1@x.test' } })).status).toBe(400);
    expect((await editor('/api/auth/profile', { method: 'PATCH', json: { username: 'Editor One' } })).status).toBe(200);
  });

  it('refuses to restore a snapshot with no admin, or with an oversized line (findings 4 and 9)', async () => {
    const header = JSON.stringify({ format: 'podkit-backup', version: 1, tables: ['users'] });
    const editorRow = JSON.stringify({ t: 'users', r: { id: 1, username: 'ed', email: 'ed@x.test', role: 'editor', is_active: 1, password_hash: 'x' } });
    await env.MEDIA.put('backups/no-admin.ndjson', `${header}\n${editorRow}\n{"end":true}\n`);
    const r = await admin('/api/backup/restore', { method: 'POST', json: { key: 'backups/no-admin.ndjson', confirm: 'RESTORE' } });
    expect(r.status).toBe(400);
    expect((await r.json<{ error: string }>()).error).toMatch(/no active admin/);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE username = 'admin1'`).first<{ n: number }>())!.n).toBe(1);

    await env.MEDIA.put('backups/huge-line.ndjson', `${header}\n${'x'.repeat(8 * 1024 * 1024 + 10)}\n`);
    const big = await admin('/api/backup/restore', { method: 'POST', json: { key: 'backups/huge-line.ndjson', confirm: 'RESTORE' } });
    expect(big.status).toBe(400);
    expect((await big.json<{ error: string }>()).error).toMatch(/longer than 8 MB/);
  }, 30_000); // Builds and parses an 8 MB line: slow on CI runners.

  it('shows sign-in events to admins only (finding 16)', async () => {
    await client('192.0.2.50')('/api/auth/login', { method: 'POST', json: { email: 'nobody@x.test', password: 'wrong password' } });
    const mine = await (await reporter('/api/activity?limit=200')).json<{ events: { source: string }[]; sources: string[] }>();
    expect(mine.events.some((e) => e.source === 'auth')).toBe(false);
    expect(mine.sources).not.toContain('auth');
    expect((await (await reporter('/api/activity?source=auth')).json<{ events: unknown[] }>()).events).toHaveLength(0);
    const all = await (await admin('/api/activity?source=auth')).json<{ events: unknown[] }>();
    expect(all.events.length).toBeGreaterThan(0);
  });

  it('tells the console which optional integrations are set up (findings 14 and 15)', async () => {
    const before = await (await editor('/api/auth/me')).json<{ features: { ai: boolean; vault: boolean } }>();
    expect(before.features).toEqual({ ai: false, vault: true }); // RIFFOLOGY_VAULT is on in vitest.config.ts
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('ai_settings', ?)`).bind(JSON.stringify({ provider: 'anthropic', anthropic_api_key: { $enc: 'x' } })),
      env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('vault', ?)`).bind(JSON.stringify({ enabled: true, api_key_enc: { $enc: 'x' } })),
    ]);
    const after = await (await editor('/api/auth/me')).json<{ features: { ai: boolean; vault: boolean } }>();
    expect(after.features).toEqual({ ai: true, vault: true });
    expect((await (await client()('/api/auth/me')).json<{ features: unknown }>()).features).toBeNull();
    await env.DB.prepare(`DELETE FROM settings WHERE key IN ('ai_settings', 'vault')`).run();
  });
});

describe('admin console CSP (finding 7)', () => {
  it('allows only our own scripts, plus the hash of any inline script in the shell', async () => {
    const prod = await adminCsp('<script type="module" crossorigin src="/assets/admin-x.js"></script>');
    expect(prod).toContain("script-src 'self'; ");
    expect(prod).toContain("frame-ancestors 'self'");
    expect(prod).toContain("object-src 'none'");
    expect(prod).not.toMatch(/script-src[^;]*unsafe/);
    expect(prod).toContain("style-src 'self' 'unsafe-inline'");
    const dev = await adminCsp('<script type="module">import "/@vite/client";</script><script type="module" src="/@vite/client"></script>');
    expect(dev).toMatch(/script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
    expect(dev).toContain("connect-src 'self' ws: wss:");
  });

  it('sends the CSP with the shell', async () => {
    // The asset store isn't available under vitest, so hand adminShell a stub of it.
    const html = '<!doctype html><div id="root"></div><script type="module" src="/assets/admin-x.js"></script>';
    const c = { env: { ASSETS: { fetch: async () => new Response(html, { headers: { 'Content-Type': 'text/html' } }) } }, req: { url: `${BASE}/admin/login` } };
    const res = await adminShell(c as unknown as Parameters<typeof adminShell>[0]);
    expect(await res.text()).toBe(html);
    expect(res.headers.get('Content-Security-Policy')).toBe(await adminCsp(html));
    expect(res.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('bounded downloads (finding 9)', () => {
  const stream = (chunks: number, size: number) =>
    new ReadableStream<Uint8Array>({
      start(ctrl) {
        for (let i = 0; i < chunks; i++) ctrl.enqueue(new Uint8Array(size));
        ctrl.close();
      },
    });

  it('stops reading a body once it passes the cap', async () => {
    await expect(readCapped(new Response(stream(5, 1024)), 4096, 'feed')).rejects.toThrow(/feed is larger than/);
    await expect(readCapped(new Response('x', { headers: { 'Content-Length': String(30 * 1024 * 1024) } }), 20 * 1024 * 1024, 'artwork')).rejects.toThrow(/20 MB/);
    expect((await readCapped(new Response(stream(3, 1024)), 4096, 'feed')).byteLength).toBe(3072);
  });
});
