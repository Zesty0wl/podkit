/** "Why was this day different?": the day against the median of the 14 days before it. */
import { Button } from '@cloudflare/kumo/components/button';
import { XIcon } from '../../../components/icons';
import { useApi } from '../../../lib/hooks';
import { Link } from '../../../lib/router';
import { chartColors, dayLong, Legend, n, SeriesChart, useDarkMode } from '../../../components/charts';
import { Loading, ErrorState } from '../../../components/ui';
import type { ExplainResponse } from '../types';
import { Card } from './common';

const DIMS: [string, string][] = [
  ['episode', 'Episodes'],
  ['platform', 'Apps'],
  ['country', 'Countries'],
  ['device_type', 'Device types'],
  ['referrer', 'Referrers'],
];

export function ExplainPanel({ date, query, onClose }: { date: string; query: string; onClose?: () => void }) {
  const dark = useDarkMode();
  const c = chartColors(dark);
  const { data, error, loading, reload } = useApi<ExplainResponse>(`/api/stats/explain?${query}${query ? '&' : ''}date=${date}`);
  const ratio = data?.ratio;
  return (
    <Card
      title={`What drove ${dayLong(date)}`}
      sub={data ? `Each figure against its median over the ${data.baseline_days} days before` : 'Comparing with the previous fortnight'}
      tools={onClose && <Button variant="ghost" shape="square" icon={<XIcon size={16} />} aria-label="Close explanation" title="Close" onClick={onClose} />}
      className="mt-6"
    >
      {error && <ErrorState error={error} retry={reload} />}
      {!data && loading && <Loading label="Comparing with the previous fortnight…" />}
      {data && (
        <div className="flex flex-col gap-6">
          <p className="max-w-3xl text-base text-kumo-default">
            <span className="font-semibold text-kumo-strong tabular-nums">{n(data.downloads)}</span> downloads against a typical{' '}
            <span className="font-semibold text-kumo-strong tabular-nums">{n(data.typical)}</span>
            {ratio ? (
              <span className={ratio >= 1 ? 'text-kumo-success' : 'text-kumo-danger'}>
                {' '}
                ({ratio.toFixed(1)}× a typical day, {data.excess >= 0 ? '+' : '−'}
                {n(Math.abs(data.excess))})
              </span>
            ) : null}
            .
            {data.releases.length > 0 && <span className="text-kumo-subtle"> Released around then: {data.releases.map((r) => r.title).join('; ')}.</span>}
          </p>
          <div>
            <h3 className="mb-2 text-sm font-medium text-kumo-strong">By hour</h3>
            <SeriesChart
              height={180}
              ariaLabel={`Downloads by hour on ${dayLong(date)} compared with a typical day`}
              labels={data.hourly.map((h) => `${String(h.hour).padStart(2, '0')}:00`)}
              xInterval={2}
              series={[
                { name: 'This day', type: 'bar', data: data.hourly.map((h) => h.downloads), color: c.accent },
                { name: 'Typical day', type: 'line', data: data.hourly.map((h) => h.typical), color: c.compare, dashed: true },
              ]}
            />
            <Legend
              items={[
                { label: 'This day', color: c.accent },
                { label: 'Typical day', color: c.compare, kind: 'dashed' },
              ]}
            />
          </div>
          <div className="grid grid-cols-1 gap-x-10 gap-y-8 md:grid-cols-2">
            {DIMS.map(([dim, title]) => {
              const rows = data.dimensions[dim] ?? [];
              return (
                <div key={dim} className="min-w-0">
                  <h3 className="mb-1 text-sm font-medium text-kumo-strong">{title}</h3>
                  {rows.length === 0 ? (
                    <p className="text-sm text-kumo-subtle">Nothing recorded.</p>
                  ) : (
                    <table className="w-full table-fixed text-sm">
                      <thead>
                        <tr className="text-left text-kumo-subtle">
                          <th className="py-1.5 font-normal">
                            <span className="sr-only">Value</span>
                          </th>
                          <th className="w-12 py-1.5 text-right font-normal">Day</th>
                          <th className="w-16 py-1.5 text-right font-normal">Typical</th>
                          <th className="w-16 py-1.5 text-right font-normal">Change</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((r) => (
                          <tr key={String(r.key)} className="border-t border-kumo-line">
                            <td className="max-w-0 truncate py-2 pr-2 text-kumo-default" title={r.label}>
                              {dim === 'episode' && r.slug ? (
                                <Link href={`/admin/stats/episodes/${encodeURIComponent(r.slug)}`} className="hover:underline">
                                  {r.label}
                                </Link>
                              ) : (
                                r.label || '–'
                              )}
                            </td>
                            <td className="py-2 text-right tabular-nums">{n(r.downloads)}</td>
                            <td className="py-2 text-right text-kumo-subtle tabular-nums">{n(r.typical)}</td>
                            <td className={`py-2 text-right tabular-nums ${r.excess > 0 ? 'text-kumo-success' : r.excess < 0 ? 'text-kumo-danger' : 'text-kumo-subtle'}`}>
                              {r.excess > 0 ? '+' : r.excess < 0 ? '−' : ''}
                              {n(Math.abs(r.excess))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </Card>
  );
}
