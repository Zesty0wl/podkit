/** Live progress for a background job (polls /api/jobs/:id). */
import { useEffect, useRef } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Meter } from '@cloudflare/kumo/components/meter';
import { api } from '../lib/api';
import { useJob, type JobStatus } from '../lib/hooks';
import { notify } from './toast';

export function JobProgress({
  jobId,
  label,
  onDone,
  cancellable = false,
}: {
  jobId: string;
  label: string;
  onDone?: (job: JobStatus) => void;
  cancellable?: boolean;
}) {
  const job = useJob(jobId, 1500);
  const fired = useRef<string | null>(null);
  useEffect(() => {
    if (job && job.status !== 'queued' && job.status !== 'running' && fired.current !== job.id) {
      fired.current = job.id;
      onDone?.(job);
    }
  }, [job, onDone]);

  if (!job) return <Meter label={label} value={0} customValue="Starting…" />;
  const pct = Math.round((job.progress ?? 0) * 100);
  if (job.status === 'error') {
    return (
      <p role="alert" className="text-sm text-kumo-danger">
        {label} failed: {job.error ?? 'unknown error'}
      </p>
    );
  }
  if (job.status === 'cancelled') return <p className="text-sm text-kumo-subtle">{label} was cancelled.</p>;
  return (
    <div className="flex items-end gap-3">
      <div className="min-w-0 flex-1" aria-live="polite">
        <Meter label={job.message || label} value={pct} customValue={job.status === 'done' ? 'Done' : `${pct}%`} />
      </div>
      {cancellable && (job.status === 'queued' || job.status === 'running') && (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => api.post(`/api/jobs/${job.id}/cancel`).catch((e) => notify.error(e, 'Could not cancel'))}
        >
          Cancel
        </Button>
      )}
    </div>
  );
}
