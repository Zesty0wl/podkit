/**
 * D1 snapshots: every data table written as gzip-compressed JSON lines to R2 `backups/`, and a
 * restore that reads one back. Media files are not included: they already live in R2. Download
 * rows are written without their IP address (listener IDs only). Restoring a snapshot made before
 * listener IDs existed brings back IP addresses without IDs; the privacy scrub gives those rows
 * IDs and deletes the addresses (stats/scrub.ts).
 *
 * File format (podkit-backup v1), one JSON value per line:
 *   {"format":"podkit-backup","version":1,"created_at":"…","tables":["users",…],"show":"…"}
 *   {"t":"users","r":{…row…}}            (rows, grouped by table, parents before children)
 *   {"end":true,"counts":{"users":2,…}}
 */
import { all, first } from '../../lib/db';
import { streamToR2 } from './r2-stream';

export const BACKUP_PREFIX = 'backups/';
/** Tables that are session state or transient and are never backed up or restored. */
const SKIP = new Set(['sessions', 'user_tokens', 'uploads', 'upload_parts', 'login_attempts', 'login_codes', 'jobs', 'd1_migrations', 'agent_lists']);
const PAGE = 1000;
const CHUNK_BYTES = 800_000;

export interface BackupInfo {
  key: string;
  name: string;
  size: number;
  uploaded: string;
}

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function listTables(db: D1Database): Promise<string[]> {
  const rows = await all<{ name: string }>(
    db,
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name`,
  );
  const names = rows.map((r) => r.name).filter((n) => !SKIP.has(n));
  // Parents before children so inserts satisfy foreign keys.
  const deps = new Map<string, string[]>();
  for (const n of names) {
    try {
      const fks = await all<{ table: string }>(db, `PRAGMA foreign_key_list(${q(n)})`);
      deps.set(n, fks.map((f) => f.table).filter((t) => t !== n && names.includes(t)));
    } catch {
      deps.set(n, []);
    }
  }
  const out: string[] = [];
  const visit = (n: string, seen: Set<string>) => {
    if (out.includes(n) || seen.has(n)) return;
    seen.add(n);
    for (const d of deps.get(n) ?? []) visit(d, seen);
    out.push(n);
  };
  names.forEach((n) => visit(n, new Set()));
  return out;
}

async function columnsOf(db: D1Database, table: string): Promise<string[]> {
  const cols = await all<{ name: string }>(db, `PRAGMA table_info(${q(table)})`);
  return cols.map((c) => c.name);
}

export async function createBackup(env: Env, opts: { includeDownloads: boolean; includeEvents: boolean; label?: string }): Promise<BackupInfo & { counts: Record<string, number> }> {
  const db = env.DB;
  let tables = await listTables(db);
  if (!opts.includeDownloads) tables = tables.filter((t) => t !== 'downloads');
  if (!opts.includeEvents) tables = tables.filter((t) => t !== 'events');
  const show = await first<{ title: string }>(db, 'SELECT title FROM podcast WHERE id = 1');
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '').replace('T', '-');
  const key = `${BACKUP_PREFIX}podkit-${stamp}${opts.label ? `-${opts.label}` : ''}.ndjson.gz`;

  const gzip = new CompressionStream('gzip');
  const writer = gzip.writable.getWriter();
  const enc = new TextEncoder();
  const upload = streamToR2(env.MEDIA, key, gzip.readable as ReadableStream<Uint8Array>, { contentType: 'application/gzip' });
  const counts: Record<string, number> = {};
  try {
    await writer.write(enc.encode(JSON.stringify({ format: 'podkit-backup', version: 1, created_at: new Date().toISOString(), tables, show: show?.title ?? '' }) + '\n'));
    for (const t of tables) {
      counts[t] = 0;
      let last = -Infinity;
      for (;;) {
        const rows = await all<Record<string, unknown>>(
          db,
          `SELECT rowid AS __rid, * FROM ${q(t)} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
          last === -Infinity ? -9007199254740991 : last,
          PAGE,
        );
        if (!rows.length) break;
        let chunk = '';
        for (const r of rows) {
          last = r.__rid as number;
          delete r.__rid;
          // Listener IPs are kept for 24 hours only (stats/privacy.ts), so a backup, which may be
          // kept for years, never carries one. The listener ID and network stay.
          if (t === 'downloads' && 'ip' in r) r.ip = '';
          chunk += JSON.stringify({ t, r }) + '\n';
        }
        await writer.write(enc.encode(chunk));
        counts[t] += rows.length;
        if (rows.length < PAGE) break;
      }
    }
    await writer.write(enc.encode(JSON.stringify({ end: true, counts }) + '\n'));
    await writer.close();
  } catch (err) {
    await writer.abort(err).catch(() => {});
    await upload.catch(() => {});
    throw err;
  }
  const { size } = await upload;
  return { key, name: key.slice(BACKUP_PREFIX.length), size, uploaded: new Date().toISOString(), counts };
}

export async function listBackups(env: Env): Promise<BackupInfo[]> {
  const out: BackupInfo[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.MEDIA.list({ prefix: BACKUP_PREFIX, cursor, limit: 1000 });
    for (const o of page.objects) {
      out.push({ key: o.key, name: o.key.slice(BACKUP_PREFIX.length), size: o.size, uploaded: o.uploaded.toISOString() });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => b.uploaded.localeCompare(a.uploaded));
}

export function isBackupKey(key: unknown): key is string {
  return typeof key === 'string' && key.startsWith(BACKUP_PREFIX) && !key.includes('..') && key.length < 300;
}

/** Longest line (one table row) a restore will hold in memory. */
export const MAX_BACKUP_LINE = 8 * 1024 * 1024;

/** Split a byte stream into text lines, refusing any line longer than MAX_BACKUP_LINE. */
async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  const tooLong = () => new RestoreError('The backup file is damaged (a line is longer than 8 MB)');
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += value;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        if (nl > MAX_BACKUP_LINE) throw tooLong();
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) yield line;
      }
      if (buf.length > MAX_BACKUP_LINE) throw tooLong();
    }
    if (buf.trim()) yield buf;
  } finally {
    // Stopping early (an error, or a scan that found what it needed) must not leave the R2 read open.
    await reader.cancel().catch(() => {});
  }
}

