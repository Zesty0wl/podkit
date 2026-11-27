#!/usr/bin/env -S npx tsx
/**
 * Push a Docker PodKit export bundle (made by tools/migrate/export.py) into a PodKit Worker.
 *
 *   npm run podkit-import -- import  <bundle>  [--media-dir DIR] [--force] [--skip-media]
 *   npm run podkit-import -- data    <bundle>        data only (re-runnable)
 *   npm run podkit-import -- media   <bundle>        media only (resumable)
 *   npm run podkit-import -- verify  --old-feed URL [--new-feed URL] [<bundle>]
 *   npm run podkit-import -- finish  [--lock]        --lock = cut-over done: re-enable integrations, lock import
 *   npm run podkit-import -- invites                 (re)issue password links for imported users
 *   npm run podkit-import -- status
 *
 * Target and credentials: --url https://… (or PODKIT_URL) and an admin API token in PODKIT_TOKEN
 * (or --token; the environment keeps it out of your shell history). See MIGRATING.md.
 */
import { createReadStream, existsSync, openSync, readFileSync, readSync, closeSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { batches, formatBytes, partRanges } from './lib/batch';
import { compareFeeds, parseFeed } from './lib/feed';

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

interface Args {
  command: string;
  bundle?: string;
  url: string;
  token: string;
  mediaDir?: string;
  concurrency: number;
  force: boolean;
  lock: boolean;
  skipMedia: boolean;
  oldFeed?: string;
  newFeed?: string;
  yes: boolean;
  glossary: 'auto' | 'on' | 'off';
}

const COMMANDS = ['import', 'data', 'media', 'verify', 'finish', 'invites', 'status', 'help'];

function parseArgs(argv: string[]): Args {
  const a: Args = {
    command: 'help',
    url: process.env.PODKIT_URL ?? '',
    token: process.env.PODKIT_TOKEN ?? '',
    concurrency: 4,
    force: false,
    lock: false,
    skipMedia: false,
    yes: false,
    glossary: 'auto',
  };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    const next = () => {
      const x = argv[++i];
      if (x === undefined) die(`${v} needs a value`);
      return x;
    };
    switch (v) {
      case '--url': a.url = next(); break;
      case '--token': a.token = next(); break;
      case '--media-dir': a.mediaDir = next(); break;
      case '--concurrency': a.concurrency = Math.max(1, Math.min(16, Number(next()) || 4)); break;
      case '--force': a.force = true; break;
      case '--lock': a.lock = true; break;
      case '--skip-media': a.skipMedia = true; break;
      case '--glossary': a.glossary = 'on'; break;
      case '--no-glossary': a.glossary = 'off'; break;
      case '--old-feed': a.oldFeed = next(); break;
      case '--new-feed': a.newFeed = next(); break;
      case '--yes': case '-y': a.yes = true; break;
      case '-h': case '--help': a.command = 'help'; return a;
      default:
        if (v.startsWith('--')) die(`Unknown option ${v}`);
        rest.push(v);
    }
  }
  if (rest[0] && COMMANDS.includes(rest[0])) a.command = rest.shift()!;
  else if (rest[0]) a.command = 'import';
  a.bundle = rest[0] ? resolve(rest[0]) : undefined;
  a.url = a.url.replace(/\/+$/, '');
  return a;
}

function die(msg: string): never {
  console.error(`podkit-import: ${msg}`);
  process.exit(1);
}

const log = (msg = '') => console.log(msg);

// ---------------------------------------------------------------------------
// HTTP with retries
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(public status: number, message: string, public body: Record<string, unknown> = {}) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Api {
  constructor(private base: string, private token: string) {}

  async request<T = Record<string, unknown>>(method: string, path: string, body?: unknown, opts: { raw?: Uint8Array; headers?: Record<string, string>; tries?: number } = {}): Promise<T> {
    const tries = opts.tries ?? 7;
    let wait = 1000;
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${this.base}/api/import${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(opts.headers ?? {}),
          },
          body: (opts.raw as BodyInit | undefined) ?? (body !== undefined ? JSON.stringify(body) : undefined),
          signal: AbortSignal.timeout(10 * 60_000),
        });
      } catch (err) {
        if (attempt >= tries) throw new Error(`${method} ${path}: ${(err as Error).message}`);
        await sleep(wait);
        wait = Math.min(wait * 2, 30_000);
        continue;
      }
      const text = await res.text();
      let data: Record<string, unknown> = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { error: text.slice(0, 300) };
      }
      if (res.ok) return data as T;
      const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
      if (retryable && attempt < tries) {
        const ra = Number(res.headers.get('Retry-After'));
        await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : wait);
        wait = Math.min(wait * 2, 30_000);
        continue;
      }
      throw new ApiError(res.status, `${method} ${path}: ${res.status} ${String(data.error ?? res.statusText)}`, data);
    }
  }
}

