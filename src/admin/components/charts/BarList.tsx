import { useState, type ReactNode } from 'react';

export interface BarListItem {
  key: string | number;
  label: ReactNode;
  value: number;
  /** Percentage of the whole (shown at the end). */
  share?: number;
  /** Secondary text after the label (e.g. a country code). */
  detail?: ReactNode;
  /** Small prefix. Avoid decoration: see DESIGN.md. */
  icon?: ReactNode;
  /** Small badge after the label. */
  tag?: ReactNode;
  /** Bar colour (CSS colour); defaults to the accent. */
  color?: string;
  title?: string;
}

/**
 * Ranked list: label, value and share on one line with a thin proportional bar underneath.
 * Rows are buttons when `onSelect` is given (keyboard accessible). With `limit`, the rest of the
 * list sits behind a "Show all" button.
 */
export function BarList({
  items,
  onSelect,
  showShare = true,
  empty = 'No data for this period.',
  max,
  limit,
  valueFormat = (v: number) => v.toLocaleString('en-GB'),
}: {
  items: BarListItem[];
  onSelect?: (item: BarListItem) => void;
  showShare?: boolean;
  empty?: string;
  max?: number;
  limit?: number;
  valueFormat?: (v: number) => string;
}) {
  const [all, setAll] = useState(false);
  if (!items.length) return <p className="py-4 text-sm text-kumo-subtle">{empty}</p>;
  const top = max ?? Math.max(1, ...items.map((i) => i.value));
  const shown = limit && !all ? items.slice(0, limit) : items;
  return (
    <div>
      <ul className="-mx-2 flex flex-col">
        {shown.map((item) => {
          const width = Math.max(1, (item.value / top) * 100);
          const inner = (
            <>
              <span className="flex w-full items-baseline gap-2">
                {item.icon && <span className="shrink-0 self-center">{item.icon}</span>}
                <span className="min-w-0 flex-1 truncate">
                  {item.label}
                  {item.detail && <span className="ml-1.5 text-kumo-subtle">{item.detail}</span>}
                </span>
                {item.tag && <span className="shrink-0 self-center">{item.tag}</span>}
                <span className="shrink-0 font-medium text-kumo-strong tabular-nums">{valueFormat(item.value)}</span>
                {showShare && item.share !== undefined && <span className="w-12 shrink-0 text-right text-kumo-subtle tabular-nums">{item.share.toFixed(1)}%</span>}
              </span>
              <span className="mt-1.5 block h-1 w-full overflow-hidden rounded-full bg-kumo-tint" aria-hidden="true">
                <span className={`block h-full rounded-full ${item.color ? '' : 'bg-kumo-brand'}`} style={{ width: `${width}%`, ...(item.color ? { background: item.color } : {}) }} />
              </span>
            </>
          );
          const cls = 'block w-full rounded-lg px-2 py-2 text-left text-sm text-kumo-default';
          return (
            <li key={item.key} title={item.title}>
              {onSelect ? (
                <button type="button" className={`${cls} transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus`} onClick={() => onSelect(item)}>
                  {inner}
                </button>
              ) : (
                <div className={cls}>{inner}</div>
              )}
            </li>
          );
        })}
      </ul>
      {limit && items.length > limit && (
        <button type="button" className="mt-2 text-sm font-medium text-kumo-link hover:underline" onClick={() => setAll((a) => !a)}>
          {all ? 'Show fewer' : `Show all ${items.length}`}
        </button>
      )}
    </div>
  );
}
