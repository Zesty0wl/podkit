/** Episode launches: cumulative curves against recent releases, and every episode's first days (optionally shaded). */
import { useMemo, useState, type ReactNode } from 'react';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { useApi } from '../../../lib/hooks';
import { Link } from '../../../lib/router';
import { categorical, chartColors, day, Legend, n, SeriesChart, useDarkMode } from '../../../components/charts';
import { ErrorState, Loading } from '../../../components/ui';
import type { LaunchResponse, LaunchRow } from '../types';
import { Card, Segmented, T } from './common';

type SortKey = 'published_at' | 'day_1' | 'day_3' | 'day_7' | 'day_30' | 'day_90' | 'last_7_days' | 'total' | 'youtube' | 'title';
const METRICS: { key: SortKey; label: string; title: string }[] = [
  { key: 'day_1', label: 'Day 1', title: 'Downloads in the first 24 hours' },
  { key: 'day_3', label: 'Day 3', title: 'First 72 hours' },
  { key: 'day_7', label: 'Day 7', title: 'First 7 days' },
  { key: 'day_30', label: 'Day 30', title: 'First 30 days' },
  { key: 'day_90', label: 'Day 90', title: 'First 90 days' },
  { key: 'last_7_days', label: 'Last 7 days', title: 'Downloads in the last 7 days' },
  { key: 'total', label: 'Total', title: 'All-time downloads' },
];

/** Curve view options: hours over the first week, or days over the first 90. */
const VIEWS = { week: { unit: 'hour', horizon: 168 }, quarter: { unit: 'day', horizon: 90 } } as const;
type View = keyof typeof VIEWS;

function useLaunch(episodeIds: number[], filterQuery: string, compare: 'recent' | 'previous', view: View) {
  const { unit, horizon } = VIEWS[view];
  const path = episodeIds.length
    ? `/api/stats/launch?${filterQuery}${filterQuery ? '&' : ''}episodes=${episodeIds.join(',')}&unit=${unit}&horizon=${horizon}&compare=${compare}`
    : null;
  return { ...useApi<LaunchResponse>(path), path, unit, horizon };
}

/** The curves chart and its legend, without a container. */
function CurvesChart({ data, unit, horizon }: { data: LaunchResponse; unit: 'hour' | 'day'; horizon: number }) {
  const dark = useDarkMode();
  const c = chartColors(dark);
  const labels = useMemo(() => Array.from({ length: horizon + 1 }, (_, i) => String(i)), [horizon]);
  const series = data.episodes.map((e, i) => ({ name: e.title, type: 'line' as const, data: e.curve ?? [], color: categorical(i, dark), width: 2.5 }));
  const bench = data.benchmark && data.benchmark.median.some((v) => v !== null) ? data.benchmark : null;
  if (bench) series.push({ name: 'Typical (median)', type: 'line', data: bench.median, color: c.compare, width: 2, dashed: true } as never);
  return (
    <div>
      <SeriesChart
        height={280}
        ariaLabel={`Launch curves for ${data.episodes.map((e) => e.title).join(', ')} against a typical release`}
        labels={labels}
        series={series}
        band={bench ? { name: 'Middle half of releases', lower: bench.p25, upper: bench.p75, color: c.band } : undefined}
        xInterval={unit === 'hour' ? 23 : 9}
        xLabel={(_, i) => (i === 0 ? 'Release' : unit === 'hour' ? (i % 24 === 0 ? `Day ${i / 24}` : '') : i % 10 === 0 ? `Day ${i}` : '')}
        tooltipTitle={(i) => (unit === 'hour' ? `${i} hours after release` : `${i} days after release`)}
        tooltipFoot={(i) => (bench && bench.p25[i] !== null ? [`Middle half of releases: ${n(bench.p25[i])}–${n(bench.p75[i])}`] : [])}
      />
      <Legend
        items={[
          ...data.episodes.map((e, i) => ({ label: e.title, color: categorical(i, dark), kind: 'line' as const })),
          ...(bench ? [{ label: 'Typical (median)', color: c.compare, kind: 'dashed' as const }, { label: 'Middle half of releases', color: c.compare, kind: 'band' as const }] : []),
        ]}
      />
    </div>
  );
}

const viewOptions = [
  { value: 'week' as const, label: 'First week' },
  { value: 'quarter' as const, label: 'First 90 days' },
];

