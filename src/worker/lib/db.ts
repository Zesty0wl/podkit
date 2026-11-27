/** Thin typed helpers over D1. */

export type SqlValue = string | number | null | boolean;

function bindAll(stmt: D1PreparedStatement, params: SqlValue[]): D1PreparedStatement {
  return params.length ? stmt.bind(...params.map((p) => (typeof p === 'boolean' ? (p ? 1 : 0) : p))) : stmt;
}

export async function first<T>(db: D1Database, sql: string, ...params: SqlValue[]): Promise<T | null> {
  return bindAll(db.prepare(sql), params).first<T>();
}

export async function all<T>(db: D1Database, sql: string, ...params: SqlValue[]): Promise<T[]> {
  const r = await bindAll(db.prepare(sql), params).all<T>();
  return r.results;
}

export async function run(db: D1Database, sql: string, ...params: SqlValue[]): Promise<D1Result> {
  return bindAll(db.prepare(sql), params).run();
}

export function stmt(db: D1Database, sql: string, ...params: SqlValue[]): D1PreparedStatement {
  return bindAll(db.prepare(sql), params);
}

/** Build "SET a = ?, b = ?" from a partial object, restricted to allowed columns. */
export function updateSet(
  patch: Record<string, unknown>,
  allowed: readonly string[],
): { sql: string; params: SqlValue[] } {
  const cols: string[] = [];
  const params: SqlValue[] = [];
  for (const k of allowed) {
    if (Object.prototype.hasOwnProperty.call(patch, k)) {
      cols.push(`${k} = ?`);
      const v = patch[k];
      params.push(v === undefined ? null : typeof v === 'object' && v !== null ? JSON.stringify(v) : (v as SqlValue));
    }
  }
  return { sql: cols.join(', '), params };
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
