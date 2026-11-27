export interface LegendItem {
  label: string;
  color: string;
  kind?: 'box' | 'line' | 'dashed' | 'band';
  value?: string;
}

/** Compact chart legend (colour follows the series). */
export function Legend({ items }: { items: LegendItem[] }) {
  return (
    <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-kumo-subtle">
      {items.map((i) => (
        <li key={i.label} className="flex items-center gap-1.5">
          {i.kind === 'line' || i.kind === 'dashed' ? (
            <span className="inline-block w-4 border-t-2" style={{ borderColor: i.color, borderTopStyle: i.kind === 'dashed' ? 'dashed' : 'solid' }} aria-hidden="true" />
          ) : (
            <span className={`inline-block ${i.kind === 'band' ? 'h-2.5 w-4 rounded-sm opacity-60' : 'size-2.5 rounded-sm'}`} style={{ background: i.color }} aria-hidden="true" />
          )}
          <span>{i.label}</span>
          {i.value && <span className="font-medium tabular-nums text-kumo-default">{i.value}</span>}
        </li>
      ))}
    </ul>
  );
}
