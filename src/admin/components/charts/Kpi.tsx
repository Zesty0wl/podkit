import type { ReactNode } from 'react';

/** Signed percentage, e.g. "+12%" / "−4.5%", coloured green or red. Nothing to compare with shows "–". */
export function Delta({ value, suffix = ' vs previous', invert = false, className = '' }: { value: number | null | undefined; suffix?: string; invert?: boolean; className?: string }) {
  if (value === null || value === undefined || Number.isNaN(value)) return <span className={`text-kumo-subtle ${className}`}>–</span>;
  const flat = Math.abs(value) < 0.5;
  const up = value > 0;
  const good = flat ? null : invert ? !up : up;
  const colour = good === null ? 'text-kumo-subtle' : good ? 'text-kumo-success' : 'text-kumo-danger';
  const abs = Math.abs(value);
  const text = flat ? 'No change' : `${up ? '+' : '−'}${abs.toFixed(abs < 10 ? 1 : 0).replace(/\.0$/, '')}%`;
  return (
    <span className={`tabular-nums ${className}`} title={`${value > 0 ? '+' : ''}${value}%${suffix}`}>
      <span className={`font-medium ${colour}`}>{text}</span>
      {suffix && <span className="text-kumo-subtle">{suffix}</span>}
    </span>
  );
}

const VALUE_CLASS = {
  lg: 'text-4xl sm:text-5xl',
  md: 'text-2xl sm:text-[1.75rem]',
  sm: 'text-xl',
} as const;

/** A labelled headline figure with an optional change and note. */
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
  // No comparison (e.g. nothing in the previous period): leave it out rather than show a dash.
  const hasChange = change !== undefined && change !== null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className={`truncate text-kumo-subtle ${size === 'lg' ? 'text-base' : 'text-sm'}`}>{label}</div>
      <div className={`${VALUE_CLASS[size]} leading-none font-semibold tracking-tight text-kumo-strong tabular-nums`}>{value}</div>
      {(hasChange || note) && (
        <div className={`flex min-w-0 flex-wrap items-baseline gap-x-1.5 ${size === 'lg' ? 'mt-1 text-base' : 'text-sm'}`}>
          {hasChange && <Delta value={change} suffix={changeSuffix} />}
          {note && <span className="truncate text-kumo-subtle">{note}</span>}
        </div>
      )}
    </div>
  );
}
