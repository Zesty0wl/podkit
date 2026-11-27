/**
 * Settings documents (one JSON value per key). Secrets inside a document are stored as
 * {"$enc": "..."} and must be read with getSecret()/revealSecrets().
 */
import { all, first, run } from './db';
import { decryptString, encryptString } from './crypto';
import { nowIso } from './time';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type EncryptedValue = { $enc: string };

export function isEncrypted(v: unknown): v is EncryptedValue {
  return typeof v === 'object' && v !== null && typeof (v as EncryptedValue).$enc === 'string';
}

export async function getSetting<T = Record<string, Json>>(db: D1Database, key: string, fallback: T): Promise<T> {
  const row = await first<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export async function getSettings(db: D1Database, keys: string[]): Promise<Record<string, unknown>> {
  if (!keys.length) return {};
  const rows = await all<{ key: string; value: string }>(
    db,
    `SELECT key, value FROM settings WHERE key IN (${keys.map(() => '?').join(',')})`,
    ...keys,
  );
  const out: Record<string, unknown> = {};
  for (const r of rows) {
    try {
      out[r.key] = JSON.parse(r.value);
    } catch {
      /* ignore corrupt value */
    }
  }
  return out;
}

export async function setSetting(db: D1Database, key: string, value: unknown): Promise<void> {
  await run(
    db,
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    JSON.stringify(value),
    nowIso(),
  );
}

/** Merge a patch into a settings document (shallow). Keys set to undefined are removed. */
export async function patchSetting(db: D1Database, key: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
  const cur = await getSetting<Record<string, unknown>>(db, key, {});
  const next: Record<string, unknown> = { ...cur };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  await setSetting(db, key, next);
  return next;
}

export async function sealSecret(env: Env, plaintext: string): Promise<EncryptedValue> {
  return { $enc: await encryptString(env.SECRET_KEY, plaintext) };
}

export async function openSecret(env: Env, value: unknown): Promise<string | null> {
  if (typeof value === 'string') return value || null; // tolerate plaintext (e.g. tests)
  if (!isEncrypted(value)) return null;
  try {
    return await decryptString(env.SECRET_KEY, value.$enc);
  } catch {
    return null;
  }
}

/** Read one secret field from a settings document. */
export async function getSecret(env: Env, key: string, field: string): Promise<string | null> {
  const doc = await getSetting<Record<string, unknown>>(env.DB, key, {});
  return openSecret(env, doc[field]);
}

/**
 * Copy of a settings document safe to send to the browser: secrets become
 * { set: true, hint: '…abcd' } and are never decrypted for display beyond the last 4 chars.
 */
export async function redactSecrets(env: Env, doc: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (isEncrypted(v)) {
      const plain = await openSecret(env, v);
      out[k] = { set: !!plain, hint: plain ? '…' + plain.slice(-4) : '' };
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = await redactSecrets(env, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}
