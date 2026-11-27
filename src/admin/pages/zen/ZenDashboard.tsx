/** Zen insights: the latest AI report up front, one place to ask for a new one, and the history. */
import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Empty } from '@cloudflare/kumo/components/empty';
import { InputArea } from '@cloudflare/kumo/components/input';
import { Loader } from '@cloudflare/kumo/components/loader';
import { Select } from '@cloudflare/kumo/components/select';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { ArrowRight, ChartBar, GearSix, Lightbulb, MagnifyingGlass, NotePencil, Sparkle, Trash, Warning } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi, useJob } from '../../lib/hooks';
import { Link, navigate } from '../../lib/router';
import { can, useSession } from '../../lib/session';
import { useConfirm } from '../../components/ConfirmDialog';
import { notify } from '../../components/toast';
import { Kpi } from '../../components/charts/Kpi';
import { errorMessage, formatDateTime, JobProgress, RESPONSE_TYPES, responseLabel } from './common';

interface StatItem {
  label: string;
  value: string;
  delta: number | null;
  note: string;
}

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
  cost_usd?: number;
  created_at: string;
  excerpt?: string;
  stats?: StatItem[];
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

const ANALYSES: { kind: Kind; type: string; title: string; icon: React.ComponentType<{ size?: number; weight?: 'duotone' | 'regular' }>; text: string }[] = [
  {
    kind: 'performance_insights',
    type: 'performance_insights',
    title: 'Explain my stats',
    icon: ChartBar,
    text: 'Every spike and dip in the last 30–60 days, how much is real listening, and which sources are bots.',
  },
  {
    kind: 'episode_recommendations',
    type: 'episode_recommendations',
    title: 'What should we record next?',
    icon: Lightbulb,
    text: 'Up to three episode ideas, argued from your catalogue, launch benchmarks and expected downloads.',
  },
  {
    kind: 'deep_dive',
    type: 'performance_deep_dive',
    title: 'Deep dive',
    icon: MagnifyingGlass,
    text: 'Follow one thread – your question, or the biggest unexplained change – into the evidence.',
  },
];

const AUTO = '__auto__';

const rtf = new Intl.RelativeTimeFormat('en-GB', { numeric: 'auto' });
function ago(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = (t - Date.now()) / 1000;
  const abs = Math.abs(s);
  if (abs < 60) return 'just now';
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  if (abs < 86400 * 14) return rtf.format(Math.round(s / 86400), 'day');
  return formatDateTime(iso);
}

/** "Usually about $0.40" from the cost of earlier reports of this type. */
function typicalCost(rows: ZenResponseSummary[], type: string): string | null {
  const costs = rows.filter((r) => r.response_type === type && typeof r.cost_usd === 'number' && r.cost_usd > 0).map((r) => r.cost_usd!);
  if (!costs.length) return null;
  costs.sort((a, b) => a - b);
  const mid = costs[Math.floor(costs.length / 2)];
  return mid < 0.01 ? 'less than $0.01' : `about $${mid < 1 ? mid.toFixed(2) : mid.toFixed(1)}`;
}

/** "$0.16": two decimals is plenty for a report's cost. */
function money(r: ZenResponseSummary): string {
  if (typeof r.cost_usd !== 'number') return r.cost;
  return r.cost_usd < 0.01 ? '<$0.01' : `$${r.cost_usd.toFixed(2)}`;
}

function TypeBadge({ type }: { type: string }) {
  return <Badge variant={RESPONSE_TYPES[type]?.badge ?? 'neutral'}>{responseLabel(type)}</Badge>;
}

// ---------------------------------------------------------------------------
// Latest report
// ---------------------------------------------------------------------------

