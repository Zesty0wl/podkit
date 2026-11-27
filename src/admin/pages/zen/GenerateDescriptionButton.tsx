/** "Write with AI" for an episode description, embedded in the episode editor. */
import { useEffect, useRef, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Loader } from '@cloudflare/kumo/components/loader';
import { Sparkle } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useJob } from '../../lib/hooks';
import { Link } from '../../lib/router';
import { useSession } from '../../lib/session';
import { useConfirm } from '../../components/ConfirmDialog';
import { errorMessage, formatElapsed, useElapsed } from './common';

export interface GenerateDescriptionButtonProps {
  episodeId: number;
  /** Current title/notes the AI should use as context. */
  context: { title: string; description: string; notes?: string };
  onGenerated: (descriptionHtml: string) => void;
}

interface DescriptionResult {
  description: string;
  model: string;
  cost: string;
  warning?: string;
}

export default function GenerateDescriptionButton({ episodeId, context, onGenerated }: GenerateDescriptionButtonProps) {
  const [jobId, setJobId] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const job = useJob(jobId, 2000);
  const running = !!jobId && (!job || job.status === 'queued' || job.status === 'running');
  const elapsed = useElapsed(startedAt, running);
  const delivered = useRef<string | null>(null);
  const { session } = useSession();
  const [confirmEl, confirm] = useConfirm();

  useEffect(() => {
    if (!job || !jobId) return;
    if (job.status === 'done' && delivered.current !== jobId) {
      delivered.current = jobId;
      const r = job.result as DescriptionResult | null;
      if (r?.description) {
        onGenerated(r.description);
        setNote(r.warning ? r.warning : `Written by ${r.model} (about ${r.cost}). Review it before publishing.`);
      } else setError('No description came back. Please try again.');
      setJobId(null);
    } else if (job.status === 'error' || job.status === 'cancelled') {
      setError(job.error || 'The description could not be generated.');
      setJobId(null);
    }
  }, [job, jobId, onGenerated]);

  const start = async () => {
    if (
      context.description.replace(/<[^>]*>/g, '').trim() &&
      !(await confirm({ title: 'Replace the current description?', description: 'An AI-written one will take its place.', confirmLabel: 'Replace' }))
    ) {
      return;
    }
    setError(null);
    setNote(null);
    setStarting(true);
    try {
      const r = await api.post<{ job_id: string }>(`/api/zen/episodes/${episodeId}/description`, { title: context.title, notes: context.notes ?? '' });
      setJobId(r.job_id);
      setStartedAt(Date.now());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStarting(false);
    }
  };

  // No AI provider key yet: nothing to run. Admins get a pointer to where it's set up.
  if (!session.features?.ai && !jobId) {
    return session.user?.role === 'admin' ? (
      <Link href="/admin/ai" className="text-xs text-kumo-link hover:underline">
        Set up AI to write show notes
      </Link>
    ) : null;
  }

  return (
    <div className="flex flex-col gap-1">
      {confirmEl}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="secondary" icon={<Sparkle />} loading={starting} disabled={running} onClick={() => void start()}>
          Write with AI
        </Button>
        {running && (
          <span className="flex items-center gap-2 text-sm text-kumo-subtle" aria-live="polite">
            <Loader size="sm" /> {job?.message || 'Starting…'} {formatElapsed(elapsed)}
          </span>
        )}
      </div>
      {error && <p className="text-sm text-kumo-danger">{error}</p>}
      {note && !error && <p className="text-xs text-kumo-subtle">{note}</p>}
    </div>
  );
}
