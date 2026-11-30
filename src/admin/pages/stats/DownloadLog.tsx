/** /admin/stats/downloads: every recorded request to an episode file, filterable (replaces the old logs page). */
import { useEffect, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { ChevronLeftIcon } from '@primer/octicons-react';
import { XIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { setSearchParams, useSearchParams } from '../../lib/router';
import { ErrorState, Loading, NativeSelect, PageHeader } from '../../components/ui';
import { n } from '../../components/charts';
import type { DownloadLogResponse, EpisodesResponse, PipelineResponse, StatsEvent } from './types';
import { Card } from './parts/common';
import { EventsTable } from './parts/EventsTable';

/** The five ways a request can be counted, with the short names used on the summary tiles. */
const TILES: {
  key: 'listen' | 'duplicate' | 'bot' | 'metadata' | 'filtered';
  label: string;
  help: string;
}[] = [
  {
    key: 'listen',
    label: 'Counted',
    help: 'First request per listener, app and episode each day',
  },
  {
    key: 'duplicate',
    label: 'Repeats',
    help: 'Same listener, app and episode again that day',
  },
  { key: 'bot', label: 'Bots', help: 'Known bots, crawlers and scrapers' },
  {
    key: 'metadata',
    label: 'Probes',
    help: 'Tiny range requests apps use to check a file',
  },
  {
    key: 'filtered',
    label: 'Excluded IPs',
    help: 'From addresses you excluded in show settings',
  },
];

const FILTER_NAMES: Record<string, string> = {
  category: 'Type',
  source: 'Source',
  episode: 'Episode',
  q: 'Search',
  listener: 'Listener',
  start: 'From',
  end: 'To',
  country: 'Country',
  platform: 'App',
};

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

  const chipValue = (k: (typeof FILTER_KEYS)[number]) =>
    k === 'category'
      ? CATEGORIES.find((c) => c.value === filters[k])?.label
      : k === 'source'
        ? SOURCES.find((c) => c.value === filters[k])?.label
        : k === 'episode'
          ? (eps.data?.episodes.find((e) => e.slug === filters[k])?.title ?? filters[k])
          : filters[k];

  return (
    <div>
      <PageHeader
        back={
          <a
            href="/admin/stats"
            onClick={(e) => {
              e.preventDefault();
              history.back();
            }}
            className="inline-flex items-center gap-1 font-medium text-kumo-link hover:underline"
          >
            <ChevronLeftIcon size={16} aria-hidden="true" />
            Back
          </a>
        }
        title="Download log"
        description="Every request to an episode file, newest first, including the ones that weren't counted. Bots, probes and excluded IPs are kept for 30 days."
        actions={
          <Button variant="secondary" onClick={() => void reload()} loading={loading}>
            Refresh
          </Button>
        }
      />

      <div className="flex flex-col gap-6">
        {pipe.data && (
          <section aria-labelledby="log-week">
            <h2 id="log-week" className="mb-3 text-sm text-kumo-subtle">
              Last 7 days. Choose one to show only those requests.
            </h2>
            <div role="radiogroup" aria-labelledby="log-week" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              {TILES.map((t) => {
                const on = filters.category === t.key;
                return (
                  <button
                    key={t.key}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    title={t.help}
                    onClick={() => set({ category: on ? '' : t.key })}
                    className={`flex min-w-0 flex-col gap-1 rounded-xl bg-kumo-base px-4 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus ${
                      on ? 'ring-2 ring-kumo-brand' : 'ring ring-kumo-line hover:bg-kumo-tint'
                    }`}
                  >
                    <span className="text-sm text-kumo-subtle">{t.label}</span>
                    <span className="text-2xl leading-none font-semibold text-kumo-strong tabular-nums">{n(pipe.data!.totals[t.key] ?? 0)}</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        <div className="flex flex-col gap-3">
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              set({ q: search.trim() });
            }}
          >
            <div className="flex gap-2">
              <div className="min-w-0 flex-1">
                <Input aria-label="Search" placeholder="Search user agents, files, referrers, networks, cities or listener IDs" value={search} onChange={(e) => setSearch(e.target.value)} className="w-full" />
              </div>
              <Button type="submit">Search</Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <NativeSelect label="Type" value={filters.category} onChange={(v) => set({ category: v })} options={CATEGORIES} />
              <NativeSelect label="Source" value={filters.source} onChange={(v) => set({ source: v })} options={SOURCES} />
              <NativeSelect
                label="Episode"
                value={filters.episode}
                onChange={(v) => set({ episode: v })}
                className="max-w-[14rem]"
                options={[
                  { value: '', label: 'All episodes' },
                  ...(eps.data?.episodes ?? []).map((e) => ({
                    value: e.slug,
                    label: e.title,
                  })),
                ]}
              />
              <label className="flex items-center gap-2 text-sm text-kumo-subtle">
                From
                <input
                  type="date"
                  value={filters.start}
                  max={filters.end || undefined}
                  onChange={(e) => set({ start: e.target.value })}
                  className="h-9 rounded-lg border border-kumo-line bg-kumo-base px-2 text-sm text-kumo-default focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
                />
              </label>
              <label className="flex items-center gap-2 text-sm text-kumo-subtle">
                To
                <input
                  type="date"
                  value={filters.end}
                  min={filters.start || undefined}
                  onChange={(e) => set({ end: e.target.value })}
                  className="h-9 rounded-lg border border-kumo-line bg-kumo-base px-2 text-sm text-kumo-default focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
                />
              </label>
            </div>
          </form>
          {active.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-kumo-subtle">Showing only</span>
              {active.map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => set({ [k]: '' })}
                  className="inline-flex h-7 max-w-[20rem] items-center gap-1.5 rounded-full bg-kumo-base pr-2 pl-3 text-sm text-kumo-default ring ring-kumo-line transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
                  aria-label={`Remove filter: ${FILTER_NAMES[k]}`}
                  title="Remove filter"
                >
                  <span className="text-kumo-subtle">{FILTER_NAMES[k]}</span>
                  <span className="truncate">{chipValue(k)}</span>
                  <XIcon size={12} className="shrink-0 text-kumo-subtle" aria-hidden="true" />
                </button>
              ))}
              <button type="button" className="text-sm font-medium text-kumo-link hover:underline" onClick={() => set(Object.fromEntries(FILTER_KEYS.map((k) => [k, ''])))}>
                Clear all
              </button>
            </div>
          )}
        </div>

        {error && <ErrorState error={error} retry={reload} />}
        {!data && !error && <Loading />}
        {data && (
          <Card
            pad={false}
            title={`${n(entries.length)}${next ? '+' : ''} request${entries.length === 1 ? '' : 's'}`}
            sub={
              (data.can_reveal_ip
                ? `Each listener has an ID made from their IP address and app, and keeps it. Click one to see only that listener. IP addresses are deleted after ${data.ip_retention_hours} hours; until then you can show one in a request's details, and each time you do it is recorded in the activity log.`
                : 'Each listener has an ID made from their IP address and app, and keeps it. IP addresses are never shown. Click an ID to see only that listener.') +
              (data.listener_backlog ? ` Adding listener IDs to ${n(data.listener_backlog)} older requests; listener counts for older days are low until that finishes.` : '')
            }
          >
            <EventsTable events={entries} timezone={tz} showCategory showDate canRevealIp={data.can_reveal_ip} onListener={(l) => set({ listener: l })} />
            {next && (
              <div className="border-t border-kumo-line px-5 py-4 sm:px-6">
                <Button variant="secondary" onClick={() => void loadMore()} loading={more}>
                  Load older requests
                </Button>
              </div>
            )}
          </Card>
        )}
      </div>
    </div>
  );
}
