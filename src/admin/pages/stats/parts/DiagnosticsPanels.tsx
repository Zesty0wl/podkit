/** Collapsible diagnostics: how requests were counted (pipeline) and the bot/scraper check (forensics). */
import { useState, type ReactNode } from 'react';
import { Table } from '@cloudflare/kumo/components/table';
import { CaretRight } from '@phosphor-icons/react';
import { useApi } from '../../../lib/hooks';
import { Link } from '../../../lib/router';
import { BarList, categorical, day, dayLong, Legend, n, SeriesChart, useDarkMode } from '../../../components/charts';
import { ErrorState, Loading } from '../../../components/ui';
import type { ForensicsResponse, PipelineResponse } from '../types';
import { CATEGORY_LABELS } from './common';

function Disclosure({ title, sub, children }: { title: string; sub: string; children: (open: boolean) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="group rounded-xl border border-kumo-line bg-kumo-base" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus sm:px-5 [&::-webkit-details-marker]:hidden">
        <CaretRight size={14} className="shrink-0 text-kumo-subtle transition-transform group-open:rotate-90" aria-hidden="true" />
        <span>
          <span className="block text-sm font-semibold text-kumo-default">{title}</span>
          <span className="block text-xs text-kumo-subtle">{sub}</span>
        </span>
      </summary>
      <div className="border-t border-kumo-line p-4 sm:p-5">{open ? children(open) : null}</div>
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
        <h3 className="mb-1 text-xs font-medium text-kumo-subtle">Requests to episode files per day</h3>
        <SeriesChart height={220} ariaLabel="Requests per day by how they were counted" labels={data.days.map((d) => d.date)} xLabel={(l) => day(l)} tooltipTitle={(i) => dayLong(data.days[i].date)} series={series} />
        <Legend items={series.map((s) => ({ label: s.name, color: s.color, value: n(s.data.reduce((a, b) => a + (b ?? 0), 0)) }))} />
        <p className="mt-3 text-xs text-kumo-subtle">
          A request counts as a listen once per episode, IP address and app per day. Repeats are duplicates; bots (OPAWG list and known scrapers), 2-byte probes and excluded IPs are recorded but never counted.{' '}
          <Link href="/admin/stats/downloads" className="underline">Open the download log</Link>
        </p>
      </div>
      <div className="min-w-0">
        <h3 className="mb-1 text-xs font-medium text-kumo-subtle">Most common bots</h3>
        <BarList items={data.top_bots.map((b) => ({ key: b.label, label: b.label, value: b.count }))} showShare={false} empty="No bots in the last 7 days" />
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
    <div className="space-y-6 text-sm">
      <p className="text-kumo-default">
        In the last 30 days, <b>{n(s.suspect_30)}</b> of {n(s.downloads_30)} counted downloads ({suspectShare}%) came from IP addresses that fetched 10 or more episodes, or 15 or more files, in a single day (the 30 days before: {n(s.suspect_prev_30)}).{' '}
        {data.listener_baseline && <>A typical listener makes {data.listener_baseline.median} download a day; the busiest 1% make {data.listener_baseline.p99} or more.</>}
      </p>
      {data.anomalies.length > 0 && (
        <div>
          <h3 className="mb-2 text-xs font-medium text-kumo-subtle">Spikes and dips (last 45 days)</h3>
          <ul className="space-y-2">
            {data.anomalies.map((a) => (
              <li key={a.date} className="rounded-lg border border-kumo-line p-3">
                <div className="font-medium text-kumo-default">
                  <Link href={`/admin/stats?start=${a.date}&end=${a.date}`} className="hover:underline">{dayLong(a.date)}</Link>: {a.kind === 'spike' ? 'spike' : 'dip'}, {n(a.downloads)} downloads vs a typical {n(a.typical)}
                </div>
                <div className="text-xs text-kumo-subtle">
                  {a.ips} IPs, {a.per_ip} downloads per IP, {a.distinct_episodes} episodes, back catalogue {a.back_catalogue_share}%
                  {a.sweeper_ips ? `; ${a.sweeper_ips} IP(s) fetched 10+ episodes (${n(a.sweeper_downloads)} downloads)` : ''}
                  {a.releases.length ? `; released: ${a.releases.join(', ')}` : ''}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <h3 className="mb-2 text-xs font-medium text-kumo-subtle">IP addresses that don't behave like listeners (last 60 days)</h3>
        {data.ip_scan.length === 0 ? (
          <p className="text-kumo-subtle">None found.</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Listener</Table.Head>
                  <Table.Head className="text-right">Counted</Table.Head>
                  <Table.Head className="text-right">Busiest day</Table.Head>
                  <Table.Head className="text-right">Days</Table.Head>
                  <Table.Head>Main user agent</Table.Head>
                  <Table.Head className="text-right">Whole files</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {data.ip_scan.map((r) => (
                  <Table.Row key={r.ip}>
                    <Table.Cell className="whitespace-nowrap font-mono text-xs">
                      <Link href={`/admin/stats/downloads?listener=${encodeURIComponent(r.ip)}`} className="hover:underline">{r.ip}</Link> <span className="text-kumo-subtle">{r.country}</span>
                    </Table.Cell>
                    <Table.Cell className="text-right tabular-nums">{n(r.total)}</Table.Cell>
                    <Table.Cell className="whitespace-nowrap text-right tabular-nums" title={r.peak_window ? `${r.peak_window.date} ${r.peak_window.first}–${r.peak_window.last}` : undefined}>
                      {n(r.peak_day_downloads)} files, {r.peak_day_episodes} episodes
                    </Table.Cell>
                    <Table.Cell className="text-right tabular-nums">{r.active_days}</Table.Cell>
                    <Table.Cell className="max-w-[18rem] truncate" title={r.main_user_agent}>
                      {r.platform} · <span className="text-kumo-subtle">{r.main_user_agent}</span>
                      {r.user_agents > 1 && <span className="text-kumo-subtle"> (+{r.user_agents - 1} more)</span>}
                    </Table.Cell>
                    <Table.Cell className="text-right tabular-nums">{r.whole_file_share}%</Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </div>
        )}
      </div>
      {data.networks.length > 0 && (
        <div>
          <h3 className="mb-2 text-xs font-medium text-kumo-subtle">Networks with automated-looking traffic</h3>
          <ul className="space-y-1">
            {data.networks.map((x) => (
              <li key={x.net}>
                <span className="font-mono text-xs">{x.net}</span> <span className="text-kumo-subtle">({x.countries})</span>: {n(x.downloads)} downloads from {x.ips} IPs, {x.episodes} episodes. <span className="text-kumo-subtle">{x.reasons.join('; ')}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {data.outdated_browsers.downloads > 0 && (
        <p className="text-kumo-subtle">
          Outdated browsers (Chrome or Firefox older than version 100, common in scrapers): {n(data.outdated_browsers.downloads)} downloads from {data.outdated_browsers.ips} IPs.
        </p>
      )}
      <p className="text-xs text-kumo-subtle">
        To stop counting a source, add its IP or range to the excluded IPs in show settings. Flagged traffic is still counted until you do.{' '}
        <a href="/api/stats/forensics?format=markdown" className="underline" target="_blank" rel="noopener">Download as Markdown</a>
      </p>
    </div>
  );
}

export function DiagnosticsPanels() {
  return (
    <div className="space-y-3">
      <Disclosure title="How requests were counted" sub="Listens, duplicates, bots, probes and excluded IPs over the last 7 days">
        {() => <Pipeline />}
      </Disclosure>
      <Disclosure title="Bot and scraper check" sub="Sources that don't behave like listeners, and what drove recent spikes">
        {() => <Forensics />}
      </Disclosure>
    </div>
  );
}
