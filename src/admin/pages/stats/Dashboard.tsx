/** /admin: how the show is doing at a glance. */
import { useEffect, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Empty } from '@cloudflare/kumo/components/empty';
import { Table } from '@cloudflare/kumo/components/table';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowsClockwise, ChartLine, Plus } from '@phosphor-icons/react';
import { useApi } from '../../lib/hooks';
import { Link, navigate } from '../../lib/router';
import { can, useSession } from '../../lib/session';
import { ErrorState, Loading } from '../../components/ui';
import {
  ago,
  BarList,
  chartColors,
  compact,
  day,
  dayLong,
  Delta,
  Kpi,
  Legend,
  n,
  pct,
  platformColor,
  SeriesChart,
  ShareBar,
  slotColor,
  useDarkMode,
  WorldMap,
} from '../../components/charts';
import type { Insight, OverviewResponse, RecentListen } from './types';
import { Card, Flag, LinkButton, mediaThumb } from './parts/common';

const LEVEL_STYLE: Record<Insight['level'], string> = {
  critical: 'bg-kumo-danger-tint text-kumo-danger',
  serious: 'bg-kumo-danger-tint text-kumo-danger',
  warning: 'bg-kumo-warning-tint text-kumo-warning',
  good: 'bg-kumo-success-tint text-kumo-success',
  info: 'bg-kumo-info-tint text-kumo-info',
};

