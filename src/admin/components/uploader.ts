/**
 * Resumable multipart uploads to /api/uploads (R2 multipart behind the Worker).
 * Parts go up three at a time with per-byte progress; an interrupted upload of the same file
 * (same name, size and modified time) continues where it stopped.
 */
import { api, ApiError } from '../lib/api';

export interface UploadProgress {
  loaded: number;
  total: number;
  fraction: number;
  /** Bytes per second over the last few seconds. */
  rate: number;
}

interface UploadState {
  id: string;
  key: string;
  part_size: number;
  size: number;
  parts: { part_number: number; size: number }[];
}

export interface UploadOptions {
  file: File;
  purpose: 'audio' | 'backup';
  episodeId?: number;
  /** Audio duration measured in the browser; sent with completion. */
  durationSeconds?: number | null;
  onProgress?: (p: UploadProgress) => void;
  signal?: AbortSignal;
  concurrency?: number;
}

const resumeKey = (o: UploadOptions) => `podkit.upload:${o.purpose}:${o.episodeId ?? ''}:${o.file.name}:${o.file.size}:${o.file.lastModified}`;

function store(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: no resume */
  }
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function putPart(url: string, blob: Blob, onBytes: (n: number) => void, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => onBytes(e.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else {
        let msg = xhr.statusText || `HTTP ${xhr.status}`;
        try {
          msg = JSON.parse(xhr.responseText).error ?? msg;
        } catch {
          /* not JSON */
        }
        reject(new ApiError(xhr.status, msg));
      }
    };
    xhr.onerror = () => reject(new Error('Network error while uploading'));
    xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

/** Upload a file; resolves with the completion response of /api/uploads/:id/complete. */
export async function uploadFile<T = unknown>(o: UploadOptions): Promise<T> {
  const rk = resumeKey(o);
  let state: UploadState | null = null;
  const previous = read(rk);
  if (previous) {
    try {
      state = await api.get<UploadState>(`/api/uploads/${previous}`);
    } catch {
      state = null;
    }
  }
  if (!state) {
    state = await api.post<UploadState>('/api/uploads', {
      purpose: o.purpose,
      episode_id: o.episodeId,
      filename: o.file.name,
      content_type: o.file.type,
      size: o.file.size,
    });
    store(rk, state.id);
  }
  const { id, part_size } = state;
  const total = Math.ceil(o.file.size / part_size);
  const done = new Set(state.parts.map((p) => p.part_number));
  const inflight = new Map<number, number>();
  let completedBytes = state.parts.reduce((s, p) => s + p.size, 0);
  const samples: [number, number][] = [];

  const report = () => {
    const loaded = completedBytes + [...inflight.values()].reduce((a, b) => a + b, 0);
    const now = performance.now();
    samples.push([now, loaded]);
    while (samples.length > 2 && now - samples[0][0] > 5000) samples.shift();
    const [t0, b0] = samples[0];
    const rate = now > t0 ? ((loaded - b0) / (now - t0)) * 1000 : 0;
    o.onProgress?.({ loaded, total: o.file.size, fraction: o.file.size ? loaded / o.file.size : 1, rate });
  };
  report();

  const queue = Array.from({ length: total }, (_, i) => i + 1).filter((n) => !done.has(n));
  const worker = async () => {
    for (;;) {
      const n = queue.shift();
      if (n === undefined) return;
      const blob = o.file.slice((n - 1) * part_size, Math.min(o.file.size, n * part_size));
      for (let attempt = 1; ; attempt++) {
        try {
          inflight.set(n, 0);
          await putPart(`/api/uploads/${id}/parts/${n}`, blob, (b) => {
            inflight.set(n, b);
            report();
          }, o.signal);
          inflight.delete(n);
          completedBytes += blob.size;
          report();
          break;
        } catch (e) {
          inflight.delete(n);
          if ((e as Error).name === 'AbortError' || attempt >= 4 || (e instanceof ApiError && e.status < 500 && e.status !== 429)) throw e;
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.concurrency ?? 3, Math.max(1, queue.length)) }, worker));
  const result = await api.post<T>(`/api/uploads/${id}/complete`, { duration_seconds: o.durationSeconds ?? undefined });
  store(rk, null);
  return result;
}

/** Abandon an upload (frees the parts already stored). */
export async function cancelUpload(o: Pick<UploadOptions, 'file' | 'purpose' | 'episodeId'>): Promise<void> {
  const rk = resumeKey(o as UploadOptions);
  const id = read(rk);
  store(rk, null);
  if (id) await api.del(`/api/uploads/${id}`).catch(() => {});
}

/** True when a previous upload of this exact file can be resumed. */
export function canResume(o: Pick<UploadOptions, 'file' | 'purpose' | 'episodeId'>): boolean {
  return !!read(resumeKey(o as UploadOptions));
}

/** Audio duration in seconds measured by the browser (null if it can't tell). */
export function audioDuration(file: File, timeoutMs = 20000): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    let settled = false;
    const finish = (v: number | null) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      audio.removeAttribute('src');
      resolve(v);
    };
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null);
    audio.onerror = () => finish(null);
    setTimeout(() => finish(null), timeoutMs);
    audio.src = url;
  });
}
