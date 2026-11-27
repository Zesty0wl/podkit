import type { ReactNode } from 'react';

export interface BarListItem {
  key: string | number;
  label: ReactNode;
  value: number;
  /** Percentage of the whole (shown at the end). */
  share?: number;
  /** Small prefix such as a flag. */
  icon?: ReactNode;
  /** Small badge after the label. */
  tag?: ReactNode;
  /** Bar colour (CSS colour); defaults to the accent. */
  color?: string;
  title?: string;
}

/**
 * Ranked list: label, value and share on one line with a thin proportional bar underneath.
 * Rows are buttons when `onSelect` is given (keyboard accessible).
 */
export function BarList({
  items,
  onSelect,
  showShare = true,
  empty = 'No data for this period',
  max,
  valueFormat = (v: number) => v.toLocaleString('en-GB'),
}: {
  items: BarListItem[];
  onSelect?: (item: BarListItem) => void;
  showShare?: boolean;
  empty?: string;
  max?: number;
  valueFormat?: (v: number) => string;
}) {
  if (!items.length) return <p className="py-6 text-center text-sm text-kumo-subtle">{empty}</p>;
  const top = max ?? Math.max(1, ...items.map((i) => i.value));
  return (
    <ul className="space-y-0.5">
      {items.map((item) => {
        const width = Math.max(1, (item.value / top) * 100);
        const inner = (
          <>
            <span className="flex w-full items-center gap-2">
              {item.icon && <span className="shrink-0">{item.icon}</span>}
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.tag && <span className="shrink-0">{item.tag}</span>}
              <span className="shrink-0 font-medium tabular-nums text-kumo-default">{valueFormat(item.value)}</span>
              {showShare && item.share !== undefined && <span className="w-11 shrink-0 text-right text-xs tabular-nums text-kumo-subtle">{item.share.toFixed(1)}%</span>}
            </span>
            <span className="mt-1 block h-1 w-full overflow-hidden rounded-full bg-kumo-tint" aria-hidden="true">
              <span className="block h-full rounded-full bg-kumo-brand" style={{ width: `${width}%`, ...(item.color ? { background: item.color } : {}) }} />
            </span>
          </>
        );
        const cls = 'block w-full rounded-md px-2 py-1.5 text-left text-sm text-kumo-default';
        return (
          <li key={item.key} title={item.title}>
            {onSelect ? (
              <button type="button" className={`${cls} hover:bg-kumo-tint/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus`} onClick={() => onSelect(item)}>
                {inner}
              </button>
            ) : (
              <div className={cls}>{inner}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
