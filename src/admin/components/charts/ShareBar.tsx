import type { ReactNode } from 'react';
import { Delta } from './Kpi';

export interface ShareSegment {
  key: string;
  label: string;
  value: number;
  color: string;
  change?: number | null;
}

/** One stacked bar of shares plus a legend table (label, value, share, optional change). */
export function ShareBar({ segments, legend = true, onSelect, footer }: { segments: ShareSegment[]; legend?: boolean; onSelect?: (key: string) => void; footer?: ReactNode }) {
  const total = segments.reduce((a, s) => a + s.value, 0) || 1;
  const visible = segments.filter((s) => s.value > 0);
  return (
    <div>
      <div className="flex h-3 w-full overflow-hidden rounded-full bg-kumo-tint" role="img" aria-label={visible.map((s) => `${s.label} ${Math.round((s.value / total) * 100)}%`).join(', ')}>
        {visible.map((s) => (
          <span key={s.key} className="h-full first:rounded-l-full last:rounded-r-full" style={{ width: `${(s.value / total) * 100}%`, background: s.color }} title={`${s.label}: ${s.value.toLocaleString('en-GB')}`} />
        ))}
      </div>
      {legend && (
        <table className="mt-3 w-full text-sm">
          <tbody>
            {segments.map((s) => (
              <tr key={s.key} className="border-t border-kumo-line/60 first:border-t-0">
                <td className="py-1.5 pr-2">
                  {onSelect ? (
                    <button type="button" className="flex items-center gap-2 text-left text-kumo-default hover:underline" onClick={() => onSelect(s.key)}>
                      <span className="size-2.5 shrink-0 rounded-sm" style={{ background: s.color }} aria-hidden="true" />
                      {s.label}
                    </button>
                  ) : (
                    <span className="flex items-center gap-2 text-kumo-default">
                      <span className="size-2.5 shrink-0 rounded-sm" style={{ background: s.color }} aria-hidden="true" />
                      {s.label}
                    </span>
                  )}
                </td>
                <td className="py-1.5 text-right font-medium tabular-nums text-kumo-default">{s.value.toLocaleString('en-GB')}</td>
                <td className="w-14 py-1.5 text-right text-xs tabular-nums text-kumo-subtle">{((s.value / total) * 100).toFixed(1)}%</td>
                {s.change !== undefined && (
                  <td className="w-20 py-1.5 text-right">
                    <Delta value={s.change} suffix="" />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {footer}
    </div>
  );
}