// ---------------------------------------------------------------------------
// Bundle
// ---------------------------------------------------------------------------

interface Manifest {
  format: string;
  format_version: number;
  kind: 'full' | 'delta';
  created_at: string;
  since: string | null;
  youtube_from: string | null;
  source: { app_version: string; schema_version: number; timezone: string };
  show: { title: string; base_url: string; guid: string | null };
  counts: Record<string, number>;
  dropped_settings: Record<string, unknown>;
  secret_names: string[];
  warnings: string[];
  files: Record<string, { sha256: string; bytes: number; rows: number | null }>;
}

type Row = Record<string, unknown>;

function readManifest(dir: string): Manifest {
  const p = join(dir, 'manifest.json');
  if (!existsSync(p)) die(`${p} not found: is ${dir} an export bundle?`);
  const m = JSON.parse(readFileSync(p, 'utf8')) as Manifest;
  if (m.format !== 'podkit-export') die(`${p} is not a PodKit export manifest`);
  return m;
}

async function verifyChecksums(dir: string, m: Manifest): Promise<void> {
  for (const [name, info] of Object.entries(m.files)) {
    const h = createHash('sha256');
    for await (const chunk of createReadStream(join(dir, name))) h.update(chunk as Buffer);
    if (h.digest('hex') !== info.sha256) die(`${name} does not match its checksum in manifest.json (incomplete copy?)`);
  }
}

function hasFile(dir: string, m: Manifest, name: string): boolean {
  return name in m.files && existsSync(join(dir, name));
}

async function* readJsonl(path: string): AsyncGenerator<Row> {
  const stream = createReadStream(path);
  const input = path.endsWith('.gz') ? stream.pipe(createGunzip()) : stream;
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim()) yield JSON.parse(line) as Row;
  }
}

async function readAll(path: string): Promise<Row[]> {
  const out: Row[] = [];
  for await (const r of readJsonl(path)) out.push(r);
  return out;
}

// ---------------------------------------------------------------------------
// Progress line
// ---------------------------------------------------------------------------

class Progress {
  private started = Date.now();
  private last = 0;
  done = 0;
  constructor(private label: string, private total: number, private bytes: boolean) {}
  add(n: number) {
    this.done += n;
    this.draw();
  }
  draw(force = false) {
    const now = Date.now();
    if (!force && now - this.last < 250) return;
    this.last = now;
    const secs = Math.max(0.001, (now - this.started) / 1000);
    const rate = this.done / secs;
    const pct = this.total ? Math.min(100, (this.done / this.total) * 100) : 100;
    const eta = rate > 0 && this.total > this.done ? Math.round((this.total - this.done) / rate) : 0;
    const fmt = (n: number) => (this.bytes ? formatBytes(n) : n.toLocaleString('en-GB'));
    const width = 24;
    const filled = Math.round((pct / 100) * width);
    const line = `  ${this.label} [${'#'.repeat(filled)}${'.'.repeat(width - filled)}] ${pct.toFixed(1)}%  ${fmt(this.done)}/${fmt(this.total)}  ${fmt(Math.round(rate))}/s${eta ? `  ETA ${formatEta(eta)}` : ''}`;
    if (process.stdout.isTTY) process.stdout.write(`\r${line.padEnd(110)}`);
  }
  end(summary: string) {
    this.draw(true);
    if (process.stdout.isTTY) process.stdout.write('\n');
    log(`  ${this.label}: ${summary}`);
  }
}

