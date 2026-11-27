import { useEffect, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Empty } from '@cloudflare/kumo/components/empty';
import { ArrowClockwise, ListBullets } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { setSearchParams, useSearchParams } from '../../lib/router';
import { formatDateTime } from '../../components/format';
import { ErrorState, Loading, NativeSelect, PageHeader } from '../../components/ui';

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

const LEVEL_BADGE = { debug: 'neutral', info: 'secondary', warn: 'warning', error: 'error' } as const;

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
      if ((sp.get('q') ?? '') !== q) setSearchParams({ q });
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

  return (
    <>
      <PageHeader
        title="Activity"
        description="What PodKit and its users have done: sign-ins, edits, uploads, background jobs and integrations. Kept for 90 days."
        actions={<Button variant="secondary" icon={ArrowClockwise} onClick={() => setTick((t) => t + 1)}>Refresh</Button>}
      />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="w-full sm:w-64">
          <Input aria-label="Search messages" placeholder="Search messages" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <NativeSelect label="Source" value={source} onChange={(v) => setSearchParams({ source: v || null })} options={[{ value: '', label: 'All sources' }, ...sources.map((s) => ({ value: s, label: s }))]} />
        <NativeSelect
          label="Level"
          value={level}
          onChange={(v) => setSearchParams({ level: v || null })}
          options={[
            { value: '', label: 'All levels' },
            { value: 'info', label: 'Info and above' },
            { value: 'warn', label: 'Warnings and errors' },
            { value: 'error', label: 'Errors only' },
          ]}
        />
      </div>
      {error && <ErrorState error={error} retry={() => setTick((t) => t + 1)} />}
      {!error && !events.length && (loading ? <Loading /> : <Empty icon={<ListBullets size={40} />} title="Nothing here" description="No activity matches these filters." />)}
      {!!events.length && (
        <ol className="divide-y divide-kumo-line overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
          {events.map((e) => (
            <li key={e.id} className="px-4 py-3">
              <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
                <time dateTime={e.ts} className="w-40 shrink-0 text-xs tabular-nums text-kumo-subtle">
                  {formatDateTime(e.ts)}
                </time>
                <Badge variant={LEVEL_BADGE[e.level]}>{e.source}</Badge>
                <span className="min-w-0 flex-1 text-sm text-kumo-default">
                  {e.message}
                  {e.username && <span className="ml-2 text-xs text-kumo-subtle">· {e.username}</span>}
                </span>
                {e.data !== null && e.data !== undefined && (
                  <button type="button" className="text-xs text-kumo-link hover:underline" aria-expanded={open === e.id} onClick={() => setOpen(open === e.id ? null : e.id)}>
                    {open === e.id ? 'Hide details' : 'Details'}
                  </button>
                )}
              </div>
              {open === e.id && <pre className="mt-2 max-h-64 overflow-auto rounded-lg bg-kumo-recessed p-3 text-xs text-kumo-default">{JSON.stringify(e.data, null, 2)}</pre>}
            </li>
          ))}
        </ol>
      )}
      {next && (
        <div className="mt-4 text-center">
          <Button loading={loading} onClick={more}>
            Load older activity
          </Button>
        </div>
      )}
    </>
  );
}