export class RestoreError extends Error {}

/** Open a snapshot: gzip or plain NDJSON, header checked. */
async function openSnapshot(env: Env, key: string) {
  const head = await env.MEDIA.get(key, { range: { offset: 0, length: 2 } });
  if (!head) throw new RestoreError('Backup file not found');
  const magic = new Uint8Array(await head.arrayBuffer());
  const obj = await env.MEDIA.get(key);
  if (!obj) throw new RestoreError('Backup file not found');
  const gz = magic[0] === 0x1f && magic[1] === 0x8b;
  const body = gz ? obj.body.pipeThrough(new DecompressionStream('gzip')) : obj.body;

  const iter = lines(body as ReadableStream<Uint8Array>);
  const first = await iter.next();
  let header: { format?: string; version?: number; tables?: string[] };
  try {
    header = JSON.parse(first.value ?? '');
  } catch {
    await iter.return(undefined);
    throw new RestoreError('This is not a PodKit backup file');
  }
  if (header.format !== 'podkit-backup' || !Array.isArray(header.tables)) {
    await iter.return(undefined);
    throw new RestoreError('This is not a PodKit backup file');
  }
  if ((header.version ?? 0) > 1) {
    await iter.return(undefined);
    throw new RestoreError('This backup was made by a newer version of PodKit');
  }
  return { tables: header.tables as string[], iter };
}

/**
 * True if the snapshot has an active admin (read before anything is deleted). One without a password can
 * still sign in with Google, Apple or email, or get back in with the SECRET_KEY.
 */
async function snapshotHasAdmin(env: Env, key: string): Promise<boolean> {
  const { iter } = await openSnapshot(env, key);
  try {
    for await (const line of iter) {
      let rec: { t?: string; r?: Record<string, unknown>; end?: boolean };
      try {
        rec = JSON.parse(line);
      } catch {
        throw new RestoreError('The backup file is damaged (unreadable line)');
      }
      if (rec.end) break;
      const r = rec.r;
      if (rec.t === 'users' && r && r.role === 'admin' && Number(r.is_active ?? 1) !== 0 && r.email) return true;
    }
    return false;
  } finally {
    await iter.return(undefined);
  }
}

/**
 * Replace the tables in a snapshot with its rows. Tables not in the snapshot are left alone.
 * Every row is inserted with the columns that exist today, so older snapshots restore into a
 * newer schema.
 */
export async function restoreBackup(env: Env, key: string): Promise<Record<string, number>> {
  const db = env.DB;
  const { tables: snapshotTables, iter } = await openSnapshot(env, key);
  const existing = new Set(await listTables(db));
  const tables = snapshotTables.filter((t) => existing.has(t));
  // The snapshot replaces the users table: refuse one that would leave nobody able to sign in.
  if (tables.includes('users') && !(await snapshotHasAdmin(env, key))) {
    await iter.return(undefined);
    throw new RestoreError('This backup has no active admin account, so restoring it would lock everyone out');
  }
  const cols = new Map<string, string[]>();
  for (const t of tables) cols.set(t, await columnsOf(db, t));

  // Clear the snapshot's tables, children first, in one transaction.
  await db.batch([
    db.prepare('PRAGMA defer_foreign_keys = on'),
    ...[...tables].reverse().map((t) => db.prepare(`DELETE FROM ${q(t)}`)),
  ]);

  const counts: Record<string, number> = {};
  let pending: { t: string; rows: Record<string, unknown>[]; bytes: number } | null = null;
  const flush = async () => {
    if (!pending || !pending.rows.length) return;
    const tcols = cols.get(pending.t)!;
    const present = tcols.filter((c) => pending!.rows.some((r) => Object.prototype.hasOwnProperty.call(r, c)));
    if (present.length) {
      const select = present.map((c) => `json_extract(value, ${`'$."${c.replace(/'/g, "''").replace(/"/g, '\\"')}"'`})`).join(', ');
      await db
        .prepare(`INSERT INTO ${q(pending.t)} (${present.map(q).join(', ')}) SELECT ${select} FROM json_each(?)`)
        .bind(JSON.stringify(pending.rows))
        .run();
    }
    counts[pending.t] = (counts[pending.t] ?? 0) + pending.rows.length;
    pending = null;
  };

  for await (const line of iter) {
    let rec: { t?: string; r?: Record<string, unknown>; end?: boolean };
    try {
      rec = JSON.parse(line);
    } catch {
      throw new RestoreError('The backup file is damaged (unreadable line)');
    }
    if (rec.end) break;
    if (!rec.t || !rec.r || !cols.has(rec.t)) continue;
    const size = line.length;
    if (pending && (pending.t !== rec.t || pending.bytes + size > CHUNK_BYTES)) await flush();
    if (!pending) pending = { t: rec.t, rows: [], bytes: 0 };
    pending.rows.push(rec.r);
    pending.bytes += size;
  }
  await flush();
  // The schema always has the podcast row; recreate a default if the snapshot lacked one.
  await db.prepare('INSERT OR IGNORE INTO podcast (id) VALUES (1)').run();
  return counts;
}
