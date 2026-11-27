/** One saved Zen report, typeset as a document, with follow-up deep dives. */
import { useEffect, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { InputArea } from '@cloudflare/kumo/components/input';
import { Loader } from '@cloudflare/kumo/components/loader';
import { ChevronLeftIcon } from '@primer/octicons-react';
import { AlertIcon, TrashIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi, useJob } from '../../lib/hooks';
import { Link, navigate, useParams } from '../../lib/router';
import { useConfirm } from '../../components/ConfirmDialog';
import { errorMessage, formatDateTime, formatTokens, JobProgress, RESPONSE_TYPES, responseLabel } from './common';
import ZenMarkdown from './ZenMarkdown';

interface ResponseDetail {
  id: number;
  response_type: string;
  prompt_summary: string;
  response_text: string;
  model_used: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  reasoning_tokens: number;
  truncated: boolean;
  parent_id: number | null;
  cost: string;
  cost_usd?: number;
  created_at: string;
  follow_ups: { id: number; prompt_summary: string; created_at: string }[];
}

/** "$0.23": two decimals is plenty for a report's cost. */
function money(d: ResponseDetail): string {
  const n = typeof d.cost_usd === 'number' ? d.cost_usd : Number(String(d.cost).replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n) || (n === 0 && !/\d/.test(String(d.cost)))) return d.cost;
  return n < 0.01 ? 'under $0.01' : `$${n.toFixed(2)}`;
}

