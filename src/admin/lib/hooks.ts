import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';

/** GET a JSON resource. Re-fetches when `path` changes; `reload()` refetches on demand. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(!!path);
  const seq = useRef(0);

  const load = useCallback(async () => {
    if (!path) return;
    const mine = ++seq.current;
    setLoading(true);
    try {
      const d = await api.get<T>(path);
      if (mine === seq.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (mine === seq.current) setError(e as Error);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void load();
  }, [load]);

  return { data, error, loading, reload: load, setData };
}

/** Poll a background job (/api/jobs/:id) until it finishes. */
export interface JobStatus {
  id: string;
  type: string;
  status: 'queued' | 'running' | 'done' | 'error' | 'cancelled';
  progress: number;
  message: string;
  result: unknown;
  error: string | null;
}

export function useJob(jobId: string | null, intervalMs = 2000) {
  const [job, setJob] = useState<JobStatus | null>(null);
  useEffect(() => {
    if (!jobId) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const j = await api.get<JobStatus>(`/api/jobs/${jobId}`);
        if (stop) return;
        setJob(j);
        if (j.status === 'queued' || j.status === 'running') timer = setTimeout(tick, intervalMs);
      } catch {
        if (!stop) timer = setTimeout(tick, intervalMs * 2);
      }
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [jobId, intervalMs]);
  return job;
}
