import type { ReactNode } from 'react';

/** "▲ 12%" / "▼ 4%" coloured change; nothing when there is no base to compare with. */
export function Delta({ value, suffix = ' vs previous', invert = false, className = '' }: { value: number | null | undefined; suffix?: string; invert?: boolean; className?: string }) {
  if (value === null || value === undefined || Number.isNaN(value)) return <span className={`text-xs text-kumo-subtle ${className}`}>–</span>;
  const up = value > 0;
  const flat = Math.abs(value) < 0.5;
  const good = flat ? null : invert ? !up : up;
  const colour = good === null ? 'text-kumo-subtle' : good ? 'text-kumo-success' : 'text-kumo-danger';
  return (
    <span className={`text-xs font-medium tabular-nums ${colour} ${className}`} title={`${value > 0 ? '+' : ''}${value}%${suffix}`}>
      {flat ? '±' : up ? '▲' : '▼'} {Math.abs(value).toFixed(Math.abs(value) < 10 ? 1 : 0)}%
      {suffix && <span className="font-normal text-kumo-subtle">{suffix}</span>}
    </span>
  );
}

/** A labelled headline number with an optional change and note. */
export function Kpi({
  label,
  value,
  change,
  note,
  size = 'md',
  changeSuffix = '',
}: {
  label: ReactNode;
  value: ReactNode;
  change?: number | null;
  note?: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  changeSuffix?: string;
}) {
  const valueClass = size === 'lg' ? 'text-4xl' : size === 'sm' ? 'text-lg' : 'text-2xl';
  return (
    <div className="min-w-0">
      <div className="truncate text-xs font-medium text-kumo-subtle">{label}</div>
      <div className={`${valueClass} font-semibold leading-tight tracking-tight text-kumo-default tabular-nums`}>{value}</div>
      <div className="flex min-h-4 flex-wrap items-baseline gap-x-1.5">
        {change !== undefined && <Delta value={change} suffix={changeSuffix} />}
        {note && <span className="truncate text-xs text-kumo-subtle">{note}</span>}
      </div>
    </div>
  );
}
