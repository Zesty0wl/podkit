/** Split a stream of records into request-sized batches (row count and JSON byte budget). */

export interface BatchLimits {
  maxRows: number;
  maxBytes: number;
}

export async function* batches<T>(rows: AsyncIterable<T> | Iterable<T>, limits: BatchLimits): AsyncGenerator<T[]> {
  let cur: T[] = [];
  let bytes = 2;
  for await (const r of rows) {
    const size = new TextEncoder().encode(JSON.stringify(r)).byteLength + 1;
    if (cur.length && (cur.length >= limits.maxRows || bytes + size > limits.maxBytes)) {
      yield cur;
      cur = [];
      bytes = 2;
    }
    cur.push(r);
    bytes += size;
  }
  if (cur.length) yield cur;
}

/** Byte ranges for an R2 multipart upload: equal parts, the last one shorter. */
export function partRanges(size: number, partSize: number): { part: number; start: number; end: number }[] {
  const out: { part: number; start: number; end: number }[] = [];
  for (let start = 0, part = 1; start < size; start += partSize, part++) {
    out.push({ part, start, end: Math.min(size, start + partSize) });
  }
  return out;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 2 : 1)} ${units[i]}`;
}
