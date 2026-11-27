/** HTTP Range parsing for media delivery and download logging. */

export type RangeSpec =
  | { kind: 'none' }
  /** bytes=start-[end] */
  | { kind: 'from'; start: number; end: number | null }
  /** bytes=-n (the last n bytes) */
  | { kind: 'suffix'; length: number }
  /** Present but not a single byte range we serve (multi-range, other units, malformed). */
  | { kind: 'ignored' };

/** Parse a Range header. Multi-range and malformed headers are ignored (full 200 response). */
export function parseRange(header: string | null | undefined): RangeSpec {
  if (!header) return { kind: 'none' };
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m) return { kind: 'ignored' };
  const [, a, b] = m;
  if (a === '' && b === '') return { kind: 'ignored' };
  if (a === '') {
    const length = Number(b);
    return length > 0 ? { kind: 'suffix', length } : { kind: 'ignored' };
  }
  const start = Number(a);
  const end = b === '' ? null : Number(b);
  if (end !== null && end < start) return { kind: 'ignored' };
  return { kind: 'from', start, end };
}

/** Resolve a range against the object size: inclusive [start, end], or 'unsatisfiable'. */
export function resolveRange(spec: RangeSpec, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (spec.kind === 'none' || spec.kind === 'ignored') return null;
  if (spec.kind === 'suffix') {
    if (size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - spec.length), end: size - 1 };
  }
  if (spec.start >= size) return 'unsatisfiable';
  return { start: spec.start, end: Math.min(spec.end ?? size - 1, size - 1) };
}

/**
 * The byte range a request is logged with, using Docker PodKit's rules: no Range header means the
 * whole file; tiny connectivity probes (2 bytes or fewer) are not logged at all, except
 * bytes=0-1, which players send as a real "is this file there" check and which is then recorded
 * as a metadata request. Returns null when the request must not be logged.
 */
export function loggedRange(header: string | null | undefined, size: number): { start: number; end: number } | null {
  const spec = parseRange(header);
  const last = Math.max(0, size - 1);
  if (spec.kind === 'none' || spec.kind === 'ignored') return { start: 0, end: last };
  if (spec.kind === 'suffix') {
    if (spec.length <= 2) return null;
    return { start: Math.max(0, size - spec.length), end: last };
  }
  const end = spec.end ?? last;
  const requested = end - spec.start + 1;
  if (requested <= 2 && !(spec.start === 0 && end === 1)) return null;
  return { start: spec.start, end: Math.min(end, last) };
}