function DeepDiveRun({ jobId, startedAt, onEnd }: { jobId: string; startedAt: number; onEnd: () => void }) {
  const job = useJob(jobId, 2500);
  useEffect(() => {
    if (job?.status === 'done') {
      const id = (job.result as { response_id?: number } | null)?.response_id;
      if (id) navigate(`/admin/zen/responses/${id}`);
      onEnd();
    }
  }, [job, onEnd]);
  if (job && (job.status === 'error' || job.status === 'cancelled')) {
    return (
      <Banner
        variant="error"
        icon={<AlertIcon size={16} />}
        title="The deep dive failed"
        description={job.error || 'Cancelled'}
        action={
          <Button size="sm" variant="secondary" onClick={onEnd}>
            Try again
          </Button>
        }
      />
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <JobProgress job={job} label="Deep dive in progress" startedAt={startedAt} />
      <p className="text-sm text-kumo-subtle">This takes one to three minutes. The new report opens when it’s ready.</p>
    </div>
  );
}

export default function ZenResponse() {
  const { id } = useParams<{ id: string }>();
  const { data, error, loading } = useApi<ResponseDetail>(`/api/zen/responses/${id}`);
  const [focus, setFocus] = useState('');
  const [run, setRun] = useState<{ id: string; startedAt: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmEl, confirm] = useConfirm();

  const startDeepDive = async () => {
    if (!data) return;
    setBusy(true);
    setActionError(null);
    try {
      const r = await api.post<{ job_id: string }>('/api/zen/analyses', { kind: 'deep_dive', response_id: data.id, focus: focus.trim() || undefined });
      setRun({ id: r.job_id, startedAt: Date.now() });
    } catch (e) {
      setActionError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!data) return;
    if (!(await confirm({ title: 'Delete this report?', description: 'This cannot be undone.', confirmLabel: 'Delete', destructive: true }))) return;
    try {
      await api.del(`/api/zen/responses/${data.id}`);
      navigate('/admin/zen');
    } catch (e) {
      setActionError(errorMessage(e));
    }
  };

  const copy = async () => {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(data.response_text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard blocked */
    }
  };

  const download = () => {
    if (!data) return;
    const blob = new Blob([data.response_text], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `zen-${data.response_type}-${data.created_at.slice(0, 10)}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const isStats = data?.response_type === 'performance_insights' || data?.response_type === 'performance_deep_dive';

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-8">
      {confirmEl}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link href="/admin/zen" className="inline-flex items-center gap-1 text-sm text-kumo-link hover:underline">
          <ChevronLeftIcon size={16} />
          Zen insights
        </Link>
        {data && (
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => void copy()}>
              {copied ? 'Copied' : 'Copy Markdown'}
            </Button>
            <Button variant="secondary" onClick={download}>
              Download
            </Button>
            <Button variant="ghost" shape="square" icon={<TrashIcon size={16} />} aria-label="Delete this report" title="Delete" onClick={() => void remove()} />
          </div>
        )}
      </div>

      {error && <Banner variant="error" title="Couldn't load this report" description={error.message} />}
      {loading && !data && (
        <div className="flex justify-center p-12">
          <Loader size="lg" />
        </div>
      )}
      {actionError && <Banner variant="error" title="Something went wrong" description={actionError} />}

      {data && (
        <>
          <article className="rounded-xl bg-kumo-base px-5 py-8 ring ring-kumo-line sm:px-12 sm:py-12">
            <header className="mb-10 flex flex-col gap-4 border-b border-kumo-line pb-8">
              <div className="flex flex-wrap items-center gap-2 text-sm text-kumo-subtle">
                <Badge variant={RESPONSE_TYPES[data.response_type]?.badge ?? 'neutral'}>{responseLabel(data.response_type)}</Badge>
                {data.parent_id && (
                  <span>
                    Follows up{' '}
                    <Link href={`/admin/zen/responses/${data.parent_id}`} className="text-kumo-link hover:underline">
                      an earlier report
                    </Link>
                  </span>
                )}
              </div>
              <h1 className="text-3xl leading-tight font-semibold tracking-tight text-balance text-kumo-strong sm:text-4xl">
                {data.prompt_summary || `Report ${data.id}`}
              </h1>
              <p className="text-sm text-kumo-subtle">
                <time dateTime={data.created_at}>{formatDateTime(data.created_at)}</time>
                {' · '}
                {data.model_used}
                {' · '}
                <span
                  title={`${formatTokens(data.prompt_tokens)} tokens in, ${formatTokens(data.completion_tokens)} out${data.reasoning_tokens ? ` (${formatTokens(data.reasoning_tokens)} reasoning)` : ''}`}
                >
                  {money(data)}
                </span>
              </p>
              {data.truncated && (
                <p className="flex items-start gap-2 text-sm text-kumo-warning">
                  <AlertIcon size={16} className="mt-0.5 shrink-0" />
                  The model stopped before it finished, so the end of this report may be missing.
                </p>
              )}
            </header>
            <ZenMarkdown text={data.response_text} />
          </article>

          {data.follow_ups.length > 0 && (
            <section aria-labelledby="zen-followups" className="flex flex-col gap-3">
              <h2 id="zen-followups" className="text-lg font-semibold text-kumo-strong">
                Follow-ups
              </h2>
              <ul className="divide-y divide-kumo-line overflow-hidden rounded-xl bg-kumo-base ring ring-kumo-line">
                {data.follow_ups.map((f) => (
                  <li key={f.id} className="group relative flex flex-col gap-0.5 px-5 py-4 transition-colors hover:bg-kumo-tint sm:px-6">
                    <Link
                      href={`/admin/zen/responses/${f.id}`}
                      className="font-medium text-kumo-strong after:absolute after:inset-0 after:content-[''] group-hover:underline"
                    >
                      {f.prompt_summary}
                    </Link>
                    <span className="text-xs text-kumo-subtle">{formatDateTime(f.created_at)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {isStats && (
            <section aria-labelledby="zen-dig" className="flex flex-col gap-4 rounded-xl bg-kumo-elevated p-5 ring ring-kumo-hairline sm:p-6">
              <div className="flex flex-col gap-1">
                <h2 id="zen-dig" className="text-lg font-semibold text-kumo-strong">
                  Dig deeper
                </h2>
                <p className="text-sm text-kumo-subtle">
                  Follow one thread from this report into fresh data. Leave the focus empty and Zen picks the biggest open question.
                </p>
              </div>
              {run ? (
                <DeepDiveRun jobId={run.id} startedAt={run.startedAt} onEnd={() => setRun(null)} />
              ) : (
                <>
                  <InputArea label="Focus (optional)" value={focus} onValueChange={setFocus} rows={2} placeholder="e.g. Is the Spotify dip real?" />
                  <div className="flex justify-end">
                    <Button variant="primary" loading={busy} onClick={() => void startDeepDive()}>
                      Start deep dive
                    </Button>
                  </div>
                </>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
