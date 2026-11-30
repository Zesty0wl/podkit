/**
 * The stats explorer: every panel counts the same slice (period + filters, kept in the URL).
 * Used by the Analytics page and, locked to one episode, by the episode stats page.
 */
import { useMemo, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Loader } from '@cloudflare/kumo/components/loader';
import { Empty } from '@cloudflare/kumo/components/empty';
import { Switch } from '@cloudflare/kumo/components/switch';
import { useApi } from '../../lib/hooks';
import { Link } from '../../lib/router';
import {
  BarList,
  bucketLabel,
  chartColors,
  compact,
  dayLong,
  HeatGrid,
  Kpi,
  Legend,
  n,
  pct,
  PLATFORM_SLOTS,
  platformColor,
  SeriesChart,
  slotColor,
  useDarkMode,
  WorldMap,
} from '../../components/charts';
import { ErrorState, Loading } from '../../components/ui';
import type { Breakdown, EpisodesResponse, ExploreResponse } from './types';
import { Card, EmptyNote, Segmented, SectionTitle, Subhead, toggleListValue, useStatsParams } from './parts/common';
import { addDays, FilterBar } from './parts/FilterBar';
import { ExplainPanel } from './parts/ExplainPanel';
import { LaunchSection } from './parts/LaunchSection';
import { EventsTable } from './parts/EventsTable';
import { DiagnosticsPanels } from './parts/DiagnosticsPanels';

const PLATFORM_NAMES: Record<string, string> = { iheart: 'iHeartRadio', youtube: 'YouTube', spotify: 'Spotify', web: 'Web browser', apple: 'Apple Podcasts', overcast: 'Overcast', other_apps: 'Other apps' };

export interface LockedEpisode {
  id: number;
  slug: string;
  title: string;
  published_at: string | null;
}

