/**
 * The stats explorer: every panel counts the same slice (period + filters, kept in the URL).
 * Used by the Analytics page and, locked to one episode, by the episode stats page.
 */
import { useMemo, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Loader } from '@cloudflare/kumo/components/loader';
import { Empty } from '@cloudflare/kumo/components/empty';
import { ChartLine } from '@phosphor-icons/react';
import { useApi } from '../../lib/hooks';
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
import { Card, EmptyNote, Flag, Segmented, SectionTitle, toggleListValue, useStatsParams } from './parts/common';
import { addDays, FilterBar } from './parts/FilterBar';
import { ExplainPanel } from './parts/ExplainPanel';
import { LaunchSection } from './parts/LaunchSection';
import { EventsTable } from './parts/EventsTable';
import { DiagnosticsPanels } from './parts/DiagnosticsPanels';

const PLATFORM_NAMES: Record<string, string> = { iheart: 'iHeartRadio', youtube: 'YouTube', spotify: 'Spotify', web: 'Web browser', apple: 'Apple Podcasts', overcast: 'Overcast', other_apps: 'Other' };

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
        <div className={loading ? 'opacity-70 transition-opacity' : 'transition-opacity'} aria-busy={loading}>
          {data.totals.downloads === 0 && data.previous.downloads === 0 && (
            <div className="mb-4 rounded-xl border border-kumo-line bg-kumo-base">
              <Empty
                icon={<ChartLine size={40} className="text-kumo-inactive" />}
                title="No downloads in this period"
                description={data.data_start ? `Downloads are recorded from ${dayLong(data.data_start)}. Try a longer period or remove filters.` : 'Downloads appear here as soon as someone plays an episode.'}
              />
            </div>
          )}

          {/* Headline numbers */}
          <div className="mb-4 grid grid-cols-2 gap-4 rounded-xl border border-kumo-line bg-kumo-base p-4 sm:grid-cols-3 sm:p-5 lg:grid-cols-6">
            <Kpi size="lg" label="Downloads" value={n(data.totals.downloads)} change={data.change.downloads} changeSuffix=" vs previous" />
            <Kpi label="Per day" value={data.totals.per_day.toLocaleString('en-GB')} change={data.change.per_day} />
            <Kpi label="Listeners" value={n(data.totals.unique_ips)} change={data.change.unique_ips} note="unique IPs" />
            <Kpi label="YouTube views" value={n(data.totals.youtube)} change={data.change.youtube} />
            <Kpi label="Whole-file downloads" value={pct(data.totals.downloads ? (data.totals.complete / data.totals.downloads) * 100 : null)} note="of counted" />
            <Kpi label="Peak" value={data.peak && data.peak.downloads ? n(data.peak.downloads) : '–'} note={data.peak && data.peak.downloads ? bucketLabel(data.peak.t, g) : undefined} />
          </div>

          {/* Over time */}
          <Card
            title="Over time"
            sub={`${dayLong(data.filters.start)} – ${dayLong(data.filters.end)} by ${g}. ${g === 'day' ? 'Click a day to see what drove it.' : g === 'hour' ? '' : 'Click a bar to zoom in.'}`}
            tools={
              <>
                <Segmented label="Series" value={mode} onChange={setMode} options={[{ value: 'total', label: 'Total' }, { value: 'platform', label: 'By platform' }]} />
                {g !== 'hour' && (
                  <label className="flex items-center gap-1.5 text-xs text-kumo-subtle">
                    <input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} className="accent-current" />
                    Previous period
                  </label>
                )}
                <button type="button" className="text-xs text-kumo-subtle underline-offset-2 hover:underline" aria-pressed={showTable} onClick={() => setShowTable((s) => !s)}>
                  {showTable ? 'Chart' : 'Table'}
                </button>
              </>
            }
          >
            {showTable ? (
              <div className="max-h-80 overflow-y-auto">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-kumo-base text-left text-xs text-kumo-subtle">
                    <tr>
                      <th className="py-1 font-normal">Period</th>
                      <th className="py-1 text-right font-normal">Downloads</th>
                      {compare && data.previous_series.length > 0 && <th className="py-1 text-right font-normal">Previous</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {[...series].reverse().map((p, ri) => {
                      const i = series.length - 1 - ri;
                      return (
                        <tr key={p.t} className="border-t border-kumo-line/60">
                          <td className="py-1">{bucketLabel(p.t, g)}</td>
                          <td className="py-1 text-right tabular-nums">{n(p.downloads)}</td>
                          {compare && data.previous_series.length > 0 && <td className="py-1 text-right tabular-nums text-kumo-subtle">{n(data.previous_series[i])}</td>}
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
                  tooltipFoot={() => (g === 'day' ? ['Click to explain this day'] : [])}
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
          </Card>

          {explainDate && <ExplainPanel date={explainDate} query={apiQuery} onClose={clicked ? () => setClicked(null) : undefined} />}

          <SectionTitle>Who and where</SectionTitle>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <Card className="lg:col-span-2" title="Map" sub="Click a country to filter">
              <WorldMap
                rows={(bd('country')?.rows ?? []).map((r) => ({ code: String(r.key), label: r.label, value: r.downloads }))}
                onSelect={(code) => filterBy('country', code)}
              />
            </Card>
            <Card title="Countries" sub="Click to filter">
              <div className="max-h-[22rem] overflow-y-auto pr-1">
                <BarList
                  items={(bd('country')?.rows ?? []).slice(0, 25).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share, icon: <Flag flag={r.flag} code={String(r.key)} /> }))}
                  onSelect={(i) => i.key !== '??' && filterBy('country', String(i.key))}
                />
              </div>
            </Card>
          </div>
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {!locked && (
              <Card title="Episodes" sub="Click to filter">
                <BarList
                  items={(bd('episode')?.rows ?? []).slice(0, 12).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share, title: r.label }))}
                  onSelect={(i) => set({ episode: params.episode === String(i.key) ? '' : String(i.key) })}
                />
              </Card>
            )}
            <Card title="Platforms" sub="Click to filter">
              <BarList
                items={(bd('platform')?.rows ?? []).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share, color: slotColor(r.slot ?? 0, dark) }))}
                onSelect={(i) => filterBy('platform', String(i.key))}
              />
            </Card>
            <Card title="Device types" sub="Click to filter">
              <BarList items={(bd('device_type')?.rows ?? []).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share }))} onSelect={(i) => filterBy('device', String(i.key))} />
            </Card>
            <Card title="Devices" sub="From the user agent">
              <BarList items={(bd('device_name')?.rows ?? []).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share }))} />
            </Card>
            <Card title="Cities" sub={bd('city') ? `${pct(bd('city')!.total ? ((bd('city')!.with_value ?? 0) / bd('city')!.total) * 100 : null)} of downloads have a city` : undefined}>
              <BarList
                items={(bd('city')?.rows ?? []).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share, icon: <span className="text-xs text-kumo-subtle">{r.country}</span> }))}
                empty="No city data in this period"
              />
            </Card>
            <Card title="Referrers" sub={bd('referrer') ? `${pct(bd('referrer')!.total ? ((bd('referrer')!.with_value ?? 0) / bd('referrer')!.total) * 100 : null, 1)} of downloads came from a web page` : undefined}>
              <BarList
                items={(bd('referrer')?.rows ?? []).map((r) => ({ key: r.key, label: r.label || '(unknown)', value: r.downloads, share: r.share, tag: r.own_site ? <Badge variant="neutral">Your site</Badge> : undefined }))}
                empty="No referrers in this period"
              />
            </Card>
          </div>

          <SectionTitle>When</SectionTitle>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <Card className="lg:col-span-2" title="Day and hour" sub={`Times in ${data.timezone}`}>
              <HeatGrid days={data.heatmap.days} grid={data.heatmap.grid} max={data.heatmap.max} />
            </Card>
            <Card title="Day of week">
              <BarList items={(bd('dow')?.rows ?? []).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share }))} />
            </Card>
          </div>

          {data.events && (
            <>
              <SectionTitle>Individual downloads</SectionTitle>
              <Card pad={false} title={`${n(data.events.length)} counted downloads`} sub="Newest first, up to 500. Listener IDs are masked; the same listener keeps the same ID. YouTube views have no time of day.">
                <EventsTable events={data.events} timezone={data.timezone} showDate={data.filters.days > 1} />
              </Card>
            </>
          )}
          {!data.events && !locked && <p className="mt-4 text-xs text-kumo-subtle">Choose 3 days or fewer to see individual downloads.</p>}

          {!locked && (
            <>
              <SectionTitle id="episodes">Episode launches</SectionTitle>
              <LaunchSection filterQuery={filterOnly} />
              <SectionTitle>Data quality</SectionTitle>
              <DiagnosticsPanels />
            </>
          )}
          {loading && (
            <div className="pointer-events-none fixed bottom-4 right-4 z-30 flex items-center gap-2 rounded-full border border-kumo-line bg-kumo-base px-3 py-1.5 text-xs text-kumo-subtle shadow" role="status">
              <Loader size="sm" /> Updating…
            </div>
          )}
          <p className="mt-6 text-xs text-kumo-subtle">
            Unique downloads: one per listener and app per episode per day, bots removed, including YouTube views. Days are in {data.timezone}.
            {data.data_start ? ` Data from ${dayLong(data.data_start)}.` : ''} {compact(data.totals.downloads)} downloads in this view.
          </p>
        </div>
      )}
      {!data && error && <EmptyNote>Could not load stats.</EmptyNote>}
    </div>
  );
}
