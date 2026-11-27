import type { ReactNode } from 'react';
import { Delta } from './Kpi';

export interface ShareSegment {
  key: string;
  label: string;
  value: number;
  color: string;
  change?: number | null;
}

/** One stacked bar of shares plus a legend list (label, value, share, optional change). */
export function ShareBar({ segments, legend = true, onSelect, footer }: { segments: ShareSegment[]; legend?: boolean; onSelect?: (key: string) => void; footer?: ReactNode }) {
  const total = segments.reduce((a, s) => a + s.value, 0) || 1;
  const visible = segments.filter((s) => s.value > 0);
  return (
    <div>
      <div className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full" role="img" aria-label={visible.map((s) => `${s.label} ${Math.round((s.value / total) * 100)}%`).join(', ')}>
        {visible.map((s) => (
          <span key={s.key} className="h-full" style={{ width: `${(s.value / total) * 100}%`, background: s.color }} title={`${s.label}: ${s.value.toLocaleString('en-GB')}`} />
        ))}
      </div>
      {legend && (
        <ul className="-mx-2 mt-3 flex flex-col">
          {segments.map((s) => {
            const row = (
              <>
                <span className="size-2 shrink-0 rounded-full" style={{ background: s.color }} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{s.label}</span>
                <span className="font-medium text-kumo-strong tabular-nums">{s.value.toLocaleString('en-GB')}</span>
                <span className="w-12 text-right text-kumo-subtle tabular-nums">{((s.value / total) * 100).toFixed(1)}%</span>
                {s.change !== undefined && <Delta value={s.change} suffix="" className="w-14 text-right" />}
              </>
            );
            const cls = 'flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm text-kumo-default';
            return (
              <li key={s.key}>
                {onSelect ? (
                  <button type="button" className={`${cls} transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus`} onClick={() => onSelect(s.key)}>
                    {row}
                  </button>
                ) : (
                  <div className={cls}>{row}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {footer}
    </div>
  );
}
