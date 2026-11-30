/**
 * Individual download rows (explorer for short periods, download log). Click a row's chevron for the
 * raw details. Listeners are shown by listener ID for everyone; admins can reveal the IP address of a
 * request from the last 24 hours in its details, and each reveal is recorded in the activity log.
 */
import { Fragment, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { ChevronDownIcon } from '@primer/octicons-react';
import { ChevronRightIcon } from '../../../components/icons';
import { Link } from '../../../lib/router';
import { api, ApiError } from '../../../lib/api';
import { dateTime, timeOfDay } from '../../../components/charts';
import type { RevealIpResponse, StatsEvent } from '../types';
import { CategoryBadge, place, T } from './common';

/** The IP address row of an expanded download: an explicit, audited action, never shown by default. */
function RevealIp({ event }: { event: StatsEvent }) {
  const [state, setState] = useState<{ busy?: boolean; ip?: string; error?: string }>({});
  if (!event.ip_held) return <dd className="text-kumo-subtle">Deleted 24 hours after the request</dd>;
  if (state.ip) {
    return (
      <dd>
        <span className="font-mono text-xs">{state.ip}</span>
        <span className="block text-xs text-kumo-subtle">Recorded in the activity log. Use it only to look into misuse.</span>
      </dd>
    );
  }
  const reveal = async () => {
    setState({ busy: true });
    try {
      const r = await api.post<RevealIpResponse>(`/api/stats/downloads/${event.id}/ip`);
      setState({ ip: r.ip });
    } catch (err) {
      setState({ error: err instanceof ApiError || err instanceof Error ? err.message : String(err) });
    }
  };
  return (
    <dd className="flex flex-col items-start gap-1">
      <Button variant="secondary" size="sm" loading={state.busy} onClick={() => void reveal()} title="Show this request's IP address. Each use is recorded in the activity log.">
        Show IP address
      </Button>
      {state.error ? <span role="alert" className="text-xs text-kumo-danger">{state.error}</span> : <span className="text-xs text-kumo-subtle">Each use is recorded in the activity log.</span>}
    </dd>
  );
}

function mb(range: string): string {
  const m = /^(\d+)-(\d+)\/(\d+)$/.exec(range);
  if (!m) return '';
  const [s, e, t] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const f = (v: number) => (v / 1048576).toFixed(1);
  const len = e + 1 - s;
  if (len < 1048576) return `${len < 1024 ? `${len} bytes` : `${Math.round(len / 1024)} KB`} of ${f(t)} MB`;
  return `${f(s)}–${f(e + 1)} of ${f(t)} MB`;
}

export function EventsTable({
  events,
  timezone,
  showCategory = false,
  showDate = false,
  onListener,
  canRevealIp = false,
}: {
  events: StatsEvent[];
  timezone?: string;
  showCategory?: boolean;
  showDate?: boolean;
  /** Filter by this listener (listener ID) when the listener cell is clicked. */
  onListener?: (listener: string) => void;
  /** Admin signed in to the console: offer "Show IP address" in the details of recent requests. */
  canRevealIp?: boolean;
}) {
  const [open, setOpen] = useState<number | null>(null);
  if (!events.length) return <p className="px-5 pb-6 text-sm text-kumo-subtle sm:px-6">No requests match these filters.</p>;
  const cols = showCategory ? 7 : 6;
  return (
    <div className="overflow-x-auto">
      <table className={T.table}>
        <thead>
          <tr>
            <th className={T.th}>Time</th>
            {showCategory && <th className={T.th}>Counted as</th>}
            <th className={T.th}>Episode</th>
            <th className={T.th}>App</th>
            <th className={T.th}>Where</th>
            <th className={T.th}>Listener</th>
            <th className={`${T.thNum} w-10`}>
              <span className="sr-only">Details</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => {
            const isOpen = open === e.id;
            const yt = e.source === 'youtube';
            const device = [e.device_name, e.device].find((x) => x && x !== 'unknown' && x !== 'Unknown');
            return (
              <Fragment key={e.id}>
                <tr className={`${T.tr} ${isOpen ? 'bg-kumo-tint' : 'hover:bg-kumo-tint/60'}`}>
                  <td className={`${T.td} whitespace-nowrap text-kumo-subtle tabular-nums`} title={yt ? 'YouTube views have no real time of day' : undefined}>
                    {yt ? e.date : showDate ? dateTime(e.time, timezone) : timeOfDay(e.time, timezone)}
                  </td>
                  {showCategory && (
                    <td className={T.td}>
                      <CategoryBadge category={e.category} title={e.bot_name || undefined} />
                    </td>
                  )}
                  <td className={`${T.td} max-w-[16rem]`}>
                    {e.slug ? (
                      <Link href={`/admin/stats/episodes/${encodeURIComponent(e.slug)}`} className="block truncate font-medium text-kumo-strong hover:underline" title={e.episode}>
                        {e.episode}
                      </Link>
                    ) : (
                      <span className="block truncate text-kumo-subtle" title={e.file}>
                        {e.file || 'Not an episode'}
                      </span>
                    )}
                  </td>
                  <td className={`${T.td} max-w-[12rem]`}>
                    <span className="block truncate" title={e.user_agent}>
                      {yt ? `YouTube${e.views > 1 ? ` (${e.views} views)` : ''}` : e.category === 'bot' && e.bot_name ? e.bot_name : e.platform}
                    </span>
                    {!yt && device && <span className="block truncate text-kumo-subtle">{device}</span>}
                  </td>
                  <td className={`${T.td} max-w-[12rem]`}>
                    <span className="block truncate">{place(e.city, e.country_name, e.country)}</span>
                  </td>
                  <td className={`${T.td} font-mono text-xs whitespace-nowrap`}>
                    {yt ? (
                      <span className="text-kumo-subtle">–</span>
                    ) : onListener && e.listener ? (
                      <button type="button" className="text-kumo-link hover:underline" title="Show only this listener's requests" onClick={() => onListener(e.listener)}>
                        {e.listener}
                      </button>
                    ) : (
                      e.listener || <span className="text-kumo-subtle">–</span>
                    )}
                  </td>
                  <td className={`${T.tdNum} py-1`}>
                    <button
                      type="button"
                      className="inline-flex size-8 items-center justify-center rounded-lg text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
                      aria-expanded={isOpen}
                      aria-label={isOpen ? 'Hide details' : 'Show details'}
                      title={isOpen ? 'Hide details' : 'Show details'}
                      onClick={() => setOpen(isOpen ? null : e.id)}
                    >
                      {isOpen ? <ChevronDownIcon size={16} /> : <ChevronRightIcon size={16} />}
                    </button>
                  </td>
                </tr>
                {isOpen && (
                  <tr className="bg-kumo-tint">
                    <td className={`${T.td} pt-0 whitespace-normal`} colSpan={cols}>
                      <div className="w-0 min-w-full">
                        <dl className="grid grid-cols-1 gap-x-6 gap-y-1.5 rounded-lg bg-kumo-base p-4 text-sm ring ring-kumo-line sm:grid-cols-[9rem_minmax(0,1fr)]">
                          <dt className="text-kumo-subtle">Time</dt>
                          <dd className="tabular-nums">
                            {dateTime(e.time, timezone)} <span className="text-kumo-subtle">({e.time})</span>
                          </dd>
                          {!yt && (
                            <>
                              <dt className="text-kumo-subtle">Requested</dt>
                              <dd>{e.complete ? 'The whole file' : mb(e.range) || '–'}</dd>
                            </>
                          )}
                          <dt className="text-kumo-subtle">User agent</dt>
                          <dd className="font-mono text-xs break-all">{e.user_agent || '(none)'}</dd>
                          {e.referrer && (
                            <>
                              <dt className="text-kumo-subtle">Referrer</dt>
                              <dd className="break-all">{e.referrer}</dd>
                            </>
                          )}
                          {!yt && e.listener && (
                            <>
                              <dt className="text-kumo-subtle">Listener</dt>
                              <dd className="font-mono text-xs">{e.listener}</dd>
                            </>
                          )}
                          {!yt && canRevealIp && (
                            <>
                              <dt className="text-kumo-subtle">IP address</dt>
                              <RevealIp event={e} />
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
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
