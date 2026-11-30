/** Collapsible diagnostics: how requests were counted (pipeline) and the bot/scraper check (forensics). */
import { useState, type ReactNode } from 'react';
import { ChevronRightIcon } from '../../../components/icons';
import { useApi } from '../../../lib/hooks';
import { Link } from '../../../lib/router';
import { BarList, categorical, day, dayLong, Legend, n, SeriesChart, useDarkMode } from '../../../components/charts';
import { ErrorState, Loading } from '../../../components/ui';
import type { ForensicsResponse, PipelineResponse } from '../types';
import { Card, CATEGORY_LABELS, T } from './common';

/** A row that opens to show more (like a disclosure group in System Settings). Content loads on first open. */
function Disclosure({ title, sub, children }: { title: string; sub: string; children: (open: boolean) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="group border-t border-kumo-line first:border-t-0" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="flex cursor-pointer list-none items-center gap-3 px-5 py-4 transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:ring-inset sm:px-6 [&::-webkit-details-marker]:hidden">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-base font-medium text-kumo-strong">{title}</span>
          <span className="text-sm text-kumo-subtle">{sub}</span>
        </span>
        <ChevronRightIcon size={16} className="shrink-0 text-kumo-subtle transition-transform group-open:rotate-90" aria-hidden="true" />
      </summary>
      <div className="px-5 pt-1 pb-6 sm:px-6">{open ? children(open) : null}</div>
    </details>
  );
}

const CATS = ['listen', 'duplicate', 'bot', 'metadata', 'filtered'] as const;

function Pipeline() {
  const dark = useDarkMode();
  const { data, error, loading, reload } = useApi<PipelineResponse>('/api/stats/pipeline');
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return loading ? <Loading /> : null;
  const series = CATS.map((cat, i) => ({ name: CATEGORY_LABELS[cat], type: 'bar' as const, stack: 'c', data: data.days.map((d) => d[cat] ?? 0), color: categorical(i, dark) })).filter((s) => s.data.some((v) => v));
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
      <div className="min-w-0 lg:col-span-2">
        <h3 className="mb-2 text-sm font-medium text-kumo-strong">Requests to episode files per day</h3>
        <SeriesChart height={220} ariaLabel="Requests per day by how they were counted" labels={data.days.map((d) => d.date)} xLabel={(l) => day(l)} tooltipTitle={(i) => dayLong(data.days[i].date)} series={series} />
        <Legend items={series.map((s) => ({ label: s.name, color: s.color, value: n(s.data.reduce((a, b) => a + (b ?? 0), 0)) }))} />
        <p className="mt-4 text-sm text-kumo-subtle">
          A request counts as a listen once per episode, IP address and app per day. Repeats are duplicates; bots (OPAWG's and PodKit's lists, updated daily), 2-byte probes and excluded IPs are recorded but never counted.{' '}
          <Link href="/admin/stats/downloads" className="font-medium text-kumo-link hover:underline">Open the download log</Link>
          {' · '}
          <Link href="/admin/apps-and-bots" className="font-medium text-kumo-link hover:underline">Apps and bots</Link>
        </p>
      </div>
      <div className="min-w-0">
        <h3 className="mb-2 text-sm font-medium text-kumo-strong">Most common bots</h3>
        <BarList items={data.top_bots.map((b) => ({ key: b.label, label: b.label, value: b.count }))} showShare={false} empty="No bots in the last 7 days." />
      </div>
    </div>
  );
}