export default function ExplorerView({ locked }: { locked?: LockedEpisode }) {
  const dark = useDarkMode();
  const colors = chartColors(dark);
  const { params, set, query } = useStatsParams(locked ? 'all' : '30d');
  // An episode's default view starts on its release day rather than the first day of data.
  const releaseDay = locked?.published_at ? new Date(locked.published_at).toLocaleDateString('en-CA') : undefined;
  const apiQuery = query(locked ? { episode: String(locked.id), ...(!params.start && params.range === 'all' && releaseDay ? { start: releaseDay } : {}) } : {});
  const { data, error, loading, reload } = useApi<ExploreResponse>(`/api/stats/explore?${apiQuery}`);
  const eps = useApi<EpisodesResponse>(locked ? null : '/api/stats/episodes');
  const [mode, setMode] = useState<'total' | 'platform'>('total');
  const [compare, setCompare] = useState(true);
  const [clicked, setClicked] = useState<string | null>(null);
  const [showTable, setShowTable] = useState(false);

  const singleDay = data && data.filters.start === data.filters.end ? data.filters.start : null;
  const explainDate = clicked ?? singleDay;
  // Filters without dates, for the launch table (it ignores the period).
  const filterOnly = useMemo(() => {
    const q = new URLSearchParams(apiQuery);
    for (const k of ['range', 'start', 'end', 'granularity']) q.delete(k);
    return q.toString();
  }, [apiQuery]);

  const countryName = (code: string) => data?.breakdowns.country.rows.find((r) => r.key === code)?.label ?? code;
  const chipLabels = {
    platform: (k: string) => data?.breakdowns.platform.rows.find((r) => r.key === k)?.label ?? PLATFORM_NAMES[k] ?? k,
    country: countryName,
    device: (k: string) => (k === 'unknown' ? 'Unknown device' : k),
  };

  if (error && !data) return <ErrorState error={error} retry={reload} />;

  const f = data?.filters;
  const series = data?.series ?? [];
  const labels = series.map((p) => p.t);
  const g = data?.granularity ?? 'day';
  const markers = (data?.releases ?? []).flatMap((r) => {
    let idx = labels.findIndex((t) => t.startsWith(r.date));
    if (idx < 0 && g !== 'hour') idx = labels.findLastIndex((t) => t <= r.date);
    return idx >= 0 ? [{ index: idx, label: r.title }] : [];
  });
  const chartSeries =
    mode === 'platform'
      ? [...PLATFORM_SLOTS, 'other_apps'].map((k) => ({
          name: PLATFORM_NAMES[k],
          type: 'bar' as const,
          stack: 'p',
          data: series.map((p) => p.platforms[k] ?? 0),
          color: k === 'other_apps' ? slotColor(0, dark) : platformColor(k, dark),
        })).filter((s) => s.data.some((v) => v))
      : [{ name: 'Downloads', type: 'bar' as const, data: series.map((p) => p.downloads), color: colors.accent }];
  if (compare && data?.previous_series.length) {
    chartSeries.push({ name: 'Previous period', type: 'line' as never, data: data.previous_series.slice(0, labels.length), color: colors.compare, dashed: true } as never);
  }

  const onBucket = (i: number) => {
    const t = labels[i];
    if (!t) return;
    if (g === 'day') setClicked(t);
    else if (g === 'week') set({ start: t, end: addDays(t, 6) > (f?.end ?? t) ? f!.end : addDays(t, 6), range: '' });
    else if (g === 'month') {
      const [y, m] = t.split('-').map(Number);
      const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
      set({ start: t < (f?.start ?? t) ? f!.start : t, end: last > (f?.end ?? last) ? f!.end : last, range: '' });
    }
  };

  const bd = (d: keyof ExploreResponse['breakdowns']): Breakdown | undefined => data?.breakdowns[d];
  const filterBy = (key: 'platform' | 'country' | 'device', value: string) => set({ [key]: toggleListValue(params[key], value) });

  const cityShare = bd('city') && bd('city')!.total ? ((bd('city')!.with_value ?? 0) / bd('city')!.total) * 100 : null;
  const refShare = bd('referrer') && bd('referrer')!.total ? ((bd('referrer')!.with_value ?? 0) / bd('referrer')!.total) * 100 : null;

  return (
    <div>
      <FilterBar
        params={params}
        set={(p) => {
          setClicked(null);
          set(p);
        }}
        effective={f ? { start: f.start, end: f.end, days: f.days } : undefined}
        episodes={eps.data?.episodes ?? []}
        lockedEpisode={!!locked}
        today={eps.data?.today}
        chipLabels={chipLabels}
      />

      {!data ? (
        <Loading label="Counting downloads…" />
      ) : (
        <div className={`flex flex-col ${loading ? 'opacity-70 transition-opacity' : 'transition-opacity'}`} aria-busy={loading}>
          {data.totals.downloads === 0 && data.previous.downloads === 0 && (
            <div className="mb-6 rounded-xl bg-kumo-base ring ring-kumo-line">
              <Empty
                title="No downloads in this period"
                description={data.data_start ? `Downloads are recorded from ${dayLong(data.data_start)}. Try a longer period or remove filters.` : 'Downloads appear here as soon as someone plays an episode.'}
              />
            </div>
          )}

          {/* Headline figures and the trend */}
          <Card>
            <div className="grid grid-cols-2 gap-x-6 gap-y-6 sm:grid-cols-3 lg:grid-cols-[minmax(0,1.6fr)_repeat(5,minmax(0,1fr))] lg:items-end">
              <div className="col-span-2 sm:col-span-3 lg:col-span-1">
                <Kpi size="lg" label="Downloads" value={n(data.totals.downloads)} change={data.change.downloads} changeSuffix=" vs previous period" />
              </div>
              <Kpi label="Per day" value={data.totals.per_day.toLocaleString('en-GB')} change={data.change.per_day} />
              <Kpi label="Listeners" value={n(data.totals.unique_ips)} change={data.change.unique_ips} />
              <Kpi label="YouTube views" value={n(data.totals.youtube)} change={data.change.youtube} />
              <Kpi label="Whole file" value={pct(data.totals.downloads ? (data.totals.complete / data.totals.downloads) * 100 : null)} note="of downloads" />
              <Kpi label="Busiest" value={data.peak && data.peak.downloads ? n(data.peak.downloads) : '–'} note={data.peak && data.peak.downloads ? bucketLabel(data.peak.t, g) : undefined} />
            </div>

            <div className="mt-6 border-t border-kumo-line pt-5">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-kumo-subtle">
                  {dayLong(data.filters.start)} to {dayLong(data.filters.end)}, by {g}.{' '}
                  {g === 'day' ? 'Click a day to see what drove it.' : g === 'hour' ? '' : 'Click a bar to zoom in.'}
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  {g !== 'hour' && <Switch label="Previous period" checked={compare} onCheckedChange={setCompare} />}
                  <Segmented label="Series" value={mode} onChange={setMode} options={[{ value: 'total', label: 'Total' }, { value: 'platform', label: 'By app' }]} />
                  <Segmented label="Show as" value={showTable ? 'table' : 'chart'} onChange={(v) => setShowTable(v === 'table')} options={[{ value: 'chart', label: 'Chart' }, { value: 'table', label: 'Table' }]} />
                </div>
              </div>
              {showTable ? (
                <div className="max-h-96 overflow-y-auto">
                  <table className="w-full text-sm">
                    <thead className="sticky top-0 bg-kumo-base text-left text-kumo-subtle">
                      <tr>
                        <th className="py-2 font-medium">Period</th>
                        <th className="py-2 text-right font-medium">Downloads</th>
                        {compare && data.previous_series.length > 0 && <th className="py-2 text-right font-medium">Previous period</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {[...series].reverse().map((p, ri) => {
                        const i = series.length - 1 - ri;
                        return (
                          <tr key={p.t} className="border-t border-kumo-line">
                            <td className="py-2">{bucketLabel(p.t, g)}</td>
                            <td className="py-2 text-right font-medium text-kumo-strong tabular-nums">{n(p.downloads)}</td>
                            {compare && data.previous_series.length > 0 && <td className="py-2 text-right text-kumo-subtle tabular-nums">{n(data.previous_series[i])}</td>}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <>
                  <SeriesChart
                    height={280}
                    ariaLabel={`Downloads by ${g} from ${data.filters.start} to ${data.filters.end}`}
                    labels={labels}
                    series={chartSeries}
                    markers={markers}
                    xLabel={(t) => bucketLabel(t, g)}
                    tooltipTitle={(i) => (g === 'day' ? dayLong(labels[i]) : bucketLabel(labels[i], g))}
                    tooltipFoot={() => (g === 'day' ? ['Click to see what drove this day'] : [])}
                    onClick={g === 'hour' ? undefined : onBucket}
                  />
                  <Legend
                    items={[
                      ...chartSeries.map((s) => ({ label: s.name, color: s.color, kind: (s as { dashed?: boolean }).dashed ? ('dashed' as const) : ('box' as const) })),
                      ...(markers.length ? [{ label: 'Episode release', color: colors.marker, kind: 'dashed' as const }] : []),
                    ]}
                  />
                </>
              )}
            </div>
          </Card>

          {explainDate && <ExplainPanel date={explainDate} query={apiQuery} onClose={clicked ? () => setClicked(null) : undefined} />}

          <SectionTitle sub="Click a country, episode, app or device type to filter the whole page.">Audience</SectionTitle>
          <div className="flex flex-col gap-6">
            <Card title="Countries">
              <div className="grid grid-cols-1 gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                <WorldMap
                  rows={(bd('country')?.rows ?? []).map((r) => ({ code: String(r.key), label: r.label, value: r.downloads }))}
                  onSelect={(code) => filterBy('country', code)}
                />
                <BarList
                  limit={8}
                  items={(bd('country')?.rows ?? []).slice(0, 40).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share }))}
                  onSelect={(i) => i.key !== '??' && filterBy('country', String(i.key))}
                />
              </div>
            </Card>
            <Card>
              <div className="grid grid-cols-1 gap-x-10 gap-y-10 md:grid-cols-2 xl:grid-cols-3">
                {!locked && (
                  <div className="min-w-0">
                    <Subhead>Episodes</Subhead>
                    <BarList
                      limit={8}
                      items={(bd('episode')?.rows ?? []).slice(0, 40).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share, title: r.label }))}
                      onSelect={(i) => set({ episode: params.episode === String(i.key) ? '' : String(i.key) })}
                    />
                  </div>
                )}
                <div className="min-w-0">
                  <Subhead>Apps</Subhead>
                  <BarList
                    limit={8}
                    items={(bd('platform')?.rows ?? []).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share, color: slotColor(r.slot ?? 0, dark) }))}
                    onSelect={(i) => filterBy('platform', String(i.key))}
                  />
                </div>
                <div className="min-w-0">
                  <Subhead>Device types</Subhead>
                  <BarList limit={8} items={(bd('device_type')?.rows ?? []).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share }))} onSelect={(i) => filterBy('device', String(i.key))} />
                </div>
                <div className="min-w-0">
                  <Subhead note="From the user agent">Devices</Subhead>
                  <BarList limit={8} items={(bd('device_name')?.rows ?? []).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share }))} />
                </div>
                <div className="min-w-0">
                  <Subhead note={cityShare !== null ? `${pct(cityShare)} of downloads have a city` : undefined}>Cities</Subhead>
                  <BarList
                    limit={8}
                    items={(bd('city')?.rows ?? []).map((r) => ({ key: r.key, label: r.label, detail: r.country, value: r.downloads, share: r.share }))}
                    empty="No city data in this period."
                  />
                </div>
                <div className="min-w-0">
                  <Subhead note={refShare !== null ? `${pct(refShare, 1)} of downloads came from a web page` : undefined}>Referrers</Subhead>
                  <BarList
                    limit={8}
                    items={(bd('referrer')?.rows ?? []).map((r) => ({ key: r.key, label: r.label || 'Unknown', value: r.downloads, share: r.share, tag: r.own_site ? <Badge variant="outline">Your site</Badge> : undefined }))}
                    empty="No referrers in this period."
                  />
                </div>
              </div>
            </Card>
          </div>

          <SectionTitle sub={`Times in ${data.timezone}`}>When people listen</SectionTitle>
          <Card>
            <div className="grid grid-cols-1 gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
              <div className="min-w-0">
                <Subhead>Day and hour</Subhead>
                <HeatGrid days={data.heatmap.days} grid={data.heatmap.grid} max={data.heatmap.max} />
              </div>
              <div className="min-w-0">
                <Subhead>Day of week</Subhead>
                <BarList items={(bd('dow')?.rows ?? []).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share }))} />
              </div>
            </div>
          </Card>

          {data.events ? (
            <>
              <SectionTitle sub="Newest first, up to 500. Each listener has an ID made from their IP address and app, and keeps it; IP addresses are not shown. YouTube views have no time of day.">Individual downloads</SectionTitle>
              <Card pad={false} title={`${n(data.events.length)} counted download${data.events.length === 1 ? '' : 's'}`}>
                <EventsTable events={data.events} timezone={data.timezone} showDate={data.filters.days > 1} canRevealIp={data.can_reveal_ip} />
              </Card>
            </>
          ) : (
            <p className="mt-4 text-sm text-kumo-subtle">
              Choose a period of 3 days or fewer to see each download.
              {!locked && (
                <>
                  {' '}
                  The{' '}
                  <Link href="/admin/stats/downloads" className="font-medium text-kumo-link hover:underline">
                    download log
                  </Link>{' '}
                  has every request, including the ones that weren’t counted.
                </>
              )}
            </p>
          )}

          {!locked && (
            <>
              <div className="mt-12 scroll-mt-28" id="episodes">
                <LaunchSection filterQuery={filterOnly} />
              </div>
              <SectionTitle>Data quality</SectionTitle>
              <DiagnosticsPanels />
            </>
          )}
          {loading && (
            <div className="pointer-events-none fixed right-6 bottom-6 z-30 flex items-center gap-2 rounded-full bg-kumo-base px-4 py-2 text-sm text-kumo-subtle shadow-lg ring ring-kumo-line" role="status">
              <Loader size="sm" /> Updating…
            </div>
          )}
          <p className="mt-10 text-sm text-kumo-subtle">
            Unique downloads: one per listener and app per episode per day, with bots removed, including YouTube views. Days are in {data.timezone}.
            {data.data_start ? ` Data from ${dayLong(data.data_start)}.` : ''} {compact(data.totals.downloads)} downloads in this view.
          </p>
        </div>
      )}
      {!data && error && <EmptyNote>Couldn’t load stats.</EmptyNote>}
    </div>
  );
}
