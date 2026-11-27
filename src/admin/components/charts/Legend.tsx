export interface LegendItem {
  label: string;
  color: string;
  kind?: 'box' | 'line' | 'dashed' | 'band';
  value?: string;
}

/** Compact chart legend (colour follows the series). */
export function Legend({ items }: { items: LegendItem[] }) {
  return (
    <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5 text-sm text-kumo-subtle">
      {items.map((i) => (
        <li key={i.label} className="flex min-w-0 items-center gap-2">
          {i.kind === 'line' || i.kind === 'dashed' ? (
            <span className="inline-block w-4 shrink-0 border-t-2" style={{ borderColor: i.color, borderTopStyle: i.kind === 'dashed' ? 'dashed' : 'solid' }} aria-hidden="true" />
          ) : (
            <span className={`inline-block shrink-0 ${i.kind === 'band' ? 'h-2.5 w-4 rounded-sm opacity-60' : 'size-2.5 rounded-sm'}`} style={{ background: i.color }} aria-hidden="true" />
          )}
          <span className="truncate">{i.label}</span>
          {i.value && <span className="font-medium text-kumo-default tabular-nums">{i.value}</span>}
        </li>
      ))}
    </ul>
  );
}
