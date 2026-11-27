/** /admin: how the show is doing at a glance. */
import { useEffect, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Empty } from '@cloudflare/kumo/components/empty';
import { Switch } from '@cloudflare/kumo/components/switch';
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
import { Artwork, Card, LinkButton, mediaThumb, place, Subhead, T, ToolLink } from './parts/common';

const LEVEL: Record<Insight['level'], { dot: string; label: string }> = {
  critical: { dot: 'bg-kumo-danger', label: 'Needs attention' },
  serious: { dot: 'bg-kumo-danger', label: 'Needs attention' },
  warning: { dot: 'bg-kumo-warning', label: 'Worth a look' },
  good: { dot: 'bg-kumo-success', label: 'Good news' },
  info: { dot: 'border-[1.5px] border-current text-kumo-subtle', label: 'For information' },
};

function Insights({ items }: { items: Insight[] }) {
  if (!items.length) return <p className="text-sm text-kumo-subtle">Nothing unusual right now. Spikes, dips and standout releases show up here.</p>;
  return (
    <ul className="-my-3 divide-y divide-kumo-line">
      {items.map((i, k) => (
        <li key={k} className="flex gap-3 py-3">
          <span className={`mt-[7px] size-2 shrink-0 rounded-full ${LEVEL[i.level].dot}`} title={LEVEL[i.level].label} aria-hidden="true" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="sr-only">{LEVEL[i.level].label}: </span>
            <p className="text-sm leading-snug font-medium text-kumo-strong">{i.text}</p>
            {i.meta && <p className="text-sm leading-snug text-kumo-subtle">{i.meta}</p>}
            {i.link && (
              <Link href={i.link} className="mt-0.5 self-start text-sm font-medium text-kumo-link hover:underline">
                {i.link_text ?? 'View'}
              </Link>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** A figure with its change against a typical release, small and to the right. */
function VsCell({ v, vs }: { v: number | null; vs: number | null }) {
  if (v === null) return <span className="text-kumo-subtle" title="Not that old yet">–</span>;
  return (
    <span className="inline-flex items-baseline justify-end gap-1.5">
      <span>{n(v)}</span>
      {vs !== null && Math.abs(vs) >= 1 ? (
        <span className={`w-10 text-left text-xs ${vs > 0 ? 'text-kumo-success' : 'text-kumo-danger'}`} title={`${vs > 0 ? '+' : ''}${vs}% against a typical release`}>
          {vs > 0 ? '+' : '−'}
          {Math.abs(vs).toFixed(0)}%
        </span>
      ) : (
        <span className="w-10" aria-hidden="true" />
      )}
    </span>
  );
}

function RecentListens() {
  const [bots, setBots] = useState(false);
  const { data, error, reload } = useApi<{ listens: RecentListen[]; bots_hidden: number }>(`/api/stats/recent?limit=10&show_bots=${bots}`);
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && void reload(), 60_000);
    return () => clearInterval(t);
  }, [reload]);
  const hidden = data && !bots && data.bots_hidden ? ` ${data.bots_hidden} bot request${data.bots_hidden === 1 ? '' : 's'} hidden.` : '';
  return (
    <Card
      title="Recent listens"
      sub={`The latest requests, updated every minute.${hidden}`}
      tools={
        <>
          <Switch label="Show bots" checked={bots} onCheckedChange={setBots} />
          <ToolLink href="/admin/stats/downloads">Download log</ToolLink>
        </>
      }
    >
      {error && <ErrorState error={error} retry={reload} />}
      {!data && !error && <Loading />}
      {data && data.listens.length === 0 && <p className="text-sm text-kumo-subtle">No listens yet. Requests appear here a few seconds after someone presses play.</p>}
      {data && data.listens.length > 0 && (
        <ul className="-my-3 divide-y divide-kumo-line">
          {data.listens.map((l, i) => {
            const device = [l.device_name, l.device].find((x) => x && x !== 'unknown' && x !== 'Unknown');
            return (
              <li key={`${l.timestamp}-${i}`} className="flex items-center gap-4 py-3">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  {l.episode_slug ? (
                    <Link href={`/admin/stats/episodes/${encodeURIComponent(l.episode_slug)}`} className="truncate font-medium text-kumo-strong hover:underline" title={l.episode}>
                      {l.episode}
                    </Link>
                  ) : (
                    <span className="truncate text-kumo-subtle">Not an episode</span>
                  )}
                  <span className="truncate text-sm text-kumo-subtle" title={l.user_agent}>
                    {[l.platform, device, place(l.city, l.country, l.country_code)].filter(Boolean).join(' · ')}
                  </span>
                </div>
                {l.download_type !== 'listen' && (
                  <span className="shrink-0">
                    {l.download_type === 'bot' ? <Badge variant="warning">Bot</Badge> : <Badge variant="outline">Repeat</Badge>}
                  </span>
                )}
                <span className="w-28 shrink-0 text-right text-sm text-kumo-subtle tabular-nums" title={new Date(l.timestamp).toLocaleString('en-GB')}>
                  {ago(l.timestamp)}
                </span>
              </li>
            );
          })}
        </ul>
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
  const t = o.trend;
  const markers = t.releases.flatMap((r) => {
    const i = t.labels.indexOf(r.date);
    return i >= 0 ? [{ index: i, label: r.title }] : [];
  });
  const L = o.latest;
  const unitWord = L?.unit === 'hour' ? 'hours' : 'days';
  const st = L?.stats;
  const rankNote = (w: 'day_1' | 'day_7' | 'day_30') => (st?.[`rank_${w}`] ? `#${st[`rank_${w}`]} of ${st[`of_${w}`]}` : 'Too early');
  const empty = k.all_time === 0;

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-4">
          <Artwork src={mediaThumb(o.artwork_key)} size="lg" />
          <div className="flex min-w-0 flex-col gap-1">
            <h1 className="truncate text-2xl font-semibold text-kumo-strong sm:text-3xl">{o.podcast_title || 'Dashboard'}</h1>
            <p className="text-base text-kumo-subtle">
              {k.episodes_live} episode{k.episodes_live === 1 ? '' : 's'} live
              {o.scheduled && <> · next release {dayLong(o.scheduled.published_at.slice(0, 10))}</>}
              {o.drafts > 0 && (
                <>
                  {' '}
                  · {o.drafts} draft{o.drafts === 1 ? '' : 's'}
                </>
              )}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <LinkButton href="/admin/stats">Open analytics</LinkButton>
          {canEdit && (
            <LinkButton href="/admin/episodes/new" primary>
              New episode
            </LinkButton>
          )}
        </div>
      </header>

      {empty && (
        <div className="rounded-xl bg-kumo-base ring ring-kumo-line">
          <Empty
            title="No downloads yet"
            description="Numbers appear here as soon as someone plays an episode. Downloads are counted once per listener and app per episode per day, with bots removed."
          />
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Headline */}
        <Card className="lg:col-span-2" title="Downloads" sub="Last 30 days, compared with the 30 days before" tools={<ToolLink href="/admin/stats?range=90d">Explore</ToolLink>}>
          <div className="flex flex-col gap-6">
            <Kpi size="lg" label="Last 30 days" value={n(k.last_30)} change={k.last_30_change} changeSuffix=" vs previous 30 days" />
            <div className="grid grid-cols-2 gap-x-6 gap-y-5 border-y border-kumo-line py-5 sm:grid-cols-3 xl:grid-cols-5">
              <Kpi size="sm" label="Last 7 days" value={n(k.last_7)} change={k.last_7_change} />
              <Kpi size="sm" label="Per day" value={k.per_day_30.toLocaleString('en-GB')} note="30-day average" />
              <Kpi size="sm" label="Listeners" value={n(k.listeners_30)} change={k.listeners_30_change} />
              <Kpi size="sm" label="Back catalogue" value={pct(k.back_catalogue_share_30)} note="of downloads" />
              <Kpi size="sm" label="All time" value={compact(k.all_time)} note={`since ${day(k.since, true)}`} />
            </div>
            <div>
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
                tooltipFoot={() => ['Click to see what drove this day']}
                onClick={(i) => navigate(`/admin/stats?start=${t.labels[i]}&end=${t.labels[i]}`)}
              />
              <Legend
                items={[
                  { label: 'Daily downloads', color: c.accentSoft },
                  { label: '7-day average', color: c.accent, kind: 'line' },
                  ...(markers.length ? [{ label: 'Episode release', color: c.marker, kind: 'dashed' as const }] : []),
                ]}
              />
            </div>
          </div>
        </Card>
        <Card title="Worth knowing">
          <Insights items={o.insights} />
        </Card>
      </div>

      {/* Releases */}
      <Card
        title={L ? 'Latest episode' : 'Recent releases'}
        sub={L ? `Cumulative downloads by ${unitWord} since release, against the previous ${L.benchmark_size} releases` : 'Downloads in the first 1, 7 and 30 days'}
        tools={<ToolLink href="/admin/stats#episodes">All episodes</ToolLink>}
        pad={false}
      >
        {L && (
          <div className="flex flex-col gap-5 px-5 pb-6 sm:px-6">
            <div className="flex min-w-0 items-center gap-4">
              <Artwork src={mediaThumb(L.artwork_key)} />
              <div className="flex min-w-0 flex-col gap-0.5">
                <Link href={`/admin/stats/episodes/${encodeURIComponent(L.slug)}`} className="truncate text-base font-medium text-kumo-strong hover:underline">
                  {L.title}
                </Link>
                <p className="text-sm text-kumo-subtle">
                  Released {dayLong(L.published_at)}
                  {L.status?.vs_typical_percent !== null && L.status && (
                    <>
                      {' · '}
                      <Delta value={L.status.vs_typical_percent} suffix={` against typical after ${L.status.at} ${unitWord}`} />
                    </>
                  )}
                </p>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_13rem] lg:gap-8">
              <div className="min-w-0">
                <SeriesChart
                  height={230}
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
                    ...(L.benchmark
                      ? [
                          { label: 'Typical (median)', color: c.compare, kind: 'dashed' as const },
                          { label: 'Middle half of releases', color: c.compare, kind: 'band' as const },
                        ]
                      : []),
                  ]}
                />
              </div>
              <div className="grid grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-4 lg:grid-cols-1 lg:content-start lg:gap-y-0 lg:divide-y lg:divide-kumo-line">
                {[
                  { label: 'First 24 hours', value: n(st?.day_1), note: rankNote('day_1') },
                  { label: 'First 7 days', value: n(st?.day_7), note: rankNote('day_7') },
                  { label: 'First 30 days', value: n(st?.day_30), note: rankNote('day_30') },
                  { label: 'Total so far', value: n(st?.total), note: st?.youtube ? `${n(st.youtube)} on YouTube` : undefined },
                ].map((x) => (
                  <div key={x.label} className="lg:py-3 lg:first:pt-0">
                    <Kpi size="sm" label={x.label} value={x.value} note={x.note} />
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
        {o.recent.length === 0 ? (
          <p className="px-5 pb-6 text-sm text-kumo-subtle sm:px-6">No published episodes yet. Release one and its first days are tracked here.</p>
        ) : (
          <>
            {L && <h3 className="border-t border-kumo-line px-5 pt-5 pb-1 text-base font-semibold text-kumo-strong sm:px-6">Recent releases</h3>}
            <div className="overflow-x-auto">
              <table className={T.table}>
                <thead>
                  <tr>
                    <th className={T.th}>Episode</th>
                    <th className={`${T.th} hidden md:table-cell`}>Released</th>
                    <th className={T.thNum} title="Downloads in the first 24 hours">
                      Day 1
                    </th>
                    <th className={T.thNum} title="Downloads in the first 7 days">
                      Day 7
                    </th>
                    <th className={T.thNum} title="Downloads in the first 30 days">
                      Day 30
                    </th>
                    <th className={T.thNum}>Total</th>
                  </tr>
                </thead>
                <tbody>
                  {o.recent.map((r) => (
                    <tr key={r.id} className={`${T.tr} transition-colors hover:bg-kumo-tint`}>
                      <td className={`${T.td} max-w-[14rem] sm:max-w-[22rem]`}>
                        <Link href={`/admin/stats/episodes/${encodeURIComponent(r.slug)}`} className="block truncate font-medium text-kumo-strong hover:underline" title={r.title}>
                          {r.title}
                        </Link>
                      </td>
                      <td className={`${T.td} hidden whitespace-nowrap text-kumo-subtle md:table-cell`}>{day(r.published_at)}</td>
                      <td className={T.tdNum}>
                        <VsCell v={r.day_1} vs={r.day_1_vs_median} />
                      </td>
                      <td className={T.tdNum}>
                        <VsCell v={r.day_7} vs={r.day_7_vs_median} />
                      </td>
                      <td className={T.tdNum}>
                        <VsCell v={r.day_30} vs={r.day_30_vs_median} />
                      </td>
                      <td className={`${T.tdNum} font-medium text-kumo-strong`}>{n(r.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="border-t border-kumo-line px-5 py-4 text-sm text-kumo-subtle sm:px-6">
              Percentages compare with a typical release (the median of the 20 before): {n(o.medians.day_1)} on day 1, {n(o.medians.day_7)} by day 7 and {n(o.medians.day_30)} by day 30.
            </p>
          </>
        )}
      </Card>

      {/* Audience */}
      <Card title="Audience" sub="Who listened in the last 30 days. Click a row to explore it.">
        <div className="grid grid-cols-1 gap-x-10 gap-y-8 md:grid-cols-2 xl:grid-cols-3">
          <div className="min-w-0">
            <Subhead note={`Last 7 days · ${pct(o.top_week_back_share)} from episodes over a month old`}>Top episodes this week</Subhead>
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
          </div>
          <div className="min-w-0">
            <Subhead note="Change against the 30 days before">Listening apps</Subhead>
            <ShareBar
              segments={o.platforms.map((p) => ({ key: p.key, label: p.label, value: p.downloads, change: p.change, color: p.key === 'other_apps' ? slotColor(0, dark) : platformColor(p.key, dark) }))}
              onSelect={(key) => key !== 'other_apps' && navigate(`/admin/stats?range=30d&platform=${encodeURIComponent(key)}`)}
            />
          </div>
          <div className="min-w-0 md:col-span-2 xl:col-span-1">
            <Subhead note={`${o.countries.length} countries`}>Countries</Subhead>
            <div className="grid grid-cols-1 gap-x-10 gap-y-3 md:grid-cols-2 xl:grid-cols-1">
              <WorldMap rows={o.countries.map((r) => ({ code: String(r.key), label: r.label, value: r.downloads }))} onSelect={(code) => navigate(`/admin/stats?range=30d&country=${code}`)} />
              <BarList
                items={o.countries.slice(0, 6).map((r) => ({ key: r.key, label: r.label, value: r.downloads, share: r.share }))}
                onSelect={(i) => i.key !== '??' && navigate(`/admin/stats?range=30d&country=${i.key}`)}
              />
            </div>
          </div>
        </div>
      </Card>

      <RecentListens />

      <footer className="flex flex-col gap-1 text-sm text-kumo-subtle">
        <p>
          Unique downloads: one per listener and app per episode per day, with bots removed. Includes YouTube views ({pct(k.youtube_share_30)} of the last 30 days). Days are in {o.timezone}.
        </p>
        {(ext.data?.op3_url || ext.data?.podstats_url) && (
          <p>
            Also measured by{' '}
            {ext.data.op3_url && (
              <a href={ext.data.op3_url} target="_blank" rel="noopener noreferrer" className="text-kumo-link hover:underline">
                OP3
              </a>
            )}
            {ext.data.op3_url && ext.data.podstats_url && ' and '}
            {ext.data.podstats_url && (
              <a href={ext.data.podstats_url} target="_blank" rel="noopener noreferrer" className="text-kumo-link hover:underline">
                PodStats
              </a>
            )}
            .
          </p>
        )}
      </footer>
    </div>
  );
}