/** One episode's (or a few episodes') launch curves in their own section. */
export function LaunchCurves({
  episodeIds,
  filterQuery,
  compare = 'recent',
  title = 'Launch curves',
  initialView = 'week',
  footer,
  className = '',
}: {
  episodeIds: number[];
  filterQuery: string;
  compare?: 'recent' | 'previous';
  title?: string;
  initialView?: View;
  footer?: ReactNode;
  className?: string;
}) {
  const [view, setView] = useState<View>(initialView);
  const { data, error, loading, reload, path, unit, horizon } = useLaunch(episodeIds, filterQuery, compare, view);
  return (
    <Card
      className={className}
      title={title}
      sub={
        data
          ? `Cumulative downloads by ${unit === 'hour' ? 'hour' : 'day'} since release, against ${data.benchmark_size} ${compare === 'previous' ? 'earlier' : 'recent'} releases`
          : 'Cumulative downloads since release'
      }
      tools={<Segmented label="Curve length" value={view} onChange={setView} options={viewOptions} />}
    >
      {error && <ErrorState error={error} retry={reload} />}
      {path && !data && loading && <Loading />}
      {data && <CurvesChart data={data} unit={unit} horizon={horizon} />}
      {footer}
    </Card>
  );
}

function SortHead({ k, label, title, sort, setSort, right = true }: { k: SortKey; label: string; title?: string; sort: { key: SortKey; dir: 1 | -1 }; setSort: (s: { key: SortKey; dir: 1 | -1 }) => void; right?: boolean }) {
  const active = sort.key === k;
  return (
    <th className={right ? T.thNum : T.th} aria-sort={active ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        title={title}
        className={`inline-flex items-center gap-1 rounded font-medium whitespace-nowrap hover:text-kumo-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus ${active ? 'text-kumo-strong' : ''}`}
        onClick={() => setSort({ key: k, dir: active ? ((-sort.dir) as 1 | -1) : k === 'title' ? 1 : -1 })}
      >
        {label}
        {active && <span aria-hidden="true">{sort.dir === 1 ? '↑' : '↓'}</span>}
      </button>
    </th>
  );
}

/** Every episode's first days. Click a heading to sort; optional shading shows the strongest launches. */
export function EpisodesTable({
  rows,
  selected,
  onToggle,
  highlight,
  shading = true,
}: {
  rows: LaunchRow[];
  selected?: number[];
  onToggle?: (id: number) => void;
  highlight?: number;
  /** Show the "Shade by value" switch. */
  shading?: boolean;
}) {
  const dark = useDarkMode();
  const [r, g, b] = chartColors(dark).heat;
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'published_at', dir: -1 });
  const [heat, setHeat] = useState(false);
  const [all, setAll] = useState(false);
  const max = useMemo(() => Object.fromEntries(METRICS.map((m) => [m.key, Math.max(1, ...rows.map((x) => (x[m.key as keyof LaunchRow] as number | null) ?? 0))])), [rows]);
  const sorted = useMemo(() => {
    const out = [...rows];
    out.sort((a, b2) => {
      const av = a[sort.key as keyof LaunchRow];
      const bv = b2[sort.key as keyof LaunchRow];
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      return (av < bv ? -1 : av > bv ? 1 : 0) * sort.dir;
    });
    return out;
  }, [rows, sort]);
  const shown = all ? sorted : sorted.slice(0, 20);
  const sp = { sort, setSort };
  return (
    <div>
      {shading && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-3 sm:px-6">
          <p className="text-sm text-kumo-subtle">Sort by any column. Uses the source, platform, country and device filters, not the dates.</p>
          <Switch label="Shade by value" checked={heat} onCheckedChange={setHeat} />
        </div>
      )}
      <div className="overflow-x-auto">
        <table className={T.table}>
          <thead>
            <tr>
              {onToggle && (
                <th className={`${T.th} w-10`}>
                  <span className="sr-only">Compare</span>
                </th>
              )}
              <SortHead k="title" label="Episode" right={false} {...sp} />
              <SortHead k="published_at" label="Released" right={false} {...sp} />
              {METRICS.map((m) => (
                <SortHead key={m.key} k={m.key} label={m.label} title={m.title} {...sp} />
              ))}
              <SortHead k="youtube" label="YouTube" title="YouTube views (all time)" {...sp} />
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const on = selected?.includes(row.id) || row.id === highlight;
              return (
                <tr key={row.id} className={`${T.tr} ${on ? 'bg-kumo-tint' : 'hover:bg-kumo-tint/60'}`}>
                  {onToggle && (
                    <td className={T.td}>
                      <Checkbox
                        checked={!!selected?.includes(row.id)}
                        onCheckedChange={() => onToggle(row.id)}
                        aria-label={`Compare ${row.title}`}
                        disabled={!selected?.includes(row.id) && (selected?.length ?? 0) >= 4}
                      />
                    </td>
                  )}
                  <td className={`${T.td} max-w-[18rem]`}>
                    <Link href={`/admin/stats/episodes/${encodeURIComponent(row.slug)}`} className="block truncate font-medium text-kumo-strong hover:underline" title={row.title}>
                      {row.title}
                    </Link>
                  </td>
                  <td className={`${T.td} whitespace-nowrap text-kumo-subtle`}>{day(row.published_at, true)}</td>
                  {METRICS.map((m) => {
                    const v = row[m.key as keyof LaunchRow] as number | null;
                    const t = v === null ? 0 : v / max[m.key];
                    return (
                      <td key={m.key} className={T.tdNum} style={heat && v ? { background: `rgba(${r},${g},${b},${(dark ? 0.06 : 0.04) + (dark ? 0.38 : 0.3) * t})` } : undefined}>
                        {v === null ? (
                          <span className="text-kumo-subtle" title="Not that old yet">
                            –
                          </span>
                        ) : (
                          n(v)
                        )}
                      </td>
                    );
                  })}
                  <td className={`${T.tdNum} text-kumo-subtle`}>{row.youtube ? n(row.youtube) : '–'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {sorted.length > 20 && (
        <div className="border-t border-kumo-line px-5 py-4 sm:px-6">
          <Button variant="secondary" onClick={() => setAll((a) => !a)}>
            {all ? 'Show fewer' : `Show all ${sorted.length} episodes`}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Launch curves plus the sortable table in one section (tick episodes to compare). */
export function LaunchSection({ filterQuery }: { filterQuery: string }) {
  const table = useApi<{ episodes: LaunchRow[] }>(`/api/stats/episodes-table?${filterQuery}`);
  const [picked, setPicked] = useState<number[] | null>(null);
  const [view, setView] = useState<View>('week');
  const rows = table.data?.episodes ?? [];
  const selected = picked ?? (rows[0] ? [rows[0].id] : []);
  const curves = useLaunch(selected, filterQuery, 'recent', view);
  const toggle = (id: number) =>
    setPicked((p) => {
      const cur = p ?? selected;
      return cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id].slice(-4);
    });
  return (
    <Card
      pad={false}
      title="Episode launches"
      sub={
        curves.data
          ? `Cumulative downloads by ${curves.unit === 'hour' ? 'hour' : 'day'} since release, against ${curves.data.benchmark_size} recent releases. Tick up to four episodes below to compare them.`
          : 'Tick up to four episodes below to compare their launches.'
      }
      tools={<Segmented label="Curve length" value={view} onChange={setView} options={viewOptions} />}
    >
      <div className="px-5 pb-6 sm:px-6">
        {!selected.length && table.data && <p className="py-8 text-sm text-kumo-subtle">Tick an episode in the table to see its launch.</p>}
        {curves.error && <ErrorState error={curves.error} retry={curves.reload} />}
        {curves.path && !curves.data && curves.loading && <Loading />}
        {curves.data && <CurvesChart data={curves.data} unit={curves.unit} horizon={curves.horizon} />}
      </div>
      <div className="border-t border-kumo-line pt-5">
        <h3 className="px-5 pb-1 text-base font-semibold text-kumo-strong sm:px-6">Every episode</h3>
        {table.error && (
          <div className="p-5">
            <ErrorState error={table.error} retry={table.reload} />
          </div>
        )}
        {!table.data && table.loading && (
          <div className="px-5">
            <Loading />
          </div>
        )}
        {table.data &&
          (rows.length ? <EpisodesTable rows={rows} selected={selected} onToggle={toggle} /> : <p className="px-5 pb-6 text-sm text-kumo-subtle sm:px-6">No published episodes yet.</p>)}
      </div>
    </Card>
  );
}