function LatestReport({ report }: { report: ZenResponseSummary }) {
  const href = `/admin/zen/responses/${report.id}`;
  return (
    <section aria-labelledby="zen-latest" className="overflow-hidden rounded-xl bg-kumo-base ring ring-kumo-line">
      <div className="flex flex-col gap-5 p-5 sm:p-6">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-kumo-subtle">
          <span className="font-medium uppercase tracking-wide text-kumo-brand">Latest report</span>
          <TypeBadge type={report.response_type} />
          <span>{ago(report.created_at)}</span>
          {report.truncated && <Badge variant="orange">Cut off</Badge>}
        </div>
        <div className="flex flex-col gap-3">
          <h2 id="zen-latest" className="text-xl leading-snug font-semibold text-kumo-strong sm:text-2xl">
            <Link href={href} className="hover:underline">
              {report.prompt_summary || responseLabel(report.response_type)}
            </Link>
          </h2>
          {report.excerpt && <p className="max-w-3xl text-base leading-relaxed text-kumo-default">{report.excerpt}</p>}
        </div>
        {report.stats && report.stats.length > 0 && (
          <div className="grid grid-cols-2 gap-x-6 gap-y-4 border-t border-kumo-line pt-5 lg:grid-cols-4">
            {report.stats.map((s) => (
              <Kpi key={s.label} label={s.label} value={s.value} change={s.delta ?? undefined} note={s.note} />
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" size="lg" icon={<ArrowRight />} onClick={() => navigate(href)}>
            Read the report
          </Button>
          <span className="text-sm text-kumo-subtle">
            {report.model_used} · {money(report)}
          </span>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Ask Zen
// ---------------------------------------------------------------------------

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
  const label = kind === 'deep_dive' ? 'Deep dive' : responseLabel(kind);
  return (
    <div className="flex flex-col gap-3 rounded-lg bg-kumo-tint p-5">
      <JobProgress job={job} label={`${label} in progress`} startedAt={startedAt} />
      <p className="text-sm text-kumo-subtle">Reports take one to three minutes. You can leave this page; it will be in the history when it's ready.</p>
    </div>
  );
}

function AskZen({
  data,
  onStarted,
  running,
  onFinished,
}: {
  data: Dashboard;
  running: { id: string; kind: string; startedAt: number } | null;
  onStarted: (r: { id: string; kind: string; startedAt: number }) => void;
  onFinished: (r: { id: string; kind: string; startedAt: number }) => void;
}) {
  const { session } = useSession();
  const isAdmin = can(session.user, 'admin');
  const models = useApi<{ models: { id: string; name: string }[]; source: string }>('/api/zen/models');
  const [kind, setKind] = useState<Kind>('performance_insights');
  const [model, setModel] = useState<string>(AUTO);
  const [focus, setFocus] = useState('');
  const [baseReport, setBaseReport] = useState<string>('');
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const insightReports = useMemo(
    () => data.responses.filter((r) => r.response_type === 'performance_insights' || r.response_type === 'performance_deep_dive'),
    [data],
  );
  const selected = ANALYSES.find((a) => a.kind === kind)!;
  const cost = typicalCost(data.responses, selected.type);

  const modelItems: Record<string, string> = { [AUTO]: `Automatic${data.analysis_model ? ` (${data.analysis_model})` : ''}` };
  for (const m of models.data?.models ?? []) modelItems[m.id] = m.name;

  const start = async () => {
    setStarting(true);
    setStartError(null);
    try {
      const body: Record<string, unknown> = { kind };
      if (model !== AUTO) body.model = model;
      if (kind === 'deep_dive') {
        if (baseReport) body.response_id = Number(baseReport);
        if (focus.trim()) body.focus = focus.trim();
      }
      const r = await api.post<{ job_id: string }>('/api/zen/analyses', body);
      onStarted({ id: r.job_id, kind, startedAt: Date.now() });
    } catch (e) {
      setStartError(errorMessage(e));
    } finally {
      setStarting(false);
    }
  };

  return (
    <section aria-labelledby="zen-ask" className="flex flex-col gap-4 rounded-xl bg-kumo-elevated p-5 ring ring-kumo-hairline sm:p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="zen-ask" className="text-lg font-semibold text-kumo-strong">
          Ask Zen
        </h2>
        <span className="text-sm text-kumo-subtle">
          Using {data.provider_name}
          {isAdmin && (
            <>
              {' · '}
              <Link href="/admin/ai" className="text-kumo-link hover:underline">
                change
              </Link>
            </>
          )}
        </span>
      </div>

      {running ? (
        <RunningAnalysis jobId={running.id} kind={running.kind} startedAt={running.startedAt} onDone={() => onFinished(running)} />
      ) : (
        <>
          <div role="radiogroup" aria-label="Analysis" className="grid gap-3 md:grid-cols-3">
            {ANALYSES.map((a) => {
              const on = a.kind === kind;
              const Icon = a.icon;
              return (
                <button
                  key={a.kind}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => setKind(a.kind)}
                  className={`flex min-w-0 gap-3 rounded-lg p-4 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-focus ${
                    on ? 'bg-kumo-base ring-2 ring-kumo-brand' : 'bg-kumo-base/60 ring ring-kumo-line hover:bg-kumo-base'
                  }`}
                >
                  <span className={`mt-0.5 shrink-0 ${on ? 'text-kumo-brand' : 'text-kumo-subtle'}`}>
                    <Icon size={24} weight={on ? 'duotone' : 'regular'} />
                  </span>
                  <span className="flex min-w-0 flex-col gap-1">
                    <span className="font-medium text-kumo-strong">{a.title}</span>
                    <span className="text-sm leading-snug text-kumo-subtle">{a.text}</span>
                  </span>
                </button>
              );
            })}
          </div>

          {kind === 'deep_dive' && (
            <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
              <Select
                label="Build on"
                value={baseReport || '__none__'}
                onValueChange={(v) => setBaseReport(v && v !== '__none__' ? String(v) : '')}
                items={{
                  __none__: 'No earlier report',
                  ...Object.fromEntries(insightReports.slice(0, 10).map((r) => [String(r.id), `${responseLabel(r.response_type)}, ${formatDateTime(r.created_at)}`])),
                }}
              />
              <InputArea
                label="What should it look into? (optional)"
                placeholder="e.g. the spike on 16 October, or the Singapore traffic"
                value={focus}
                onValueChange={setFocus}
                rows={2}
              />
            </div>
          )}

          {startError && <Banner variant="error" title="Couldn't start the analysis" description={startError} />}

          <div className="flex flex-col-reverse gap-4 border-t border-kumo-line pt-4 sm:flex-row sm:items-end sm:justify-between">
            <div className="w-full sm:w-72">
              <Select label="Model" value={model} onValueChange={(v) => setModel((v as string | null) ?? AUTO)} items={modelItems} />
            </div>
            <div className="flex flex-col items-stretch gap-2 sm:items-end">
              <Button variant="primary" size="lg" icon={<Sparkle weight="fill" />} loading={starting} onClick={() => void start()}>
                Run “{selected.title}”
              </Button>
              <span className="text-xs text-kumo-subtle sm:text-right">
                One to three minutes{cost ? `, usually ${cost}` : ''}
              </span>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

function History({ data, onDelete }: { data: Dashboard; onDelete: (id: number) => void }) {
  const [filter, setFilter] = useState('all');
  const rows = data.responses.filter((r) => filter === 'all' || r.response_type === filter);
  const total = Object.values(data.counts).reduce((a, b) => a + b, 0);
  return (
    <section aria-labelledby="zen-history" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="zen-history" className="text-lg font-semibold text-kumo-strong">
          Earlier reports <span className="font-normal text-kumo-subtle">({total})</span>
        </h2>
        <Tabs
          variant="segmented"
          value={filter}
          onValueChange={setFilter}
          tabs={[
            { value: 'all', label: 'All' },
            ...Object.entries(RESPONSE_TYPES)
              .filter(([value]) => data.counts[value])
              .map(([value, t]) => ({ value, label: t.label })),
          ]}
        />
      </div>
      {rows.length === 0 ? (
        <Empty icon={<Sparkle size={32} />} title="No reports yet" description="Run an analysis above and it will be saved here." />
      ) : (
        <ul className="divide-y divide-kumo-line overflow-hidden rounded-xl bg-kumo-base ring ring-kumo-line">
          {rows.map((r) => (
            <li key={r.id} className="group relative flex gap-4 p-4 transition-colors hover:bg-kumo-tint sm:p-5">
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2 text-sm text-kumo-subtle">
                  <TypeBadge type={r.response_type} />
                  {r.parent_id && <span>Follow-up</span>}
                  {r.truncated && <Badge variant="orange">Cut off</Badge>}
                  <span title={formatDateTime(r.created_at)}>{ago(r.created_at)}</span>
                </div>
                <Link
                  href={`/admin/zen/responses/${r.id}`}
                  className="font-medium text-kumo-strong after:absolute after:inset-0 after:content-[''] group-hover:underline"
                >
                  {r.prompt_summary || `Report ${r.id}`}
                </Link>
                {r.excerpt && <p className="line-clamp-2 text-sm leading-relaxed text-kumo-subtle">{r.excerpt}</p>}
                <p className="text-xs text-kumo-subtle">
                  {r.model_used} · {money(r)}
                </p>
              </div>
              <div className="relative z-10 shrink-0 self-start">
                <Button
                  variant="ghost"
                  shape="square"
                  aria-label={`Delete report: ${r.prompt_summary || r.id}`}
                  icon={<Trash size={18} />}
                  onClick={() => onDelete(r.id)}
                  className="opacity-60 group-hover:opacity-100 focus-visible:opacity-100"
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function ZenDashboard() {
  const { session } = useSession();
  const isAdmin = can(session.user, 'admin');
  const { data, error, loading, reload } = useApi<Dashboard>('/api/zen');
  const [running, setRunning] = useState<{ id: string; kind: string; startedAt: number } | null>(null);
  const [failedRun, setFailedRun] = useState<{ id: string; kind: string } | null>(null);
  const [confirmEl, confirm] = useConfirm();

  // Pick up an analysis that was already running when the page loaded.
  useEffect(() => {
    if (!running && data?.running?.length) {
      const r = data.running.find((x) => x.kind !== 'description');
      if (r) setRunning({ id: r.id, kind: r.kind, startedAt: Date.parse(r.created_at) || Date.now() });
    }
  }, [data, running]);

  const remove = async (id: number) => {
    if (!(await confirm({ title: 'Delete this report?', description: 'This cannot be undone.', confirmLabel: 'Delete', destructive: true }))) return;
    try {
      await api.del(`/api/zen/responses/${id}`);
      await reload();
    } catch (e) {
      notify.error(errorMessage(e), 'Couldn’t delete the report');
    }
  };

  const latest = data?.responses[0];

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {confirmEl}
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="flex items-center gap-2 text-2xl font-semibold text-kumo-strong sm:text-3xl">
            <Sparkle size={28} weight="duotone" className="text-kumo-brand" /> Zen insights
          </h1>
          <p className="text-base text-kumo-subtle">AI reports that explain your downloads and suggest what to record next.</p>
        </div>
        {isAdmin && (
          <div className="flex gap-2">
            <Button variant="secondary" icon={<NotePencil />} onClick={() => navigate('/admin/zen/prompts')}>
              Prompts
            </Button>
            <Button variant="secondary" icon={<GearSix />} onClick={() => navigate('/admin/ai')}>
              AI settings
            </Button>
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

      {failedRun && !running && <FailedNotice jobId={failedRun.id} onDismiss={() => setFailedRun(null)} />}

      {latest && <LatestReport report={latest} />}

      {data?.configured && (
        <AskZen
          data={data}
          running={running}
          onStarted={(r) => {
            setFailedRun(null);
            setRunning(r);
          }}
          onFinished={(r) => {
            setFailedRun(r);
            setRunning(null);
            void reload();
          }}
        />
      )}

      {data && data.responses.length > 0 && <History data={data} onDelete={(id) => void remove(id)} />}
      {data && data.responses.length === 0 && data.configured && (
        <Empty icon={<Sparkle size={32} />} title="No reports yet" description="Pick an analysis above and run it. Reports are saved here." />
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
