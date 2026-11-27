/** "Why was this day different?": the day against the median of the 14 days before it. */
import { Button } from '@cloudflare/kumo/components/button';
import { X } from '@phosphor-icons/react';
import { useApi } from '../../../lib/hooks';
import { Link } from '../../../lib/router';
import { chartColors, dayLong, n, SeriesChart, useDarkMode } from '../../../components/charts';
import { Loading, ErrorState } from '../../../components/ui';
import type { ExplainResponse } from '../types';
import { Card } from './common';

const DIMS: [string, string][] = [
  ['episode', 'Episodes'],
  ['platform', 'Platforms'],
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
      title={`Why ${dayLong(date)} looked like this`}
      sub={data ? `Each value against its median over the ${data.baseline_days} days before` : 'Comparing with the previous fortnight'}
      tools={onClose && <Button size="sm" variant="ghost" shape="square" icon={<X />} aria-label="Close explanation" onClick={onClose} />}
      className="mt-4"
    >
      {error && <ErrorState error={error} retry={reload} />}
      {!data && loading && <Loading label="Comparing with the previous fortnight…" />}
      {data && (
        <div className="space-y-5">
          <p className="text-sm text-kumo-default">
            <b className="tabular-nums">{n(data.downloads)}</b> downloads against a typical <b className="tabular-nums">{n(data.typical)}</b>
            {ratio ? (
              <span className={ratio >= 1 ? 'text-kumo-success' : 'text-kumo-danger'}>
                {' '}
                ({ratio.toFixed(1)}× a typical day, {data.excess >= 0 ? '+' : ''}
                {n(data.excess)})
              </span>
            ) : null}
            .
            {data.releases.length > 0 && (
              <span className="text-kumo-subtle"> Released around then: {data.releases.map((r) => r.title).join('; ')}.</span>
            )}
          </p>
          <div>
            <h3 className="mb-1 text-xs font-medium text-kumo-subtle">By hour</h3>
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
          </div>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {DIMS.map(([dim, title]) => {
              const rows = data.dimensions[dim] ?? [];
              return (
                <div key={dim} className="min-w-0">
                  <h3 className="mb-1 text-xs font-medium text-kumo-subtle">{title}</h3>
                  {rows.length === 0 ? (
                    <p className="text-sm text-kumo-subtle">Nothing recorded.</p>
                  ) : (
                    <table className="w-full table-fixed text-sm">
                      <thead>
                        <tr className="text-left text-xs text-kumo-subtle">
                          <th className="py-1 font-normal">Value</th>
                          <th className="w-12 py-1 text-right font-normal">Day</th>
                          <th className="w-16 py-1 text-right font-normal">Typical</th>
                          <th className="w-16 py-1 text-right font-normal">Change</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((r) => (
                          <tr key={String(r.key)} className="border-t border-kumo-line/60">
                            <td className="max-w-0 truncate py-1 pr-2 text-kumo-default" title={r.label}>
                              {r.flag ? `${r.flag} ` : ''}
                              {dim === 'episode' && r.slug ? <Link href={`/admin/stats/episodes/${encodeURIComponent(r.slug)}`} className="hover:underline">{r.label}</Link> : r.label || '–'}
                            </td>
                            <td className="py-1 text-right tabular-nums">{n(r.downloads)}</td>
                            <td className="py-1 text-right tabular-nums text-kumo-subtle">{n(r.typical)}</td>
                            <td className={`py-1 text-right tabular-nums ${r.excess > 0 ? 'text-kumo-success' : r.excess < 0 ? 'text-kumo-danger' : 'text-kumo-subtle'}`}>
                              {r.excess > 0 ? '+' : ''}
                              {n(r.excess)}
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
