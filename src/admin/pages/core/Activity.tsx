import { useEffect, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { AlertIcon, ChevronRightIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { setSearchParams, useSearchParams } from '../../lib/router';
import { formatDateTime } from '../../components/format';
import { ErrorState, Loading, PageHeader } from '../../components/ui';
import { SettingsPage } from './settings-ui';

interface Event {
  id: number;
  ts: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  source: string;
  message: string;
  data: unknown;
  username: string | null;
}

interface Resp {
  events: Event[];
  sources: string[];
  next_before: number | null;
}

const ALL = '__all__';

/** "Today", "Yesterday", "Monday 23 November", or with the year when it isn't this year. */
function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

const SOURCE_NAMES: Record<string, string> = { mcp: 'MCP', ai: 'AI', api: 'API', r2: 'R2', youtube: 'YouTube', podcastindex: 'Podcast Index', assemblyai: 'AssemblyAI' };
/** Display name for a log source: known names as written, otherwise sentence case ("zen" -> "Zen"). */
const sourceLabel = (s: string) => SOURCE_NAMES[s.toLowerCase()] ?? (s ? s[0].toUpperCase() + s.slice(1).replace(/_/g, ' ') : s);

function EventRow({ e, open, onToggle }: { e: Event; open: boolean; onToggle: () => void }) {
  const hasData = e.data !== null && e.data !== undefined;
  const status =
    e.level === 'error' ? (
      <AlertIcon size={16} className="text-kumo-danger" aria-label="Error" />
    ) : e.level === 'warn' ? (
      <AlertIcon size={16} className="text-kumo-warning" aria-label="Warning" />
    ) : null;
  const body = (
    <>
      <time dateTime={e.ts} title={formatDateTime(e.ts)} className="w-12 shrink-0 pt-0.5 text-sm text-kumo-subtle tabular-nums">
        {timeOf(e.ts)}
      </time>
      <span className="flex w-4 shrink-0 justify-center pt-1">{status}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={`text-base break-words ${e.level === 'debug' ? 'text-kumo-subtle' : 'text-kumo-default'}`}>{e.message}</span>
        <span className="text-xs text-kumo-subtle">
          {sourceLabel(e.source)}
          {e.username && ` · ${e.username}`}
        </span>
      </span>
      {hasData && <ChevronRightIcon size={16} className={`mt-1 shrink-0 text-kumo-subtle transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden />}
    </>
  );
  return (
    <li>
      {hasData ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-kumo-tint focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-kumo-focus sm:px-5"
        >
          {body}
          <span className="sr-only">{open ? 'Hide details' : 'Show details'}</span>
        </button>
      ) : (
        <div className="flex items-start gap-3 px-4 py-3 sm:px-5">{body}</div>
      )}
      {open && hasData && (
        <pre className="mx-4 mb-3 ml-[5.75rem] max-h-72 overflow-auto rounded-lg bg-kumo-recessed p-3 font-mono text-xs leading-relaxed text-kumo-default sm:mr-5 sm:ml-[6.25rem]">
          {JSON.stringify(e.data, null, 2)}
        </pre>
      )}
    </li>
  );
}

export default function Activity() {
  const sp = useSearchParams();
  const source = sp.get('source') ?? '';
  const level = sp.get('level') ?? '';
  const [q, setQ] = useState(sp.get('q') ?? '');
  const [events, setEvents] = useState<Event[]>([]);
  const [sources, setSources] = useState<string[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const t = setTimeout(() => {
      if ((sp.get('q') ?? '') !== q) setSearchParams({ q: q || null });
    }, 300);
    return () => clearTimeout(t);
  }, [q, sp]);

  const query = (before?: number) => {
    const qs = new URLSearchParams();
    if (source) qs.set('source', source);
    if (level) qs.set('level', level);
    if (sp.get('q')) qs.set('q', sp.get('q')!);
    if (before) qs.set('before', String(before));
    return `/api/activity?${qs}`;
  };

  useEffect(() => {
    let stop = false;
    setLoading(true);
    api
      .get<Resp>(query())
      .then((r) => {
        if (stop) return;
        setEvents(r.events);
        setSources(r.sources);
        setNext(r.next_before);
        setError(null);
      })
      .catch((e) => !stop && setError(e))
      .finally(() => !stop && setLoading(false));
    return () => {
      stop = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, level, sp.get('q'), tick]);

  const more = async () => {
    if (!next) return;
    setLoading(true);
    try {
      const r = await api.get<Resp>(query(next));
      setEvents((e) => [...e, ...r.events]);
      setNext(r.next_before);
    } catch (e) {
      setError(e as Error);
    } finally {
      setLoading(false);
    }
  };

  // Group consecutive events by local day.
  const days: { label: string; events: Event[] }[] = [];
  for (const e of events) {
    const label = dayLabel(e.ts);
    const last = days[days.length - 1];
    if (last?.label === label) last.events.push(e);
    else days.push({ label, events: [e] });
  }
  const filtered = !!(source || level || sp.get('q'));

  return (
    <SettingsPage
      wide
      header={
        <PageHeader
          title="Activity"
          description="Sign-ins, edits, uploads, background jobs and integrations, kept for 90 days."
          actions={
            <Button variant="secondary" loading={loading && !!events.length} onClick={() => setTick((t) => t + 1)}>
              Refresh
            </Button>
          }
        />
      }
    >

      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <Input aria-label="Search messages" type="search" placeholder="Search messages" className="w-full sm:w-72" value={q} onChange={(e) => setQ(e.target.value)} />
          <Select
            aria-label="Source"
            className="w-full sm:w-48"
            value={source || ALL}
            onValueChange={(v) => setSearchParams({ source: !v || v === ALL ? null : String(v) })}
            items={{ [ALL]: 'All sources', ...Object.fromEntries(sources.map((s) => [s, sourceLabel(s)])) }}
          />
          <div className="sm:ml-auto">
            <Tabs
              variant="segmented"
              value={level === 'warn' || level === 'error' ? level : 'all'}
              onValueChange={(v) => setSearchParams({ level: v === 'all' ? null : v })}
              tabs={[
                { value: 'all', label: 'Everything' },
                { value: 'warn', label: 'Warnings' },
                { value: 'error', label: 'Errors' },
              ]}
            />
          </div>
        </div>

        {error && <ErrorState error={error} retry={() => setTick((t) => t + 1)} />}
        {!error && !events.length && (loading ? <Loading /> : (
          <div className="rounded-xl bg-kumo-base px-6 py-12 text-center ring ring-kumo-line">
            <p className="text-base font-medium text-kumo-strong">{filtered ? 'Nothing matches these filters' : 'No activity yet'}</p>
            <p className="mt-1 text-sm text-kumo-subtle">
              {filtered ? 'Try another source or level, or clear the search.' : 'Sign-ins, edits and background jobs will be listed here.'}
            </p>
          </div>
        ))}

        {days.map((d) => (
          <section key={d.label} aria-label={d.label} className="flex flex-col gap-2">
            <h2 className="text-sm font-semibold text-kumo-strong">{d.label}</h2>
            <ol className="divide-y divide-kumo-line overflow-hidden rounded-xl bg-kumo-base ring ring-kumo-line">
              {d.events.map((e) => (
                <EventRow key={e.id} e={e} open={open === e.id} onToggle={() => setOpen(open === e.id ? null : e.id)} />
              ))}
            </ol>
          </section>
        ))}

        {next && (
          <div className="flex justify-center pt-2">
            <Button variant="secondary" loading={loading} onClick={more}>
              Show older activity
            </Button>
          </div>
        )}
      </div>
    </SettingsPage>
  );
}