function formatEta(s: number): string {
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  return `${Math.floor(s / 3600)}h${String(Math.round((s % 3600) / 60)).padStart(2, '0')}m`;
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

interface Status {
  format_versions: number[];
  schema: { ok: boolean; missing: string[] };
  locked: boolean;
  empty: boolean;
  podcast: { title: string; guid: string | null; base_url: string; timezone: string };
  counts: Record<string, number>;
  import_state: { source: { title?: string; guid?: string | null } | null; runs: number; paused: string[]; finished_at: string | null };
  downloads_watermark: number;
  limits: { max_json_bytes: number; max_rows: number; part_size: number; max_part_bytes: number };
  me: { id: number; username: string };
}

async function preflight(api: Api, m: Manifest | null, force: boolean): Promise<Status> {
  const st = await api.request<Status>('GET', '/status');
  log(`Target: "${st.podcast.title}" (${st.podcast.base_url || 'no base URL yet'}), signed in as ${st.me.username}`);
  if (st.locked) die('The target has finished its import and is locked; nothing more can be imported.');
  if (!st.schema.ok) die(`The target database is missing tables (${st.schema.missing.join(', ')}). Run "npm run db:migrate" first.`);
  if (m) {
    if (!st.format_versions.includes(m.format_version)) die(`The target does not support bundle format ${m.format_version}; update it first.`);
    const same = (m.show.guid && st.podcast.guid === m.show.guid) || st.import_state.source?.title === m.show.title;
    if (!st.empty && !same && !force) {
      die(`The target already has a show ("${st.podcast.title}") that does not match this bundle ("${m.show.title}"). Use an empty deployment or --force.`);
    }
    log(st.empty ? 'Target is empty: fresh import.' : `Target already has this show: resuming / updating (run ${st.import_state.runs + 1}).`);
  }
  return st;
}

async function importData(api: Api, dir: string, m: Manifest, st: Status, force: boolean, glossary: Args['glossary']): Promise<void> {
  await api.request('POST', '/begin', { manifest: m, force });
  const maxBytes = Math.min(1_000_000, st.limits.max_json_bytes / 2);
  const maxRows = st.limits.max_rows;
  const totals: Record<string, { written: number; skipped: number }> = {};
  const warn: string[] = [];

  const note = (kind: string, r: { written?: number; skipped?: number; warnings?: string[] }) => {
    const t = (totals[kind] ??= { written: 0, skipped: 0 });
    t.written += r.written ?? 0;
    t.skipped += r.skipped ?? 0;
    for (const w of r.warnings ?? []) warn.push(`${kind}: ${w}`);
  };

  if (m.kind === 'full') {
    const podcast = JSON.parse(readFileSync(join(dir, 'podcast.json'), 'utf8'));
    const pr = await api.request<{ theme?: string; written: number; warnings: string[] }>('POST', '/records/podcast', { record: podcast });
    note('podcast', pr);
    log(`  podcast: "${podcast.title}", website theme ${podcast.website_theme} -> ${pr.theme === 'kept' ? 'kept the current theme' : `preset ${pr.theme}`}`);

    const settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
    const sr = await api.request<{ written: number; sealed: string[]; dropped: string[]; paused: string[]; glossary: number; warnings: string[] }>(
      'POST', '/records/settings', { ...settings, glossary_mode: glossary });
    note('settings', sr);
    log(`  settings: ${sr.written} documents; secrets re-encrypted: ${sr.sealed.join(', ') || 'none'}`);
    if (sr.dropped.length) log(`  settings not migrated: ${sr.dropped.join(', ')}`);
    if (sr.glossary) log(`  transcript glossary: ${sr.glossary} corrections`);
    else if (glossary === 'auto') log('  transcript glossary: not seeded (only for the Riffology theme; --glossary forces it)');
    if (sr.paused.length) log(`  paused until "finish --lock": ${sr.paused.join(', ')}`);

    for (const kind of ['users', 'api_tokens', 'episodes', 'zen_prompts', 'zen_responses'] as const) {
      const file = `${kind}.jsonl`;
      if (!hasFile(dir, m, file)) continue;
      for await (const rows of batches(readJsonl(join(dir, file)), { maxRows: Math.min(maxRows, 200), maxBytes })) {
        note(kind, await api.request('POST', `/records/${kind}`, { rows }));
      }
      log(`  ${kind}: ${totals[kind]?.written ?? 0} imported${totals[kind]?.skipped ? `, ${totals[kind].skipped} skipped` : ''}`);
    }
  }

  for (const kind of ['youtube_videos', 'social_posts'] as const) {
    const file = `${kind}.jsonl`;
    if (!hasFile(dir, m, file)) continue;
    for await (const rows of batches(readJsonl(join(dir, file)), { maxRows: Math.min(maxRows, 500), maxBytes })) {
      note(kind, await api.request('POST', `/records/${kind}`, { rows }));
    }
    log(`  ${kind}: ${totals[kind]?.written ?? 0} imported${totals[kind]?.skipped ? `, ${totals[kind].skipped} skipped` : ''}`);
  }

  if (hasFile(dir, m, 'downloads.jsonl.gz') || hasFile(dir, m, 'downloads.jsonl')) {
    const file = hasFile(dir, m, 'downloads.jsonl.gz') ? 'downloads.jsonl.gz' : 'downloads.jsonl';
    const reset = await api.request<{ deleted: number }>('POST', '/downloads/youtube-reset', { from: m.kind === 'delta' ? m.youtube_from : null });
    const status = await api.request<Status>('GET', '/status');
    const watermark = status.downloads_watermark;
    const total = m.files[file]?.rows ?? 0;
    const bar = new Progress('downloads', total, false);
    let sent = 0;
    async function* pending() {
      for await (const r of readJsonl(join(dir, file))) {
        if (r.source !== 'youtube' && typeof r.lid === 'number' && r.lid <= watermark) {
          bar.add(1);
          continue; // already imported on an earlier run
        }
        yield r;
      }
    }
    for await (const rows of batches(pending(), { maxRows: Math.min(maxRows, 2400), maxBytes })) {
      const r = await api.request<{ written: number; skipped: number }>('POST', '/records/downloads', { rows });
      note('downloads', r);
      sent += rows.length;
      bar.add(rows.length);
    }
    bar.end(`${totals.downloads?.written ?? 0} rows written, ${total - sent} already there` +
      (reset.deleted ? `, ${reset.deleted} earlier YouTube rows replaced` : ''));
  }

  if (warn.length) {
    log('\nWarnings from the target:');
    for (const w of warn.slice(0, 100)) log(`  - ${w}`);
    if (warn.length > 100) log(`  … and ${warn.length - 100} more`);
  }
}

// ---------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------

interface MediaEntry {
  key: string;
  size: number;
  mtime: number;
  content_type: string;
  sha256?: string;
  referenced?: boolean;
}

interface UploadState {
  [origin: string]: { uploads: Record<string, { upload_id: string; part_size: number; size: number; parts: Record<string, string> }> };
}

class StateFile {
  data: UploadState;
  private timer: NodeJS.Timeout | null = null;
  constructor(private path: string) {
    this.data = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as UploadState) : {};
  }
  uploads(origin: string) {
    return ((this.data[origin] ??= { uploads: {} }).uploads);
  }
  save(now = false) {
    const write = () => {
      this.timer = null;
      writeFileSync(`${this.path}.tmp`, JSON.stringify(this.data));
      renameSync(`${this.path}.tmp`, this.path);
    };
    if (now) {
      if (this.timer) clearTimeout(this.timer);
      write();
    } else if (!this.timer) {
      this.timer = setTimeout(write, 1000);
    }
  }
}

