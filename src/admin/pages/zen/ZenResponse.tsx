/** One saved Zen report, rendered safely, with follow-up deep dives. */
import { useEffect, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { InputArea } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Loader } from '@cloudflare/kumo/components/loader';
import { ArrowLeft, Copy, DownloadSimple, MagnifyingGlass, Trash, Warning } from '@phosphor-icons/react';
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
  created_at: string;
  follow_ups: { id: number; prompt_summary: string; created_at: string }[];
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
        icon={<Warning weight="fill" />}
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
  return <JobProgress job={job} label="Deep dive in progress" startedAt={startedAt} />;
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
    <div className="mx-auto flex max-w-4xl flex-col gap-6 p-4 sm:p-6">
      {confirmEl}
      <Link href="/admin/zen" className="flex items-center gap-1 text-sm text-kumo-link">
        <ArrowLeft size={14} /> Zen insights
      </Link>
      {error && <Banner variant="error" title="Couldn't load this report" description={error.message} />}
      {loading && !data && (
        <div className="flex justify-center p-12">
          <Loader size="lg" />
        </div>
      )}
      {data && (
        <>
          <header className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={RESPONSE_TYPES[data.response_type]?.badge ?? 'neutral'}>{responseLabel(data.response_type)}</Badge>
              {data.truncated && <Badge variant="warning">May be cut off</Badge>}
            </div>
            <h1 className="text-2xl font-semibold text-kumo-strong">{data.prompt_summary || `Report ${data.id}`}</h1>
            <p className="text-sm text-kumo-subtle">
              {formatDateTime(data.created_at)} · {data.model_used} · {formatTokens(data.prompt_tokens)} in / {formatTokens(data.completion_tokens)} out · about {data.cost}
            </p>
            {data.parent_id && (
              <p className="text-sm">
                Follows up <Link href={`/admin/zen/responses/${data.parent_id}`} className="text-kumo-link underline">an earlier report</Link>.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" icon={<Copy />} onClick={() => void copy()}>
                {copied ? 'Copied' : 'Copy Markdown'}
              </Button>
              <Button size="sm" variant="secondary" icon={<DownloadSimple />} onClick={download}>
                Download
              </Button>
              <Button size="sm" variant="secondary-destructive" icon={<Trash />} onClick={() => void remove()}>
                Delete
              </Button>
            </div>
          </header>
          {actionError && <Banner variant="error" title="Something went wrong" description={actionError} />}

          <article className="rounded-xl border border-kumo-line bg-kumo-base p-5 sm:p-8">
            <ZenMarkdown text={data.response_text} />
          </article>

          {data.follow_ups.length > 0 && (
            <section>
              <h2 className="mb-2 text-lg font-semibold text-kumo-strong">Follow-ups</h2>
              <ul className="list-disc pl-6 text-sm">
                {data.follow_ups.map((f) => (
                  <li key={f.id}>
                    <Link href={`/admin/zen/responses/${f.id}`} className="text-kumo-link underline">
                      {f.prompt_summary}
                    </Link>{' '}
                    <span className="text-kumo-subtle">({formatDateTime(f.created_at)})</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {isStats && (
            <LayerCard>
              <LayerCard.Secondary className="flex items-center gap-2 font-medium">
                <MagnifyingGlass size={18} /> Dig deeper
              </LayerCard.Secondary>
              <LayerCard.Primary className="flex flex-col gap-3">
                {run ? (
                  <DeepDiveRun jobId={run.id} startedAt={run.startedAt} onEnd={() => setRun(null)} />
                ) : (
                  <>
                    <p className="text-sm text-kumo-subtle">Run a deep dive on one thread from this report, with fresh data. Leave the focus empty to let the model pick the biggest open question.</p>
                    <InputArea label="Focus (optional)" value={focus} onValueChange={setFocus} rows={2} placeholder="e.g. Is the Spotify dip real?" />
                    <div>
                      <Button variant="primary" loading={busy} onClick={() => void startDeepDive()}>
                        Start deep dive
                      </Button>
                    </div>
                  </>
                )}
              </LayerCard.Primary>
            </LayerCard>
          )}
        </>
      )}
    </div>
  );
}