function Insights({ items }: { items: Insight[] }) {
  if (!items.length) return <p className="py-6 text-sm text-kumo-subtle">Nothing unusual right now.</p>;
  return (
    <ul className="space-y-3">
      {items.map((i, k) => (
        <li key={k} className="flex gap-3">
          <span className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${LEVEL_STYLE[i.level]}`} aria-hidden="true">
            {i.icon}
          </span>
          <div className="min-w-0 text-sm">
            <div className="text-kumo-default">{i.text}</div>
            <div className="text-xs text-kumo-subtle">
              {i.meta}
              {i.link && (
                <>
                  {' · '}
                  <Link href={i.link} className="text-kumo-link hover:underline">
                    {i.link_text ?? 'View'}
                  </Link>
                </>
              )}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

function VsCell({ v, vs }: { v: number | null; vs: number | null }) {
  if (v === null) return <span className="text-kumo-subtle" title="Not that old yet">–</span>;
  return (
    <span className="inline-flex items-baseline justify-end gap-1">
      {n(v)}
      {vs !== null && Math.abs(vs) >= 1 && (
        <span className={`text-[11px] ${vs > 0 ? 'text-kumo-success' : 'text-kumo-danger'}`} title={`${vs > 0 ? '+' : ''}${vs}% vs a typical release`}>
          {vs > 0 ? '▲' : '▼'}
          {Math.abs(vs).toFixed(0)}%
        </span>
      )}
    </span>
  );
}

function RecentListens() {
  const [bots, setBots] = useState(false);
  const { data, error, reload, loading } = useApi<{ listens: RecentListen[]; bots_hidden: number }>(`/api/stats/recent?limit=25&show_bots=${bots}`);
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && void reload(), 60_000);
    return () => clearInterval(t);
  }, [reload]);
  return (
    <Card
      pad={false}
      title="Recent listens"
      sub={data ? `Latest requests, refreshed every minute${!bots && data.bots_hidden ? ` · ${data.bots_hidden} bot request${data.bots_hidden === 1 ? '' : 's'} hidden` : ''}` : 'Latest requests'}
      tools={
        <>
          <Switch label="Show bots" checked={bots} onCheckedChange={setBots} size="sm" />
          <button type="button" onClick={() => void reload()} className="text-kumo-subtle hover:text-kumo-default" aria-label="Refresh">
            <ArrowsClockwise size={16} className={loading ? 'animate-spin' : ''} />
          </button>
          <Link href="/admin/stats/downloads" className="text-xs text-kumo-link hover:underline">
            Download log →
          </Link>
        </>
      }
    >
      {error && <div className="p-4"><ErrorState error={error} retry={reload} /></div>}
      {!data && !error && <div className="px-5"><Loading /></div>}
      {data && data.listens.length === 0 && <p className="p-8 text-center text-sm text-kumo-subtle">No listens yet.</p>}
      {data && data.listens.length > 0 && (
        <div className="overflow-x-auto">
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>When</Table.Head>
                <Table.Head>Episode</Table.Head>
                <Table.Head>App</Table.Head>
                <Table.Head>Where</Table.Head>
                <Table.Head>Listener</Table.Head>
                <Table.Head className="text-right">Counted</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {data.listens.map((l, i) => (
                <Table.Row key={`${l.timestamp}-${i}`}>
                  <Table.Cell className="whitespace-nowrap text-kumo-subtle" title={l.timestamp}>{ago(l.timestamp)}</Table.Cell>
                  <Table.Cell className="max-w-[16rem]">
                    {l.episode_slug ? (
                      <Link href={`/admin/stats/episodes/${encodeURIComponent(l.episode_slug)}`} className="block truncate hover:underline" title={l.episode}>{l.episode}</Link>
                    ) : (
                      <span className="text-kumo-subtle">Not an episode</span>
                    )}
                  </Table.Cell>
                  <Table.Cell className="max-w-[12rem]">
                    <span className="block truncate" title={l.user_agent}>{l.platform}</span>
                    <span className="block truncate text-xs text-kumo-subtle">{[l.device, l.device_name].filter((x) => x && x !== 'unknown' && x !== 'Unknown').join(' · ')}</span>
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap">
                    <span className="flex items-center gap-1.5">
                      <Flag flag={l.country_flag === '🌍' ? '' : l.country_flag} code={l.country_code} />
                      <span className="max-w-[10rem] truncate">{l.city || l.country}</span>
                    </span>
                  </Table.Cell>
                  <Table.Cell className="font-mono text-xs text-kumo-subtle">{l.listener_id}</Table.Cell>
                  <Table.Cell className="text-right">
                    {l.download_type === 'listen' ? <Badge variant="success">Listen</Badge> : l.download_type === 'bot' ? <Badge variant="warning">Bot</Badge> : <Badge variant="neutral">Repeat</Badge>}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </div>
      )}
    </Card>
  );
}

export default function Dashboard() {
  const { session } = useSession();
  const dark = useDarkMode();
  const c = chartColors(dark);
  const { data: o, error, reload } = useApi<OverviewResponse>('/api/stats/overview');
  const ext = useApi<{ op3_url: string | null; podstats_url: string | null }>('/api/stats/external');
  const canEdit = can(session.user, 'editor');

  if (error && !o) return <ErrorState error={error} retry={reload} />;
  if (!o) return <Loading label="Loading your show's numbers…" />;

  const k = o.kpis;
  const artwork = mediaThumb(o.artwork_key);
  const t = o.trend;
  const markers = t.releases.flatMap((r) => {
    const i = t.labels.indexOf(r.date);
    return i >= 0 ? [{ index: i, label: r.title }] : [];
  });
  const L = o.latest;
  const unitWord = L?.unit === 'hour' ? 'hours' : 'days';
  const st = L?.stats;
  const rankNote = (w: 'day_1' | 'day_7' | 'day_30') => (st?.[`rank_${w}`] ? `#${st[`rank_${w}`]} of ${st[`of_${w}`]}` : 'too early');
  const empty = k.all_time === 0;

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          {artwork && <img src={artwork} alt="" className="size-14 shrink-0 rounded-lg object-cover" onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')} />}
          <div className="min-w-0">
            <h1 className="truncate text-2xl font-semibold text-kumo-default">{o.podcast_title || 'Dashboard'}</h1>
            <p className="text-sm text-kumo-subtle">
              {k.episodes_live} episode{k.episodes_live === 1 ? '' : 's'} live
              {o.scheduled && <> · next release {dayLong(o.scheduled.published_at.slice(0, 10))}</>}
              {o.drafts > 0 && <> · {o.drafts} draft{o.drafts === 1 ? '' : 's'}</>}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <LinkButton href="/admin/stats" icon={<ChartLine size={16} />}>
            Explore analytics
          </LinkButton>
          {canEdit && (
            <LinkButton href="/admin/episodes/new" icon={<Plus size={16} />} primary>
              New episode
            </LinkButton>
          )}
        </div>
      </header>

      {empty && (
        <div className="rounded-xl border border-kumo-line bg-kumo-base">
          <Empty
            icon={<ChartLine size={48} className="text-kumo-inactive" />}
            title="No downloads yet"
            description="Numbers appear here as soon as someone plays an episode. Downloads are counted once per listener and app per episode per day, with bots removed."
          />
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Headline */}
        <Card className="lg:col-span-8" title="Downloads" sub="Last 30 days, compared with the 30 before" tools={<Link href="/admin/stats?range=90d" className="text-xs text-kumo-link hover:underline">Explore →</Link>}>
          <div className="mb-4 space-y-4">
            <Kpi size="lg" label="Last 30 days" value={n(k.last_30)} change={k.last_30_change} changeSuffix=" vs previous 30" />
            <div className="grid grid-cols-2 gap-4 border-t border-kumo-line pt-4 sm:grid-cols-3 md:grid-cols-5">
              <Kpi size="sm" label="Last 7 days" value={n(k.last_7)} change={k.last_7_change} />
              <Kpi size="sm" label="Per day" value={k.per_day_30.toLocaleString('en-GB')} note="30-day average" />
              <Kpi size="sm" label="Listeners" value={n(k.listeners_30)} change={k.listeners_30_change} />
              <Kpi size="sm" label="Back catalogue" value={pct(k.back_catalogue_share_30)} note="of 30-day total" />
              <Kpi size="sm" label="All time" value={compact(k.all_time)} note={`since ${day(k.since, true)}`} />
            </div>
          </div>
          <SeriesChart
            height={240}
            ariaLabel="Daily downloads over the last 90 days with a 7-day average"
            labels={t.labels}
            series={[
              { name: 'Daily downloads', type: 'bar', data: t.downloads, color: c.accentSoft },
              { name: '7-day average', type: 'line', data: t.average, color: c.accent, width: 2.5, smooth: true },
            ]}
            markers={markers}
            xLabel={(l) => day(l)}
            tooltipTitle={(i) => dayLong(t.labels[i])}
            tooltipFoot={() => ['Click to explain this day']}
            onClick={(i) => navigate(`/admin/stats?start=${t.labels[i]}&end=${t.labels[i]}`)}
          />
          <Legend
            items={[
              { label: 'Daily downloads', color: c.accentSoft },
              { label: '7-day average', color: c.accent, kind: 'line' },
              ...(markers.length ? [{ label: 'Episode release', color: c.marker, kind: 'dashed' as const }] : []),
            ]}
          />
        </Card>
        <Card className="lg:col-span-4" title="Worth knowing">
          <Insights items={o.insights} />
        </Card>

        {/* Latest episode */}
        {L && (
          <Card
            className="lg:col-span-7"
            title="Latest episode"
            sub={`Cumulative downloads by ${unitWord} since release, against the previous ${L.benchmark_size} releases`}
          >
            <div className="mb-3 flex items-center gap-3">
              {mediaThumb(L.artwork_key) && <img src={mediaThumb(L.artwork_key)!} alt="" className="size-12 shrink-0 rounded-md object-cover" onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')} />}
              <div className="min-w-0">
                <Link href={`/admin/stats/episodes/${encodeURIComponent(L.slug)}`} className="block truncate font-medium text-kumo-default hover:underline">
                  {L.title}
                </Link>
                <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-kumo-subtle">
                  <span>Released {dayLong(L.published_at)}</span>
                  {L.status?.vs_typical_percent !== null && L.status && <Delta value={L.status.vs_typical_percent} suffix={` vs typical after ${L.status.at} ${unitWord}`} />}
                </div>
              </div>
            </div>
            <SeriesChart
              height={220}
              ariaLabel="Latest episode's downloads since release against a typical launch"
              labels={L.episode.map((_, i) => String(i))}
              series={[
                { name: 'This episode', type: 'line', data: L.episode, color: c.accent, width: 2.5 },
                ...(L.benchmark ? [{ name: 'Typical (median)', type: 'line' as const, data: L.benchmark.median, color: c.compare, dashed: true }] : []),
              ]}
              band={L.benchmark ? { name: 'Middle half of releases', lower: L.benchmark.p25, upper: L.benchmark.p75, color: c.band } : undefined}
              xInterval={L.unit === 'hour' ? 23 : 4}
              xLabel={(_, i) => (i === 0 ? 'Release' : L.unit === 'hour' ? (i % 24 === 0 ? `Day ${i / 24}` : '') : i % 5 === 0 ? `Day ${i}` : '')}
              tooltipTitle={(i) => `${i} ${unitWord} after release`}
              tooltipFoot={(i) => (L.benchmark && L.benchmark.p25[i] !== null ? [`Middle half of releases: ${n(L.benchmark.p25[i])}–${n(L.benchmark.p75[i])}`] : [])}
            />
            <Legend
              items={[
                { label: 'This episode', color: c.accent, kind: 'line' },
                { label: 'Typical (median)', color: c.compare, kind: 'dashed' },
                { label: 'Middle half of releases', color: c.compare, kind: 'band' },
              ]}
            />
            <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
              <Kpi size="sm" label="First 24 hours" value={n(st?.day_1)} note={rankNote('day_1')} />
              <Kpi size="sm" label="First 7 days" value={n(st?.day_7)} note={rankNote('day_7')} />
              <Kpi size="sm" label="First 30 days" value={n(st?.day_30)} note={rankNote('day_30')} />
              <Kpi size="sm" label="Total so far" value={n(st?.total)} note={st?.youtube ? `${n(st.youtube)} on YouTube` : undefined} />
            </div>
          </Card>
        )}

        <Card className={L ? 'lg:col-span-5' : 'lg:col-span-12'} pad={false} title="Recent releases" sub="Downloads in the first 1, 7 and 30 days" tools={<Link href="/admin/stats#episodes" className="text-xs text-kumo-link hover:underline">All episodes →</Link>}>
          {o.recent.length === 0 ? (
            <p className="p-8 text-center text-sm text-kumo-subtle">No published episodes yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Episode</Table.Head>
                    <Table.Head className="whitespace-nowrap text-right">Day 1</Table.Head>
                    <Table.Head className="whitespace-nowrap text-right">Day 7</Table.Head>
                    <Table.Head className="whitespace-nowrap text-right">Day 30</Table.Head>
                    <Table.Head className="whitespace-nowrap text-right">Total</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {o.recent.map((r) => (
                    <Table.Row key={r.id}>
                      <Table.Cell className="max-w-[11rem]">
                        <Link href={`/admin/stats/episodes/${encodeURIComponent(r.slug)}`} className="block truncate hover:underline" title={r.title}>{r.title}</Link>
                      </Table.Cell>
                      <Table.Cell className="whitespace-nowrap text-right tabular-nums"><VsCell v={r.day_1} vs={r.day_1_vs_median} /></Table.Cell>
                      <Table.Cell className="whitespace-nowrap text-right tabular-nums"><VsCell v={r.day_7} vs={r.day_7_vs_median} /></Table.Cell>
                      <Table.Cell className="whitespace-nowrap text-right tabular-nums"><VsCell v={r.day_30} vs={r.day_30_vs_median} /></Table.Cell>
                      <Table.Cell className="text-right font-medium tabular-nums">{n(r.total)}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
              <p className="px-4 py-3 text-xs text-kumo-subtle sm:px-5">
                Arrows compare with a typical release (median of the 20 before): day 1 {n(o.medians.day_1)}, day 7 {n(o.medians.day_7)}, day 30 {n(o.medians.day_30)}.
              </p>
            </div>
          )}
        </Card>

        {/* Audience */}
        <Card className="lg:col-span-4" title="Top episodes this week" sub={`Last 7 days · ${pct(o.top_week_back_share)} from episodes over a month old`}>
          <BarList
            items={o.top_week.map((r) => ({
              key: r.key,
              label: r.label,
              value: r.downloads,
              title: r.label,
              tag: r.back_catalogue ? undefined : <Badge variant="info">New</Badge>,
            }))}
            showShare={false}
            onSelect={(i) => {
              const row = o.top_week.find((r) => r.key === i.key);
              if (row?.slug) navigate(`/admin/stats/episodes/${encodeURIComponent(row.slug)}`);
            }}
          />
        </Card>
        <Card className="lg:col-span-4" title="Where people listen" sub="Last 30 days, change vs the 30 before">
          <ShareBar
            segments={o.platforms.map((p) => ({ key: p.key, label: p.label, value: p.downloads, change: p.change, color: p.key === 'other_apps' ? slotColor(0, dark) : platformColor(p.key, dark) }))}
            onSelect={(key) => key !== 'other_apps' && navigate(`/admin/stats?range=30d&platform=${encodeURIComponent(key)}`)}
          />
        </Card>
        <Card className="lg:col-span-4" title="Top countries" sub="Last 30 days">
          <WorldMap rows={o.countries.map((r) => ({ code: String(r.key), label: r.label, value: r.downloads }))} onSelect={(code) => navigate(`/admin/stats?range=30d&country=${code}`)} />
          <div className="mt-3">
            <BarList
              items={o.countries.slice(0, 7).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share, icon: <Flag flag={r.flag} code={String(r.key)} /> }))}
              onSelect={(i) => i.key !== '??' && navigate(`/admin/stats?range=30d&country=${i.key}`)}
            />
          </div>
        </Card>

        <div className="lg:col-span-12">
          <RecentListens />
        </div>
      </div>

      {(ext.data?.op3_url || ext.data?.podstats_url) && (
        <p className="text-xs text-kumo-subtle">
          External stats:{' '}
          {ext.data.op3_url && (
            <a href={ext.data.op3_url} target="_blank" rel="noopener noreferrer" className="text-kumo-link hover:underline">
              OP3
            </a>
          )}
          {ext.data.op3_url && ext.data.podstats_url && ' · '}
          {ext.data.podstats_url && (
            <a href={ext.data.podstats_url} target="_blank" rel="noopener noreferrer" className="text-kumo-link hover:underline">
              PodStats
            </a>
          )}
        </p>
      )}
      <p className="text-xs text-kumo-subtle">
        Unique downloads (one per listener and app per episode per day, bots removed), including YouTube views ({pct(k.youtube_share_30)} of the last 30 days). Days are in {o.timezone}.
      </p>
    </div>
  );
}
