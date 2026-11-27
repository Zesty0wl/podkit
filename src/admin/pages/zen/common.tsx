/** Shared bits for the Zen and transcript pages. */
import { useEffect, useState } from 'react';
import { Meter } from '@cloudflare/kumo/components/meter';
import { Loader } from '@cloudflare/kumo/components/loader';
import type { JobStatus } from '../../lib/hooks';

export const RESPONSE_TYPES: Record<string, { label: string; badge: 'blue' | 'purple' | 'teal' | 'orange' | 'neutral' }> = {
  episode_recommendations: { label: 'Episode ideas', badge: 'purple' },
  performance_insights: { label: 'Stats explained', badge: 'blue' },
  performance_deep_dive: { label: 'Deep dive', badge: 'teal' },
};

export function responseLabel(type: string): string {
  return RESPONSE_TYPES[type]?.label ?? type.replace(/_/g, ' ');
}

const dtf = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : dtf.format(d);
}

export function formatTokens(n: number | null | undefined): string {
  return (n ?? 0).toLocaleString('en-GB');
}

/** Seconds since `since`, ticking every second while `active`. */
export function useElapsed(since: number | null, active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return since ? Math.max(0, Math.round((now - since) / 1000)) : 0;
}

export function formatElapsed(s: number): string {
  const m = Math.floor(s / 60);
  return m ? `${m} min ${String(s % 60).padStart(2, '0')} s` : `${s} s`;
}

/** Progress for a running job (from useJob). */
export function JobProgress({ job, label, startedAt }: { job: JobStatus | null; label: string; startedAt?: number | null }) {
  const running = !job || job.status === 'queued' || job.status === 'running';
  const elapsed = useElapsed(startedAt ?? null, running);
  const pct = Math.round((job?.progress ?? 0) * 100);
  return (
    <div className="flex flex-col gap-2" aria-live="polite">
      <div className="flex items-center gap-2 text-sm">
        {running && <Loader size="sm" />}
        <span className="font-medium text-kumo-strong">{label}</span>
        {startedAt ? <span className="text-kumo-subtle tabular-nums">{formatElapsed(elapsed)}</span> : null}
      </div>
      <Meter label={job?.message || 'Starting…'} value={pct} customValue={`${pct}%`} />
    </div>
  );
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
