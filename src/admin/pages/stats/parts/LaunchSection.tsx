/** Episode launches: cumulative curves against recent releases, and every episode's first days (heat-shaded). */
import { useMemo, useState } from 'react';
import { Table } from '@cloudflare/kumo/components/table';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Button } from '@cloudflare/kumo/components/button';
import { useApi } from '../../../lib/hooks';
import { Link } from '../../../lib/router';
import { categorical, chartColors, day, Legend, n, SeriesChart, useDarkMode } from '../../../components/charts';
import { ErrorState, Loading } from '../../../components/ui';
import type { LaunchResponse, LaunchRow } from '../types';
import { Card, Segmented } from './common';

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

export function LaunchCurves({ episodeIds, filterQuery, compare = 'recent', title = 'Launch curves', initialView = 'week' }: { episodeIds: number[]; filterQuery: string; compare?: 'recent' | 'previous'; title?: string; initialView?: keyof typeof VIEWS }) {
  const dark = useDarkMode();
  const c = chartColors(dark);
  const [view, setView] = useState<keyof typeof VIEWS>(initialView);
  const { unit, horizon } = VIEWS[view];
  const path = episodeIds.length
    ? `/api/stats/launch?${filterQuery}${filterQuery ? '&' : ''}episodes=${episodeIds.join(',')}&unit=${unit}&horizon=${horizon}&compare=${compare}`
    : null;
  const { data, error, loading, reload } = useApi<LaunchResponse>(path);
  const labels = useMemo(() => Array.from({ length: horizon + 1 }, (_, i) => String(i)), [horizon]);
  const series = (data?.episodes ?? []).map((e, i) => ({ name: e.title, type: 'line' as const, data: e.curve ?? [], color: categorical(i, dark), width: 2.5 }));
  const bench = data?.benchmark && data.benchmark.median.some((v) => v !== null) ? data.benchmark : null;
  if (bench) series.push({ name: 'Typical (median)', type: 'line', data: bench.median, color: c.compare, width: 2, dashed: true } as never);
  return (
    <Card
      title={title}
      sub={
        data
          ? `Cumulative downloads by ${unit === 'hour' ? 'hours' : 'days'} since release, against ${data.benchmark_size} ${compare === 'previous' ? 'earlier' : 'recent'} releases`
          : 'Cumulative downloads since release'
      }
      tools={<Segmented label="Curve length" value={view} onChange={setView} options={[{ value: 'week', label: 'First week' }, { value: 'quarter', label: 'First 90 days' }]} />}
    >
      {!episodeIds.length && <p className="py-8 text-center text-sm text-kumo-subtle">Tick up to four episodes in the table to compare their launches.</p>}
      {error && <ErrorState error={error} retry={reload} />}
      {path && !data && loading && <Loading />}
      {data && (
        <>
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
        </>
      )}
    </Card>
  );
}

export function EpisodesTable({ rows, selected, onToggle, highlight }: { rows: LaunchRow[]; selected?: number[]; onToggle?: (id: number) => void; highlight?: number }) {
  const dark = useDarkMode();
  const [r, g, b] = chartColors(dark).heat;
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'published_at', dir: -1 });
  const [heat, setHeat] = useState(true);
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
  const shown = all ? sorted : sorted.slice(0, 25);
  const head = (key: SortKey, label: string, title?: string, right = true) => (
    <Table.Head key={key} className={right ? 'text-right' : ''} aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
      <button type="button" title={title} className="inline-flex items-center gap-1 whitespace-nowrap font-medium hover:text-kumo-default" onClick={() => setSort((s) => ({ key, dir: s.key === key ? ((-s.dir) as 1 | -1) : key === 'title' ? 1 : -1 }))}>
        {label}
        {sort.key === key && <span aria-hidden="true">{sort.dir === 1 ? '↑' : '↓'}</span>}
      </button>
    </Table.Head>
  );
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-4 sm:px-5">
        <p className="text-xs text-kumo-subtle">Downloads in the first days after release. Honours the source, platform, country and device filters, not the dates. Click a heading to sort.</p>
        <Button size="xs" variant={heat ? 'primary' : 'secondary'} onClick={() => setHeat((h) => !h)} aria-pressed={heat}>
          Heat
        </Button>
      </div>
      <div className="overflow-x-auto">
        <Table>
          <Table.Header>
            <Table.Row>
              {onToggle && <Table.Head className="w-8"><span className="sr-only">Compare</span></Table.Head>}
              {head('title', 'Episode', undefined, false)}
              {head('published_at', 'Released', undefined, false)}
              {METRICS.map((m) => head(m.key, m.label, m.title))}
              {head('youtube', 'YouTube', 'YouTube views (all time)')}
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {shown.map((row) => (
              <Table.Row key={row.id} variant={selected?.includes(row.id) || row.id === highlight ? 'selected' : 'default'}>
                {onToggle && (
                  <Table.Cell>
                    <Checkbox checked={!!selected?.includes(row.id)} onCheckedChange={() => onToggle(row.id)} aria-label={`Compare ${row.title}`} disabled={!selected?.includes(row.id) && (selected?.length ?? 0) >= 4} />
                  </Table.Cell>
                )}
                <Table.Cell className="max-w-[18rem]">
                  <Link href={`/admin/stats/episodes/${encodeURIComponent(row.slug)}`} className="block truncate font-medium text-kumo-default hover:underline" title={row.title}>
                    {row.title}
                  </Link>
                </Table.Cell>
                <Table.Cell className="whitespace-nowrap text-kumo-subtle">{day(row.published_at, true)}</Table.Cell>
                {METRICS.map((m) => {
                  const v = row[m.key as keyof LaunchRow] as number | null;
                  const t = v === null ? 0 : v / max[m.key];
                  return (
                    <Table.Cell key={m.key} className="text-right tabular-nums" style={heat && v ? { background: `rgba(${r},${g},${b},${0.06 + 0.5 * t})` } : undefined}>
                      {v === null ? <span className="text-kumo-subtle" title="Not that old yet">–</span> : n(v)}
                    </Table.Cell>
                  );
                })}
                <Table.Cell className="text-right tabular-nums text-kumo-subtle">{row.youtube ? n(row.youtube) : '–'}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </div>
      {sorted.length > 25 && (
        <div className="px-4 py-3 sm:px-5">
          <Button size="sm" variant="ghost" onClick={() => setAll((a) => !a)}>
            {all ? 'Show fewer' : `Show all ${sorted.length} episodes`}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Launch curves plus the sortable table, wired together (tick episodes to compare). */
export function LaunchSection({ filterQuery }: { filterQuery: string }) {
  const { data, error, loading, reload } = useApi<{ episodes: LaunchRow[] }>(`/api/stats/episodes-table?${filterQuery}`);
  const [picked, setPicked] = useState<number[] | null>(null);
  const rows = data?.episodes ?? [];
  const selected = picked ?? (rows[0] ? [rows[0].id] : []);
  const toggle = (id: number) => setPicked((p) => {
    const cur = p ?? selected;
    return cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id].slice(-4);
  });
  return (
    <div className="space-y-4">
      <LaunchCurves episodeIds={selected} filterQuery={filterQuery} />
      <Card title="Every episode" pad={false}>
        {error && <div className="p-4"><ErrorState error={error} retry={reload} /></div>}
        {!data && loading && <div className="px-5"><Loading /></div>}
        {data && (rows.length ? <EpisodesTable rows={rows} selected={selected} onToggle={toggle} /> : <p className="p-8 text-center text-sm text-kumo-subtle">No published episodes yet.</p>)}
      </Card>
    </div>
  );
}
