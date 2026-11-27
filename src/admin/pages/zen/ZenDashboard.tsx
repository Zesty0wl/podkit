/** Zen insights: start AI analyses of the show's stats and browse earlier reports. */
import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Empty } from '@cloudflare/kumo/components/empty';
import { InputArea } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Loader } from '@cloudflare/kumo/components/loader';
import { Select } from '@cloudflare/kumo/components/select';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { ChartBar, Lightbulb, MagnifyingGlass, Sparkle, Trash, Warning } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi, useJob } from '../../lib/hooks';
import { Link, navigate } from '../../lib/router';
import { can, useSession } from '../../lib/session';
import { useConfirm } from '../../components/ConfirmDialog';
import { notify } from '../../components/toast';
import { errorMessage, formatDateTime, formatTokens, JobProgress, RESPONSE_TYPES, responseLabel } from './common';

export interface ZenResponseSummary {
  id: number;
  response_type: string;
  prompt_summary: string;
  model_used: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  truncated: boolean;
  parent_id: number | null;
  cost: string;
  created_at: string;
}

interface Dashboard {
  configured: boolean;
  provider: string | null;
  provider_name: string | null;
  default_model: string | null;
  analysis_model: string | null;
  responses: ZenResponseSummary[];
  counts: Record<string, number>;
  running: { id: string; kind: string; status: string; progress: number; message: string; created_at: string }[];
}

type Kind = 'performance_insights' | 'episode_recommendations' | 'deep_dive';

const ANALYSES: { kind: Kind; title: string; icon: React.ReactNode; text: string }[] = [
  {
    kind: 'performance_insights',
    title: 'Explain my stats',
    icon: <ChartBar size={20} />,
    text: 'A forensic read of the last 30 to 60 days: every spike and dip, how much is real listening, and which sources are bots or scrapers.',
  },
  {
    kind: 'episode_recommendations',
    title: 'What should we record next?',
    icon: <Lightbulb size={20} />,
    text: 'Up to three episode ideas argued from your own catalogue: comparable episodes, launch benchmarks and expected downloads.',
  },
  {
    kind: 'deep_dive',
    title: 'Deep dive',
    icon: <MagnifyingGlass size={20} />,
    text: 'Pick one thread (your focus, or the biggest unexplained change) and dig into the evidence, building on an earlier stats report.',
  },
];

const AUTO = '__auto__';

function RunningAnalysis({ jobId, kind, startedAt, onDone }: { jobId: string; kind: string; startedAt: number; onDone: () => void }) {
  const job = useJob(jobId, 2500);
  useEffect(() => {
    if (job?.status === 'done') {
      const id = (job.result as { response_id?: number } | null)?.response_id;
      onDone();
      if (id) navigate(`/admin/zen/responses/${id}`);
    } else if (job && job.status !== 'queued' && job.status !== 'running') {
      onDone();
    }
  }, [job, onDone]);
  if (job && (job.status === 'error' || job.status === 'cancelled')) {
    return <Banner variant="error" icon={<Warning weight="fill" />} title="The analysis failed" description={job.error || 'Cancelled'} />;
  }
  const label = kind === 'deep_dive' ? 'Deep dive' : responseLabel(kind);
  return (
    <LayerCard>
      <LayerCard.Primary>
        <JobProgress job={job} label={`${label} in progress`} startedAt={startedAt} />
        <p className="mt-2 text-xs text-kumo-subtle">You can leave this page; the report will appear in the history when it's ready.</p>
      </LayerCard.Primary>
    </LayerCard>
  );
}