function Forensics() {
  const { data, error, loading, reload } = useApi<ForensicsResponse>('/api/stats/forensics');
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return loading ? <Loading label="Scanning the last 60 days…" /> : null;
  const s = data.summary;
  const suspectShare = s.downloads_30 ? Math.round((s.suspect_30 / s.downloads_30) * 100) : 0;
  return (
    <div className="flex flex-col gap-8 text-sm">
      <p className="max-w-3xl text-base text-kumo-default">
        In the last 30 days, <span className="font-semibold text-kumo-strong tabular-nums">{n(s.suspect_30)}</span> of {n(s.downloads_30)} counted downloads ({suspectShare}%) came from listeners that fetched 10 or more episodes, or 15 or more files, in a single day (the 30 days before: {n(s.suspect_prev_30)}).{' '}
        {data.listener_baseline && <>A typical listener makes {data.listener_baseline.median} download a day; the busiest 1% make {data.listener_baseline.p99} or more.</>}
      </p>
      {data.anomalies.length > 0 && (
        <div>
          <h3 className="mb-1 text-sm font-medium text-kumo-strong">Spikes and dips in the last 45 days</h3>
          <ul className="divide-y divide-kumo-line">
            {data.anomalies.map((a) => (
              <li key={a.date} className="flex flex-col gap-0.5 py-3">
                <div className="font-medium text-kumo-default">
                  <Link href={`/admin/stats?start=${a.date}&end=${a.date}`} className="text-kumo-link hover:underline">{dayLong(a.date)}</Link>: {a.kind === 'spike' ? 'spike' : 'dip'}, {n(a.downloads)} downloads vs a typical {n(a.typical)}
                </div>
                <div className="text-sm text-kumo-subtle">
                  {n(a.listeners)} listeners, {a.per_listener} downloads per listener, {a.distinct_episodes} episodes, back catalogue {a.back_catalogue_share}%
                  {a.sweeper_listeners ? `; ${a.sweeper_listeners} listener${a.sweeper_listeners === 1 ? '' : 's'} fetched 10+ episodes (${n(a.sweeper_downloads)} downloads)` : ''}
                  {a.releases.length ? `; released: ${a.releases.join(', ')}` : ''}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <h3 className="mb-2 text-sm font-medium text-kumo-strong">Listeners that don't behave like real ones, last 60 days</h3>
        {data.listener_scan.length === 0 ? (
          <p className="text-kumo-subtle">None found.</p>
        ) : (
          <div className="-mx-5 overflow-x-auto sm:-mx-6">
            <table className={T.table}>
              <thead>
                <tr>
                  <th className={T.th}>Listener</th>
                  <th className={T.thNum}>Counted</th>
                  <th className={T.thNum}>Busiest day</th>
                  <th className={T.thNum}>Days</th>
                  <th className={T.th}>User agent</th>
                  <th className={T.thNum}>Whole files</th>
                </tr>
              </thead>
              <tbody>
                {data.listener_scan.map((r) => (
                  <tr key={r.listener} className={T.tr}>
                    <td className={`${T.td} font-mono text-xs whitespace-nowrap`}>
                      <Link href={`/admin/stats/downloads?listener=${encodeURIComponent(r.listener)}`} className="text-kumo-link hover:underline">{r.listener}</Link> <span className="text-kumo-subtle">{r.country}</span>
                    </td>
                    <td className={T.tdNum}>{n(r.total)}</td>
                    <td className={T.tdNum} title={r.peak_window ? `${r.peak_window.date} ${r.peak_window.first}–${r.peak_window.last}` : undefined}>
                      {n(r.peak_day_downloads)} files, {r.peak_day_episodes} episodes
                    </td>
                    <td className={T.tdNum}>{r.active_days}</td>
                    <td className={`${T.td} max-w-[18rem] truncate`} title={r.user_agent}>
                      {r.platform} · <span className="text-kumo-subtle">{r.user_agent}</span>
                    </td>
                    <td className={T.tdNum}>{r.whole_file_share}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {data.networks.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-medium text-kumo-strong">Networks with automated-looking traffic</h3>
          <ul className="flex flex-col gap-2">
            {data.networks.map((x) => (
              <li key={x.net}>
                <span className="font-mono text-xs">{x.net}</span> <span className="text-kumo-subtle">({x.countries})</span>: {n(x.downloads)} downloads from {n(x.listeners)} listeners, {x.episodes} episodes. <span className="text-kumo-subtle">{x.reasons.join('; ')}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {data.outdated_browsers.downloads > 0 && (
        <p className="text-kumo-subtle">
          Outdated browsers (Chrome or Firefox older than version 100, common in scrapers): {n(data.outdated_browsers.downloads)} downloads from {n(data.outdated_browsers.listeners)} listeners.
        </p>
      )}
      <p className="text-sm text-kumo-subtle">
        A listener is one IP address and app. To stop counting a source, add its IP address or range to the excluded IPs in show settings; an admin can look up the address of a request from the last 24 hours in the download log. Flagged traffic is still counted until you do.{' '}
        <a href="/api/stats/forensics?format=markdown" className="font-medium text-kumo-link hover:underline" target="_blank" rel="noopener">Download as Markdown</a>
      </p>
    </div>
  );
}

export function DiagnosticsPanels() {
  return (
    <Card pad={false} className="overflow-hidden">
      <Disclosure title="How requests were counted" sub="Listens, repeats, bots, probes and excluded IPs over the last 7 days">
        {() => <Pipeline />}
      </Disclosure>
      <Disclosure title="Bot and scraper check" sub="Sources that don't behave like listeners, and what drove recent spikes">
        {() => <Forensics />}
      </Disclosure>
    </Card>
  );
}
