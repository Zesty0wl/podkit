/** Small building blocks shared by the stats pages (see DESIGN.md for the rules they follow). */
import { useMemo, type ReactNode } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { Link, setSearchParams, useSearchParams } from '../../../lib/router';

/**
 * A grouped section: rounded, hairline ring, generous padding, sentence-case title. Matches
 * `Section` in components/ui.tsx; `pad={false}` lets tables and lists run edge to edge.
 */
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
    <section id={id} className={`min-w-0 rounded-xl bg-kumo-base ring ring-kumo-line ${pad ? 'p-5 sm:p-6' : ''} ${className}`}>
      {(title || tools) && (
        <div className={`mb-5 flex flex-wrap items-start justify-between gap-x-4 gap-y-3 ${pad ? '' : 'px-5 pt-5 sm:px-6 sm:pt-6'}`}>
          <div className="min-w-0">
            {title && <h2 className="text-lg font-semibold text-kumo-strong">{title}</h2>}
            {sub && <p className="mt-1 max-w-3xl text-sm text-kumo-subtle">{sub}</p>}
          </div>
          {tools && <div className="flex flex-wrap items-center gap-3">{tools}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/** Heading for a group of sections on a long page (sentence case, no caps). */
export function SectionTitle({ children, id, sub }: { children: ReactNode; id?: string; sub?: ReactNode }) {
  return (
    <div className="mt-12 mb-4 scroll-mt-24 first:mt-0" id={id}>
      <h2 className="text-xl font-semibold text-kumo-strong">{children}</h2>
      {sub && <p className="mt-1 text-sm text-kumo-subtle">{sub}</p>}
    </div>
  );
}

/** Heading inside a section (one level below the section title). */
export function Subhead({ children, note, className = '' }: { children: ReactNode; note?: ReactNode; className?: string }) {
  return (
    <div className={`mb-3 ${className}`}>
      <h3 className="text-base font-semibold text-kumo-strong">{children}</h3>
      {note && <p className="mt-0.5 text-sm text-kumo-subtle">{note}</p>}
    </div>
  );
}

/** Segmented control for 2–5 mutually exclusive views (Kumo's segmented tabs). */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div aria-label={label} role="group" className="max-w-full shrink-0 overflow-x-auto">
      <Tabs variant="segmented" value={value} onValueChange={(v) => onChange(v as T)} tabs={options.map((o) => ({ value: o.value, label: o.label }))} />
    </div>
  );
}

/** Text link styled for a section's tools area ("Open the download log"). */
export function ToolLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="text-sm font-medium text-kumo-link hover:underline">
      {children}
    </Link>
  );
}

/** Classes for plain data tables (hairline rows, no zebra), padded to line up with a Card's edge. */
export const T = {
  table: 'w-full border-collapse text-sm',
  th: 'px-3 py-2.5 text-left text-sm font-medium whitespace-nowrap text-kumo-subtle first:pl-5 last:pr-5 sm:first:pl-6 sm:last:pr-6',
  thNum: 'px-3 py-2.5 text-right text-sm font-medium whitespace-nowrap text-kumo-subtle first:pl-5 last:pr-5 sm:first:pl-6 sm:last:pr-6',
  tr: 'border-t border-kumo-line',
  td: 'px-3 py-3 align-middle text-kumo-default first:pl-5 last:pr-5 sm:first:pl-6 sm:last:pr-6',
  tdNum: 'px-3 py-3 text-right align-middle whitespace-nowrap text-kumo-default tabular-nums first:pl-5 last:pr-5 sm:first:pl-6 sm:last:pr-6',
};

const CATEGORY_BADGE: Record<string, { label: string; variant: 'success' | 'outline' | 'warning' }> = {
  listen: { label: 'Counted', variant: 'success' },
  duplicate: { label: 'Repeat', variant: 'outline' },
  bot: { label: 'Bot', variant: 'warning' },
  metadata: { label: 'Probe', variant: 'outline' },
  filtered: { label: 'Excluded IP', variant: 'outline' },
};

export function CategoryBadge({ category, title }: { category: string; title?: string }) {
  const b = CATEGORY_BADGE[category] ?? { label: category, variant: 'outline' as const };
  return (
    <span title={title}>
      <Badge variant={b.variant}>{b.label}</Badge>
    </span>
  );
}

export const CATEGORY_LABELS: Record<string, string> = {
  listen: 'Counted as a listen',
  duplicate: 'Repeat',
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

/** "Loughborough, GB" / "United States" / "Unknown": a place without emoji flags. */
export function place(city: string | null | undefined, country: string | null | undefined, code?: string | null): string {
  if (city) return code && code !== '??' ? `${city}, ${code}` : city;
  return country || 'Unknown';
}

/** Shows an explanatory empty state inside a section. */
export function EmptyNote({ children }: { children: ReactNode }) {
  return <p className="py-6 text-sm text-kumo-subtle">{children}</p>;
}

/**
 * A client-side link that looks like a Kumo button (base or large size) so links stay links
 * (open in a new tab works) without nesting a button in an anchor.
 */
export function LinkButton({ href, children, primary = false, size = 'base' }: { href: string; children: ReactNode; primary?: boolean; size?: 'base' | 'lg' }) {
  return (
    <Link
      href={href}
      className={`inline-flex items-center justify-center gap-1.5 rounded-lg font-medium whitespace-nowrap shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand ${
        size === 'lg' ? 'h-10 px-4 text-base' : 'h-9 px-3 text-base'
      } ${primary ? 'bg-kumo-brand text-white hover:bg-kumo-brand-hover' : 'bg-kumo-base text-kumo-default ring ring-kumo-line hover:bg-kumo-tint'}`}
    >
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

/** Square artwork thumbnail that hides itself if the image is missing. */
export function Artwork({ src, size = 'md' }: { src: string | null; size?: 'sm' | 'md' | 'lg' }) {
  if (!src) return null;
  const cls = size === 'lg' ? 'size-16 rounded-xl' : size === 'sm' ? 'size-10 rounded-md' : 'size-12 rounded-lg';
  return <img src={src} alt="" className={`${cls} shrink-0 object-cover ring ring-kumo-line`} onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')} />;
}