export default function ZenDashboard() {
  const { session } = useSession();
  const isAdmin = can(session.user, 'admin');
  const { data, error, loading, reload } = useApi<Dashboard>('/api/zen');
  const models = useApi<{ models: { id: string; name: string }[]; source: string }>(data?.configured ? '/api/zen/models' : null);
  const [model, setModel] = useState<string>(AUTO);
  const [running, setRunning] = useState<{ id: string; kind: string; startedAt: number } | null>(null);
  const [failedRun, setFailedRun] = useState<{ id: string; kind: string } | null>(null);
  const [starting, setStarting] = useState<Kind | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [focus, setFocus] = useState('');
  const [baseReport, setBaseReport] = useState<string>('');
  const [filter, setFilter] = useState('all');
  const [confirmEl, confirm] = useConfirm();

  // Pick up an analysis that was already running when the page loaded.
  useEffect(() => {
    if (!running && data?.running?.length) {
      const r = data.running.find((x) => x.kind !== 'description');
      if (r) setRunning({ id: r.id, kind: r.kind, startedAt: Date.parse(r.created_at) || Date.now() });
    }
  }, [data, running]);

  const insightReports = useMemo(() => (data?.responses ?? []).filter((r) => r.response_type === 'performance_insights' || r.response_type === 'performance_deep_dive'), [data]);

  const start = async (kind: Kind) => {
    setStarting(kind);
    setStartError(null);
    setFailedRun(null);
    try {
      const body: Record<string, unknown> = { kind };
      if (model !== AUTO) body.model = model;
      if (kind === 'deep_dive') {
        if (baseReport) body.response_id = Number(baseReport);
        if (focus.trim()) body.focus = focus.trim();
      }
      const r = await api.post<{ job_id: string }>('/api/zen/analyses', body);
      setRunning({ id: r.job_id, kind, startedAt: Date.now() });
    } catch (e) {
      setStartError(errorMessage(e));
    } finally {
      setStarting(null);
    }
  };

  const remove = async (id: number) => {
    if (!(await confirm({ title: 'Delete this report?', description: 'This cannot be undone.', confirmLabel: 'Delete', destructive: true }))) return;
    try {
      await api.del(`/api/zen/responses/${id}`);
      await reload();
    } catch (e) {
      notify.error(errorMessage(e), 'Couldn’t delete the report');
    }
  };

  const rows = (data?.responses ?? []).filter((r) => filter === 'all' || r.response_type === filter);
  const modelItems: Record<string, string> = { [AUTO]: `Automatic${data?.analysis_model ? ` (${data.analysis_model})` : ' (strongest available)'}` };
  for (const m of models.data?.models ?? []) modelItems[m.id] = m.name;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6 p-4 sm:p-6">
      {confirmEl}
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold text-kumo-strong">
            <Sparkle size={24} /> Zen insights
          </h1>
          <p className="mt-1 text-sm text-kumo-subtle">AI reports that explain your downloads and suggest what to record next.</p>
        </div>
        {isAdmin && (
          <div className="flex gap-2">
            <Link href="/admin/zen/prompts">
              <Button variant="secondary" size="sm">
                Prompts
              </Button>
            </Link>
            <Link href="/admin/ai">
              <Button variant="secondary" size="sm">
                AI settings
              </Button>
            </Link>
          </div>
        )}
      </header>

      {error && <Banner variant="error" title="Couldn't load Zen" description={error.message} />}
      {loading && !data && (
        <div className="flex justify-center p-12">
          <Loader size="lg" />
        </div>
      )}

      {data && !data.configured && (
        <Banner
          variant="alert"
          icon={<Warning weight="fill" />}
          title="No AI provider set up yet"
          description={isAdmin ? 'Add an Anthropic or OpenAI API key to run analyses.' : 'Ask an admin to add an Anthropic or OpenAI API key.'}
          action={isAdmin ? <Link href="/admin/ai">Open AI settings</Link> : undefined}
        />
      )}

      {data?.configured && (
        <section className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <p className="text-sm text-kumo-subtle">
              Using {data.provider_name}. Reports take one to three minutes and cost a few pence each.
            </p>
            <Select
              label="Model"
              className="w-72"
              value={model}
              onValueChange={(v) => setModel((v as string | null) ?? AUTO)}
              items={modelItems}
            />
          </div>

          {running && (
            <RunningAnalysis
              jobId={running.id}
              kind={running.kind}
              startedAt={running.startedAt}
              onDone={() => {
                setFailedRun(running);
                setRunning(null);
                void reload();
              }}
            />
          )}
          {failedRun && !running && <FailedNotice jobId={failedRun.id} onDismiss={() => setFailedRun(null)} />}
          {startError && <Banner variant="error" title="Couldn't start the analysis" description={startError} />}

          <div className="grid gap-4 md:grid-cols-3">
            {ANALYSES.map((a) => (
              <LayerCard key={a.kind} className="h-full min-w-0">
                <LayerCard.Secondary className="flex items-center gap-2 font-medium">
                  {a.icon}
                  {a.title}
                </LayerCard.Secondary>
                {/* grow (not h-full): the body fills what the title strip leaves, so nothing overflows the card */}
                <LayerCard.Primary className="flex min-w-0 grow flex-col gap-3">
                  <p className="text-sm break-words text-kumo-subtle">{a.text}</p>
                  {a.kind === 'deep_dive' && (
                    <>
                      <Select
                        label="Build on"
                        value={baseReport || '__none__'}
                        onValueChange={(v) => setBaseReport(v && v !== '__none__' ? String(v) : '')}
                        items={{
                          __none__: 'No earlier report',
                          ...Object.fromEntries(insightReports.slice(0, 10).map((r) => [String(r.id), `${responseLabel(r.response_type)}, ${formatDateTime(r.created_at)}`])),
                        }}
                      />
                      <InputArea label="Focus (optional)" placeholder="e.g. the spike on 16 October, or the Singapore traffic" value={focus} onValueChange={setFocus} rows={2} />
                    </>
                  )}
                  <div className="mt-auto">
                    <Button variant={a.kind === 'deep_dive' ? 'secondary' : 'primary'} loading={starting === a.kind} disabled={!!running || !!starting} onClick={() => void start(a.kind)}>
                      Run
                    </Button>
                  </div>
                </LayerCard.Primary>
              </LayerCard>
            ))}
          </div>
        </section>
      )}

      {data && (
        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-semibold text-kumo-strong">History</h2>
            <Tabs
              variant="segmented"
              size="sm"
              value={filter}
              onValueChange={setFilter}
              tabs={[
                { value: 'all', label: 'All' },
                ...Object.entries(RESPONSE_TYPES).map(([value, t]) => ({ value, label: `${t.label}${data.counts[value] ? ` (${data.counts[value]})` : ''}` })),
              ]}
            />
          </div>
          {rows.length === 0 ? (
            <Empty icon={<Sparkle size={32} />} title="No reports yet" description="Run an analysis and it will be saved here." />
          ) : (
            <LayerCard className="overflow-x-auto p-0">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Report</Table.Head>
                    <Table.Head>Model</Table.Head>
                    <Table.Head className="text-right">Tokens</Table.Head>
                    <Table.Head className="text-right">Cost</Table.Head>
                    <Table.Head>Created</Table.Head>
                    <Table.Head />
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {rows.map((r) => (
                    <Table.Row key={r.id}>
                      <Table.Cell>
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center gap-2">
                            <Badge variant={RESPONSE_TYPES[r.response_type]?.badge ?? 'neutral'}>{responseLabel(r.response_type)}</Badge>
                            {r.truncated && <Badge variant="warning">Cut off</Badge>}
                          </div>
                          <Link href={`/admin/zen/responses/${r.id}`} className="text-sm text-kumo-link hover:underline">
                            {r.prompt_summary || `Report ${r.id}`}
                          </Link>
                        </div>
                      </Table.Cell>
                      <Table.Cell className="text-sm">{r.model_used}</Table.Cell>
                      <Table.Cell className="text-right text-sm tabular-nums">{formatTokens(r.total_tokens)}</Table.Cell>
                      <Table.Cell className="text-right text-sm tabular-nums">{r.cost}</Table.Cell>
                      <Table.Cell className="text-sm whitespace-nowrap">{formatDateTime(r.created_at)}</Table.Cell>
                      <Table.Cell>
                        <Button variant="ghost" size="sm" shape="square" aria-label="Delete report" icon={<Trash />} onClick={() => void remove(r.id)} />
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </LayerCard>
          )}
        </section>
      )}
    </div>
  );
}

function FailedNotice({ jobId, onDismiss }: { jobId: string; onDismiss: () => void }) {
  const job = useJob(jobId);
  if (!job || job.status === 'done' || job.status === 'queued' || job.status === 'running') return null;
  return (
    <Banner
      variant="error"
      icon={<Warning weight="fill" />}
      title={job.status === 'cancelled' ? 'The analysis was cancelled' : 'The analysis failed'}
      description={job.error || 'No details were recorded.'}
      action={
        <Button size="sm" variant="secondary" onClick={onDismiss}>
          Dismiss
        </Button>
      }
    />
  );
}
