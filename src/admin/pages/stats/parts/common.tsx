/** Small building blocks shared by the stats pages. */
import { useMemo, type ReactNode } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Link, setSearchParams, useSearchParams } from '../../../lib/router';

/** Card used by every stats panel: title, optional subtitle and tools, then content. */
export function Card({
  title,
  sub,
  tools,
  children,
  className = '',
  id,
  pad = true,
}: {
  title?: ReactNode;
  sub?: ReactNode;
  tools?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
  pad?: boolean;
}) {
  return (
    <section id={id} className={`min-w-0 rounded-xl border border-kumo-line bg-kumo-base ${pad ? 'p-4 sm:p-5' : ''} ${className}`}>
      {(title || tools) && (
        <div className={`mb-3 flex flex-wrap items-start justify-between gap-2 ${pad ? '' : 'px-4 pt-4 sm:px-5 sm:pt-5'}`}>
          <div className="min-w-0">
            {title && <h2 className="text-sm font-semibold text-kumo-default">{title}</h2>}
            {sub && <p className="mt-0.5 text-xs text-kumo-subtle">{sub}</p>}
          </div>
          {tools && <div className="flex flex-wrap items-center gap-2">{tools}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function SectionTitle({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <h2 id={id} className="mb-3 mt-8 text-xs font-semibold uppercase tracking-wide text-kumo-subtle">
      {children}
    </h2>
  );
}

/** Segmented control (radio buttons styled as a pill group). */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  size = 'sm',
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  label: string;
  size?: 'sm' | 'xs';
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex shrink-0 rounded-lg border border-kumo-line bg-kumo-tint/50 p-0.5">
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(o.value)}
            className={`rounded-md ${size === 'xs' ? 'px-2 py-0.5 text-xs' : 'px-2.5 py-1 text-xs sm:text-sm'} font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus ${
              on ? 'bg-kumo-base text-kumo-default shadow-sm' : 'text-kumo-subtle hover:text-kumo-default'
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

const CATEGORY_BADGE: Record<string, { label: string; variant: 'success' | 'neutral' | 'warning' | 'info' | 'purple' }> = {
  listen: { label: 'Counted', variant: 'success' },
  duplicate: { label: 'Duplicate', variant: 'neutral' },
  bot: { label: 'Bot', variant: 'warning' },
  metadata: { label: 'Probe', variant: 'info' },
  filtered: { label: 'Excluded IP', variant: 'purple' },
};

export function CategoryBadge({ category, title }: { category: string; title?: string }) {
  const b = CATEGORY_BADGE[category] ?? { label: category, variant: 'neutral' as const };
  return (
    <span title={title}>
      <Badge variant={b.variant}>{b.label}</Badge>
    </span>
  );
}

export const CATEGORY_LABELS: Record<string, string> = {
  listen: 'Counted as a listen',
  duplicate: 'Duplicate',
  bot: 'Bot',
  metadata: 'Metadata probe',
  filtered: 'Excluded IP',
};

/** Filter state kept in the URL so views can be shared and the back button works. */
export interface StatsParams {
  range: string;
  start: string;
  end: string;
  granularity: string;
  source: string;
  platform: string;
  country: string;
  device: string;
  episode: string;
}

const KEYS: (keyof StatsParams)[] = ['range', 'start', 'end', 'granularity', 'source', 'platform', 'country', 'device', 'episode'];

export function useStatsParams(defaultRange = '30d') {
  const sp = useSearchParams();
  const params = useMemo(() => {
    const p = Object.fromEntries(KEYS.map((k) => [k, sp.get(k) ?? ''])) as unknown as StatsParams;
    if (!p.range && !p.start) p.range = defaultRange;
    return p;
  }, [sp, defaultRange]);
  const set = (patch: Partial<StatsParams>) => setSearchParams(patch as Record<string, string>);
  /** Query string for the API (only the slice parameters). */
  const query = (extra: Record<string, string | number | undefined> = {}) => {
    const q = new URLSearchParams();
    for (const k of KEYS) if (params[k]) q.set(k, params[k]);
    if (params.start) q.delete('range');
    for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== '') q.set(k, String(v));
    if (extra.start) q.delete('range');
    return q.toString();
  };
  return { params, set, query };
}

/** Toggle one value in a comma-separated list parameter. */
export function toggleListValue(list: string, value: string): string {
  const set = new Set(list.split(',').filter(Boolean));
  if (set.has(value)) set.delete(value);
  else set.add(value);
  return [...set].join(',');
}

export function Flag({ flag, code }: { flag?: string; code?: string }) {
  if (!flag) return <span className="inline-block w-5 text-center text-xs text-kumo-subtle">{code && code !== '??' ? code : '–'}</span>;
  return (
    <span className="inline-block w-5 text-center" aria-hidden="true">
      {flag}
    </span>
  );
}

/** Shows an explanatory empty state inside a card. */
export function EmptyNote({ children }: { children: ReactNode }) {
  return <p className="py-8 text-center text-sm text-kumo-subtle">{children}</p>;
}

/** A client-side link styled like a small Kumo button (avoids nesting a button in a link). */
export function LinkButton({ href, children, icon, primary = false }: { href: string; children: ReactNode; icon?: ReactNode; primary?: boolean }) {
  return (
    <Link
      href={href}
      className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus ${
        primary ? 'bg-kumo-brand text-white hover:bg-kumo-brand-hover' : 'border border-kumo-line bg-kumo-base text-kumo-default hover:bg-kumo-tint'
      }`}
    >
      {icon}
      {children}
    </Link>
  );
}

/** Public URL of an R2 media key (thumbnail when available; made on demand by /media). */
export function mediaThumb(key: string | null | undefined): string | null {
  if (!key) return null;
  const thumb = key.replace(/\.[^./]+$/, '') + '_thumb.webp';
  return '/media/' + thumb.split('/').map(encodeURIComponent).join('/');
}
