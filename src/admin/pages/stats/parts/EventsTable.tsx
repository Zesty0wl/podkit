/** Individual download rows (explorer for short periods, download log). */
import { Fragment, useState } from 'react';
import { Table } from '@cloudflare/kumo/components/table';
import { CaretDown, CaretRight } from '@phosphor-icons/react';
import { Link } from '../../../lib/router';
import { dateTime, timeOfDay } from '../../../components/charts';
import type { StatsEvent } from '../types';
import { CategoryBadge, Flag } from './common';

function mb(range: string): string {
  const m = /^(\d+)-(\d+)\/(\d+)$/.exec(range);
  if (!m) return '';
  const [s, e, t] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const f = (v: number) => (v / 1048576).toFixed(1);
  return `${f(s)}–${f(e + 1)} of ${f(t)} MB`;
}

export function EventsTable({
  events,
  timezone,
  showCategory = false,
  showDate = false,
  onListener,
}: {
  events: StatsEvent[];
  timezone?: string;
  showCategory?: boolean;
  showDate?: boolean;
  /** Filter by this listener (masked ID) when the listener cell is clicked. */
  onListener?: (listener: string) => void;
}) {
  const [open, setOpen] = useState<number | null>(null);
  if (!events.length) return <p className="py-8 text-center text-sm text-kumo-subtle">Nothing to show.</p>;
  return (
    <div className="overflow-x-auto">
      <Table>
        <Table.Header>
          <Table.Row>
            <Table.Head className="w-6"><span className="sr-only">Details</span></Table.Head>
            <Table.Head className="whitespace-nowrap">Time</Table.Head>
            {showCategory && <Table.Head className="whitespace-nowrap">Counted as</Table.Head>}
            <Table.Head>Episode</Table.Head>
            <Table.Head>App</Table.Head>
            <Table.Head>Where</Table.Head>
            <Table.Head>Listener</Table.Head>
            <Table.Head className="text-right">Requested</Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {events.map((e) => {
            const isOpen = open === e.id;
            const yt = e.source === 'youtube';
            return (
              <Fragment key={e.id}>
                <Table.Row>
                  <Table.Cell>
                    <button type="button" className="text-kumo-subtle hover:text-kumo-default" aria-expanded={isOpen} aria-label={isOpen ? 'Hide details' : 'Show details'} onClick={() => setOpen(isOpen ? null : e.id)}>
                      {isOpen ? <CaretDown size={14} /> : <CaretRight size={14} />}
                    </button>
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap tabular-nums" title={yt ? 'YouTube views have no real time of day' : undefined}>
                    {yt ? e.date : showDate ? dateTime(e.time, timezone) : timeOfDay(e.time, timezone)}
                  </Table.Cell>
                  {showCategory && (
                    <Table.Cell>
                      <CategoryBadge category={e.category} title={e.bot_name || undefined} />
                    </Table.Cell>
                  )}
                  <Table.Cell className="max-w-[16rem]">
                    {e.slug ? (
                      <Link href={`/admin/stats/episodes/${encodeURIComponent(e.slug)}`} className="block truncate hover:underline" title={e.episode}>
                        {e.episode}
                      </Link>
                    ) : (
                      <span className="block truncate text-kumo-subtle" title={e.file}>{e.file || 'Not an episode'}</span>
                    )}
                  </Table.Cell>
                  <Table.Cell className="max-w-[12rem]">
                    <span className="block truncate" title={e.user_agent}>
                      {yt ? `YouTube${e.views > 1 ? ` (${e.views} views)` : ''}` : e.category === 'bot' && e.bot_name ? e.bot_name : e.platform}
                    </span>
                    {!yt && <span className="block truncate text-xs text-kumo-subtle">{[e.device, e.device_name].filter((x) => x && x !== 'unknown' && x !== 'Unknown').join(' · ')}</span>}
                  </Table.Cell>
                  <Table.Cell className="max-w-[12rem] whitespace-nowrap">
                    <span className="flex items-center gap-1.5 truncate">
                      <Flag flag={e.flag} code={e.country} />
                      <span className="truncate">{e.city || e.country_name || 'Unknown'}</span>
                    </span>
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap font-mono text-xs">
                    {yt ? (
                      '–'
                    ) : onListener && e.listener ? (
                      <button type="button" className="hover:underline" title="Show this listener's requests" onClick={() => onListener(e.listener)}>
                        {e.ip || e.listener}
                      </button>
                    ) : (
                      e.ip || e.listener
                    )}
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap text-right text-xs tabular-nums text-kumo-subtle">
                    {yt ? '' : e.complete ? 'Whole file' : mb(e.range)}
                  </Table.Cell>
                </Table.Row>
                {isOpen && (
                  <Table.Row>
                    <Table.Cell />
                    <Table.Cell className="whitespace-normal" colSpan={showCategory ? 7 : 6}>
                      <dl className="grid grid-cols-1 gap-x-6 gap-y-1 py-1 text-xs sm:grid-cols-[8rem_1fr]">
                        <dt className="text-kumo-subtle">Time</dt>
                        <dd>{dateTime(e.time, timezone)} ({e.time})</dd>
                        <dt className="text-kumo-subtle">User agent</dt>
                        <dd className="break-all font-mono">{e.user_agent || '(none)'}</dd>
                        {e.referrer && (
                          <>
                            <dt className="text-kumo-subtle">Referrer</dt>
                            <dd className="break-all">{e.referrer}</dd>
                          </>
                        )}
                        <dt className="text-kumo-subtle">Location</dt>
                        <dd>{[e.city, e.region, e.country_name].filter(Boolean).join(', ') || 'Unknown'}</dd>
                        {e.as_org && (
                          <>
                            <dt className="text-kumo-subtle">Network</dt>
                            <dd>
                              {e.as_org}
                              {e.asn ? ` (AS${e.asn})` : ''}
                            </dd>
                          </>
                        )}
                        {e.range && (
                          <>
                            <dt className="text-kumo-subtle">Bytes</dt>
                            <dd className="tabular-nums">{e.range}</dd>
                          </>
                        )}
                        {e.file && (
                          <>
                            <dt className="text-kumo-subtle">File</dt>
                            <dd className="break-all">{e.file}</dd>
                          </>
                        )}
                        {e.bot_name && (
                          <>
                            <dt className="text-kumo-subtle">Why not counted</dt>
                            <dd>{e.bot_name}</dd>
                          </>
                        )}
                      </dl>
                    </Table.Cell>
                  </Table.Row>
                )}
              </Fragment>
            );
          })}
        </Table.Body>
      </Table>
    </div>
  );
}
