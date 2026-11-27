/** /admin/stats/downloads: every recorded request to an episode file, filterable (replaces the old logs page). */
import { useEffect, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { ArrowsClockwise, MagnifyingGlass, X } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { setSearchParams, useSearchParams } from '../../lib/router';
import { ErrorState, Loading, NativeSelect, PageHeader } from '../../components/ui';
import { n } from '../../components/charts';
import type { DownloadLogResponse, EpisodesResponse, PipelineResponse, StatsEvent } from './types';
import { Card, CATEGORY_LABELS, CategoryBadge } from './parts/common';
import { EventsTable } from './parts/EventsTable';

const CATEGORIES = [
  { value: '', label: 'Everything' },
  { value: 'not_bot', label: 'Everything except bots' },
  { value: 'listen', label: 'Counted listens' },
  { value: 'duplicate', label: 'Duplicates' },
  { value: 'bot', label: 'Bots' },
  { value: 'metadata', label: 'Metadata probes' },
  { value: 'filtered', label: 'Excluded IPs' },
];

const SOURCES = [
  { value: '', label: 'All sources' },
  { value: 'media', label: 'Audio requests' },
  { value: 'youtube', label: 'YouTube views' },
];

const FILTER_KEYS = ['category', 'source', 'episode', 'q', 'listener', 'start', 'end', 'country', 'platform'] as const;

export default function DownloadLog() {
  const sp = useSearchParams();
  const filters = Object.fromEntries(FILTER_KEYS.map((k) => [k, sp.get(k) ?? ''])) as Record<(typeof FILTER_KEYS)[number], string>;
  const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString();
  const { data, error, loading, reload } = useApi<DownloadLogResponse>(`/api/stats/downloads?limit=100${qs ? `&${qs}` : ''}`);
  const eps = useApi<EpisodesResponse>('/api/stats/episodes');
  const pipe = useApi<PipelineResponse>('/api/stats/pipeline');
  const [extra, setExtra] = useState<StatsEvent[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [search, setSearch] = useState(filters.q);

  useEffect(() => {
    setExtra([]);
    setNext(data?.next ?? null);
  }, [data]);
  useEffect(() => setSearch(filters.q), [filters.q]);

  const loadMore = async () => {
    if (!next) return;
    setMore(true);
    try {
      const page = await api.get<DownloadLogResponse>(`/api/stats/downloads?limit=100&before=${encodeURIComponent(next)}${qs ? `&${qs}` : ''}`);
      setExtra((e) => [...e, ...page.entries]);
      setNext(page.next);
    } finally {
      setMore(false);
    }
  };

  const set = (patch: Partial<Record<(typeof FILTER_KEYS)[number], string>>) => setSearchParams(patch);
  const entries = [...(data?.entries ?? []), ...extra];
  const tz = eps.data?.timezone;
  const active = FILTER_KEYS.filter((k) => filters[k]);

  return (
    <div>
      <PageHeader
        back={<a href="/admin/stats" onClick={(e) => { e.preventDefault(); history.back(); }} className="text-kumo-link hover:underline">← Back</a>}
        title="Download log"
        description="Every request to an episode file, newest first, including the ones that weren't counted. Bots, probes and excluded IPs are kept for 30 days."
        actions={<Button size="sm" variant="secondary" icon={<ArrowsClockwise />} onClick={() => void reload()} loading={loading}>Refresh</Button>}
      />

      {pipe.data && (
        <div className="mb-4 flex flex-wrap gap-2 text-xs">
          <span className="self-center text-kumo-subtle">Last 7 days:</span>
          {(['listen', 'duplicate', 'bot', 'metadata', 'filtered'] as const).map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => set({ category: filters.category === c ? '' : c })}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus ${filters.category === c ? 'border-kumo-brand bg-kumo-tint' : 'border-kumo-line bg-kumo-base hover:bg-kumo-tint'}`}
              title={`Show ${CATEGORY_LABELS[c].toLowerCase()}`}
            >
              <CategoryBadge category={c} />
              <span className="font-medium tabular-nums text-kumo-default">{n(pipe.data!.totals[c] ?? 0)}</span>
            </button>
          ))}
        </div>
      )}

      <Card className="mb-4">
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            set({ q: search.trim() });
          }}
        >
          <div className="min-w-[14rem] flex-1">
            <Input aria-label="Search" placeholder="Search user agent, file, referrer, network, city or IP" value={search} onChange={(e) => setSearch(e.target.value)} className="w-full" />
          </div>
          <Button type="submit" icon={<MagnifyingGlass />}>Search</Button>
          <NativeSelect label="Category" value={filters.category} onChange={(v) => set({ category: v })} options={CATEGORIES} />
          <NativeSelect label="Source" value={filters.source} onChange={(v) => set({ source: v })} options={SOURCES} />
          <NativeSelect
            label="Episode"
            value={filters.episode}
            onChange={(v) => set({ episode: v })}
            className="max-w-[14rem]"
            options={[{ value: '', label: 'All episodes' }, ...(eps.data?.episodes ?? []).map((e) => ({ value: e.slug, label: e.title }))]}
          />
          <label className="flex items-center gap-1 text-xs text-kumo-subtle">
            From
            <input type="date" value={filters.start} max={filters.end || undefined} onChange={(e) => set({ start: e.target.value })} className="h-9 rounded-lg border border-kumo-line bg-kumo-base px-2 text-sm text-kumo-default" />
          </label>
          <label className="flex items-center gap-1 text-xs text-kumo-subtle">
            To
            <input type="date" value={filters.end} min={filters.start || undefined} onChange={(e) => set({ end: e.target.value })} className="h-9 rounded-lg border border-kumo-line bg-kumo-base px-2 text-sm text-kumo-default" />
          </label>
        </form>
        {active.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs">
            {active.map((k) => (
              <button key={k} type="button" onClick={() => set({ [k]: '' })} className="inline-flex items-center gap-1 rounded-full border border-kumo-line px-2 py-0.5 text-kumo-default hover:bg-kumo-tint" aria-label={`Remove filter ${k}`}>
                <span className="text-kumo-subtle">{k === 'q' ? 'search' : k}:</span> {k === 'category' ? CATEGORIES.find((c) => c.value === filters[k])?.label : filters[k]}
                <X size={12} aria-hidden="true" />
              </button>
            ))}
            <button type="button" className="text-kumo-link hover:underline" onClick={() => set(Object.fromEntries(FILTER_KEYS.map((k) => [k, ''])))}>
              Clear all
            </button>
          </div>
        )}
      </Card>

      {error && <ErrorState error={error} retry={reload} />}
      {!data && !error && <Loading />}
      {data && (
        <Card
          pad={false}
          title={`${n(entries.length)}${next ? '+' : ''} request${entries.length === 1 ? '' : 's'}`}
          sub={data.raw_ips ? 'You are an admin, so full IP addresses are shown. Click one to see only that listener.' : 'Listener IDs are masked; the same listener keeps the same ID. Click one to see only that listener.'}
        >
          <EventsTable events={entries} timezone={tz} showCategory showDate onListener={(l) => set({ listener: l })} />
          {next && (
            <div className="border-t border-kumo-line px-4 py-3 sm:px-5">
              <Button size="sm" variant="secondary" onClick={() => void loadMore()} loading={more}>
                Load older requests
              </Button>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