function readRange(path: string, start: number, end: number): Uint8Array {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(end - start);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, start + off);
      if (n === 0) throw new Error(`${path} is shorter than expected`);
      off += n;
    }
    return buf;
  } finally {
    closeSync(fd);
  }
}

async function importMedia(api: Api, origin: string, dir: string, mediaDir: string, concurrency: number, st: Status): Promise<number> {
  const listFile = join(dir, 'media.jsonl');
  if (!existsSync(listFile)) die(`${listFile} not found (the export was run with --no-media?)`);
  if (!existsSync(mediaDir)) die(`Media directory ${mediaDir} not found. Copy podkit-data/media there or pass --media-dir.`);
  const entries = (await readAll(listFile)) as unknown as MediaEntry[];

  log('Checking what is already uploaded…');
  const remote = new Map<string, { size: number; sha256: string | null }>();
  let cursor: string | null = null;
  do {
    const r: { objects: { key: string; size: number; sha256: string | null }[]; cursor: string | null } =
      await api.request('GET', `/media/list${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const o of r.objects) remote.set(o.key, { size: o.size, sha256: o.sha256 });
    cursor = r.cursor;
  } while (cursor);

  const PRIVATE = ['backups/', '_private/', 'private/', 'tmp/', 'imports/'];
  const todo: MediaEntry[] = [];
  const problems: string[] = [];
  let skippedBytes = 0;
  for (const e of entries) {
    if (PRIVATE.some((p) => e.key.startsWith(p))) {
      problems.push(`${e.key}: in a folder that is private on Cloudflare; not uploaded`);
      continue;
    }
    const have = remote.get(e.key);
    if (have && have.size === e.size && (!have.sha256 || !e.sha256 || have.sha256 === e.sha256)) {
      skippedBytes += e.size;
      continue;
    }
    todo.push(e);
  }
  const totalBytes = todo.reduce((n, e) => n + e.size, 0);
  log(`Media: ${entries.length} files; ${entries.length - todo.length} already uploaded (${formatBytes(skippedBytes)}); ` +
    `${todo.length} to upload (${formatBytes(totalBytes)}), ${concurrency} at a time.`);
  if (!todo.length) return 0;

  const state = new StateFile(join(dir, '.import-state.json'));
  const uploads = state.uploads(origin);
  const partSize = st.limits.part_size;
  const bar = new Progress('media', totalBytes, true);
  let failed = 0;

  async function uploadOne(e: MediaEntry): Promise<void> {
    const path = join(mediaDir, ...e.key.split('/'));
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      problems.push(`${e.key}: file not found in ${mediaDir}`);
      failed++;
      return;
    }
    const sha256 = size === e.size ? e.sha256 : undefined;
    if (size !== e.size) problems.push(`${e.key}: size changed since the export (${e.size} -> ${size}); uploaded the current file`);
    const headers = { 'X-Mtime': String(e.mtime) };

    if (size <= partSize) {
      const body = readRange(path, 0, size);
      await api.request('PUT', `/media/object?key=${encodeURIComponent(e.key)}`, undefined, {
        raw: body,
        headers: { ...headers, 'Content-Type': e.content_type, ...(sha256 ? { 'X-Sha256': sha256 } : {}) },
      });
      bar.add(size);
      return;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      let u = uploads[e.key];
      if (!u || u.size !== size || u.part_size !== partSize) {
        const r = await api.request<{ upload_id: string }>('POST', '/media/multipart/create', {
          key: e.key, content_type: e.content_type, sha256, mtime: e.mtime, size,
        });
        u = uploads[e.key] = { upload_id: r.upload_id, part_size: partSize, size, parts: {} };
        state.save(true);
      }
      try {
        for (const { part, start, end } of partRanges(size, partSize)) {
          if (u.parts[part]) {
            bar.add(end - start);
            continue;
          }
          const r = await api.request<{ etag: string }>('PUT',
            `/media/multipart/part?key=${encodeURIComponent(e.key)}&upload_id=${encodeURIComponent(u.upload_id)}&part=${part}`,
            undefined, { raw: readRange(path, start, end), headers: { 'Content-Type': 'application/octet-stream' } });
          u.parts[part] = r.etag;
          state.save();
          bar.add(end - start);
        }
        await api.request('POST', '/media/multipart/complete', {
          key: e.key, upload_id: u.upload_id, size,
          parts: Object.entries(u.parts).map(([n, etag]) => ({ part_number: Number(n), etag })),
        });
        delete uploads[e.key];
        state.save(true);
        return;
      } catch (err) {
        // The upload id expired or was aborted: start this file again once.
        if (err instanceof ApiError && err.status === 409 && err.body.restart && attempt === 0) {
          const already = Object.keys(u.parts).length * partSize;
          bar.add(-Math.min(already, size));
          delete uploads[e.key];
          state.save(true);
          continue;
        }
        throw err;
      }
    }
  }

  const queue = [...todo].sort((a, b) => b.size - a.size);
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    for (let e = queue.shift(); e; e = queue.shift()) {
      try {
        await uploadOne(e);
      } catch (err) {
        failed++;
        problems.push(`${e.key}: ${(err as Error).message}`);
      }
    }
  }));
  state.save(true);
  bar.end(`${todo.length - failed} uploaded, ${failed} failed`);
  for (const p of problems) log(`  - ${p}`);
  if (failed) log('Some files failed. Run the same command again: finished files are skipped and big files resume.');
  return failed;
}

// ---------------------------------------------------------------------------
// Verify, finish, invites
// ---------------------------------------------------------------------------

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': 'PodKit-migration-verify/1.0', 'Cache-Control': 'no-cache' }, redirect: 'follow' });
  if (!res.ok) die(`${url}: HTTP ${res.status}`);
  return res.text();
}

async function verify(args: Args, api: Api | null): Promise<number> {
  if (!args.oldFeed) die('verify needs --old-feed <URL of the live Docker PodKit feed>');
  const newUrl = args.newFeed ?? (args.url ? `${args.url}/feed.xml` : die('verify needs --url or --new-feed'));
  log(`Comparing\n  old: ${args.oldFeed}\n  new: ${newUrl}`);
  const [oldXml, newXml] = await Promise.all([fetchText(args.oldFeed), fetchText(newUrl)]);
  const diff = compareFeeds(parseFeed(oldXml), parseFeed(newXml));
  log(`${diff.compared} episodes compared.`);
  for (const n of diff.notes) log(`  note: ${n}`);
  for (const e of diff.errors) log(`  ERROR: ${e}`);
  let errors = diff.errors.length;

  if (api && args.bundle && existsSync(join(args.bundle, 'media.jsonl'))) {
    const entries = (await readAll(join(args.bundle, 'media.jsonl'))) as unknown as MediaEntry[];
    const remote = new Map<string, number>();
    let cursor: string | null = null;
    do {
      const r: { objects: { key: string; size: number }[]; cursor: string | null } =
        await api.request('GET', `/media/list${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      for (const o of r.objects) remote.set(o.key, o.size);
      cursor = r.cursor;
    } while (cursor);
    const missing = entries.filter((e) => remote.get(e.key) !== e.size);
    log(`Media: ${entries.length - missing.length}/${entries.length} files present with the right size.`);
    for (const e of missing.slice(0, 50)) log(`  ERROR: media ${e.key} ${remote.has(e.key) ? 'has the wrong size' : 'is missing'}`);
    errors += missing.length;
  }
  log(errors ? `\n${errors} difference(s). Do not cut over until they are fixed.` : '\nNo differences: podcast apps will see the same feed.');
  return errors ? 1 : 0;
}

async function finish(api: Api, lock: boolean): Promise<void> {
  const r = await api.request<{
    counts: Record<string, number>; downloads_linked: number; missing_media: string[]; media_objects: number;
    scheduled_episodes: { id: number; slug: string; published_at: string }[]; dropped_settings: Record<string, unknown>;
    paused: string[]; restored: string[]; locked: boolean;
  }>('POST', '/finish', { lock });
  log('Target now holds:');
  for (const [k, v] of Object.entries(r.counts)) log(`  ${k.padEnd(24)} ${v.toLocaleString('en-GB')}`);
  log(`  ${'media objects'.padEnd(24)} ${r.media_objects}`);
  if (r.missing_media.length) {
    log(`\n${r.missing_media.length} file(s) the episodes refer to are not in R2 yet:`);
    for (const k of r.missing_media.slice(0, 30)) log(`  - ${k}`);
  }
  if (r.scheduled_episodes.length) {
    log('\nScheduled episodes (UTC). Check these release times in the admin console:');
    for (const e of r.scheduled_episodes) log(`  - ${e.slug}: ${e.published_at}`);
  }
  if (Object.keys(r.dropped_settings).length) log(`\nNot migrated (not needed on Cloudflare): ${Object.keys(r.dropped_settings).join(', ')}`);
  if (r.paused.length) log(`\nStill paused until "finish --lock": ${r.paused.join(', ')}`);
  if (r.restored.length) log(`\nSwitched back on: ${r.restored.join(', ')}`);
  if (r.locked) log('\nImport locked. The /api/import endpoints are now closed for this deployment.');
}

async function invites(api: Api): Promise<void> {
  const r = await api.request<{ invites: { username: string; email: string; role: string; url: string; expires_at: string }[] }>('POST', '/invites', {});
  if (!r.invites.length) {
    log('No imported users are waiting for a password link.');
    return;
  }
  log(`\nPassword links for imported users (one use each, valid until ${r.invites[0].expires_at.slice(0, 10)}).`);
  log('Send each person their own link; anyone with a link can set that account\'s password.');
  for (const i of r.invites) log(`  ${i.username} <${i.email}> (${i.role})\n    ${i.url}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const HELP = `PodKit migration importer (Docker PodKit -> PodKit on Cloudflare)

Usage: npm run podkit-import -- <command> [bundle] [options]

Commands
  import <bundle>   preflight, data, media, password links, finish (re-runnable)
  data <bundle>     database records only
  media <bundle>    media files only (resumes interrupted uploads)
  verify            compare the new feed with the old one: --old-feed URL [--new-feed URL] [bundle]
  finish [--lock]   recompute and report; --lock after cut-over re-enables paused integrations
                    (social posting, YouTube sync) and closes the import API for good
  invites           new one-time password links for imported users
  status            show what the target holds

Options
  --url URL         the PodKit Worker (or PODKIT_URL), e.g. https://podkit-riffology.example.workers.dev
  --token pk_...    admin API token (better: export PODKIT_TOKEN=pk_...)
  --media-dir DIR   media files (default: <bundle>/media)
  --concurrency N   parallel media uploads (default 4)
  --skip-media      import: data only
  --glossary        seed the legacy Riffology transcript glossary (default: only for the riffology theme)
  --no-glossary     never seed them
  --force           import into a deployment that holds a different show
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'help') {
    log(HELP);
    return;
  }
  const needsApi = args.command !== 'verify' || !!args.url;
  if (needsApi) {
    if (!args.url) die('Set the target with --url or PODKIT_URL');
    if (!/^https?:\/\//.test(args.url)) die('--url must start with https:// (or http:// for wrangler dev)');
    if (!args.token) die('Set an admin API token in PODKIT_TOKEN (create one on the MCP page of the new admin console)');
    if (args.url.startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(args.url)) {
      die('Use https:// for remote targets: the bundle carries secrets');
    }
  }
  const api = needsApi ? new Api(args.url, args.token) : null;

  switch (args.command) {
    case 'status': {
      const st = await api!.request<Status>('GET', '/status');
      log(JSON.stringify(st, null, 2));
      return;
    }
    case 'verify':
      process.exitCode = await verify(args, api);
      return;
    case 'finish':
      await finish(api!, args.lock);
      return;
    case 'invites':
      await invites(api!);
      return;
  }

  if (!args.bundle) die(`${args.command} needs the bundle directory`);
  const m = readManifest(args.bundle);
  log(`Bundle: ${m.kind} export of "${m.show.title}" (${m.show.base_url}), PodKit ${m.source.app_version}, schema ${m.source.schema_version}, made ${m.created_at}`);
  for (const w of m.warnings ?? []) log(`  export warning: ${w}`);
  await verifyChecksums(args.bundle, m);
  const st = await preflight(api!, m, args.force);

  const doData = args.command === 'import' || args.command === 'data';
  const doMedia = (args.command === 'import' && !args.skipMedia && m.kind === 'full') || args.command === 'media';
  if (doData) {
    log('\nImporting data…');
    await importData(api!, args.bundle, m, st, args.force, args.glossary);
  }
  let failed = 0;
  if (doMedia) {
    log('\nUploading media…');
    failed = await importMedia(api!, args.url, args.bundle, resolve(args.mediaDir ?? join(args.bundle, 'media')), args.concurrency, st);
  }
  if (args.command === 'import') {
    if (m.kind === 'full' && doData) {
      // Only on the first run: new links would cancel ones already sent to people.
      if (st.import_state.runs === 0) await invites(api!);
      else log('\nPassword links were issued on the first run. "npm run podkit-import -- invites" makes new ones (the old ones stop working).');
    }
    log('');
    await finish(api!, false);
    log(failed ? '\nFinished with errors: run the same command again.' : `\nDone. Next: npm run podkit-import -- verify --old-feed ${m.show.base_url}/feed.xml --url ${args.url} ${args.bundle}`);
  }
  if (failed) process.exitCode = 2;
}

main().catch((err) => {
  console.error(`\npodkit-import: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
