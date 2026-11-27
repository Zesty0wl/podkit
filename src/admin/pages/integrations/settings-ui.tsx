/**
 * Building blocks for the integration and settings pages (social, YouTube, Podcast Index, Vault, MCP, AI):
 * System Settings-style grouped rows, a status summary at the top of each integration page, and a
 * relative-time helper. Candidates for components/ui.tsx once the other pages want them.
 */
import type { ReactNode } from 'react';
import { ChevronRightIcon } from '../../components/icons';

/* ------------------------------------------------------------------------------------------------ */
/* Dates                                                                                            */
/* ------------------------------------------------------------------------------------------------ */

const rtf = new Intl.RelativeTimeFormat('en-GB', { numeric: 'auto' });
const full = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const dateOnly = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** "3 hours ago" for the last fortnight, "4 Oct 2026" before that. */
export function ago(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 'Never';
  const s = (t - Date.now()) / 1000;
  const abs = Math.abs(s);
  if (abs < 60) return 'Just now';
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  if (abs < 86400 * 14) return rtf.format(Math.round(s / 86400), 'day');
  return dateOnly.format(new Date(t));
}

/** Full date and time, for `title` tooltips next to relative dates. */
export function fullDate(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : full.format(d);
}

/** A relative date with the full date on hover. */
export function When({ iso, className = '' }: { iso: string | null | undefined; className?: string }) {
  return (
    <time dateTime={iso ?? undefined} title={fullDate(iso)} className={className}>
      {ago(iso)}
    </time>
  );
}

/* ------------------------------------------------------------------------------------------------ */
/* Status                                                                                           */
/* ------------------------------------------------------------------------------------------------ */

export type Tone = 'on' | 'paused' | 'off' | 'error';

const DOT: Record<Tone, string> = {
  on: 'bg-kumo-success',
  paused: 'bg-kumo-warning',
  error: 'bg-kumo-danger',
  off: 'bg-transparent ring-[1.5px] ring-inset ring-kumo-subtle/60',
};

/** A small status light. The words next to it carry the meaning; the colour only reinforces it. */
export function StatusDot({ tone, className = '' }: { tone: Tone; className?: string }) {
  return <span aria-hidden className={`inline-block size-2.5 shrink-0 rounded-full ${DOT[tone]} ${className}`} />;
}

export interface Fact {
  label: string;
  value: ReactNode;
}

/**
 * The summary at the top of an integration page: one status line (light + title), a sentence of
 * detail, the next action on the right, and a row of key facts underneath.
 */
export function StatusPanel({
  tone,
  title,
  detail,
  actions,
  facts,
  children,
}: {
  tone: Tone;
  title: ReactNode;
  detail?: ReactNode;
  actions?: ReactNode;
  facts?: Fact[];
  children?: ReactNode;
}) {
  return (
    <section aria-label="Status" className="relative overflow-hidden rounded-xl bg-kumo-base ring ring-kumo-line">
      <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div className="flex min-w-0 items-start gap-3">
          <StatusDot tone={tone} className="mt-2" />
          <div className="min-w-0">
            <p className="text-lg font-semibold text-kumo-strong">{title}</p>
            {detail && <p className="mt-0.5 text-sm text-kumo-subtle">{detail}</p>}
          </div>
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2 pl-5.5 sm:pl-0">{actions}</div>}
      </div>
      {children && <div className="border-t border-kumo-line px-5 py-4 sm:px-6">{children}</div>}
      {facts && facts.length > 0 && (
        <dl className="grid grid-cols-2 gap-x-6 gap-y-4 border-t border-kumo-line px-5 py-4 sm:px-6 md:grid-cols-4">
          {facts.map((f) => (
            <div key={f.label} className="min-w-0">
              <dt className="truncate text-xs text-kumo-subtle">{f.label}</dt>
              <dd className="mt-0.5 truncate text-base font-medium text-kumo-strong tabular-nums">{f.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------------------------------------ */
/* Grouped settings                                                                                 */
/* ------------------------------------------------------------------------------------------------ */

/** A titled group of rows on one rounded surface, like a System Settings group. */
export function SettingsGroup({
  title,
  description,
  actions,
  footer,
  children,
  id,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  id?: string;
}) {
  const headingId = id ? `${id}-title` : undefined;
  return (
    <section id={id} aria-labelledby={headingId} className="flex flex-col gap-3">
      {(title || actions) && (
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            {title && (
              <h2 id={headingId} className="text-lg font-semibold text-kumo-strong">
                {title}
              </h2>
            )}
            {description && <p className="mt-0.5 max-w-2xl text-sm text-kumo-subtle">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      <div className="relative divide-y divide-kumo-line overflow-hidden rounded-xl bg-kumo-base ring ring-kumo-line">{children}</div>
      {footer && <div className="flex flex-wrap items-center gap-3 px-1 text-sm text-kumo-subtle">{footer}</div>}
    </section>
  );
}

/**
 * One row: label and help on the left, the control on the right (stacked on narrow screens).
 * `stacked` puts a wide control (long input, code, list) under the label on every screen size.
 */
export function SettingsRow({
  label,
  help,
  htmlFor,
  children,
  stacked = false,
  field = false,
  className = '',
}: {
  label: ReactNode;
  help?: ReactNode;
  htmlFor?: string;
  children?: ReactNode;
  stacked?: boolean;
  /** The control is a text field or select: give it a fixed 20rem column on wide screens. */
  field?: boolean;
  className?: string;
}) {
  const Label = htmlFor ? 'label' : 'div';
  return (
    <div
      className={`relative flex flex-col gap-3 px-5 py-4 sm:px-6 ${stacked ? '' : 'sm:flex-row sm:items-center sm:justify-between sm:gap-8'} ${className}`}
    >
      <div className={`min-w-0 ${stacked ? '' : 'sm:flex-1'}`}>
        <Label htmlFor={htmlFor} className="block text-base font-medium text-kumo-strong">
          {label}
        </Label>
        {help && <div className="mt-0.5 text-sm text-kumo-subtle">{help}</div>}
      </div>
      {children !== undefined && (
        <div className={`min-w-0 ${stacked ? '' : `flex sm:shrink-0 sm:justify-end ${field ? 'sm:w-80 [&>*]:w-full' : ''}`}`}>{children}</div>
      )}
    </div>
  );
}

/** A read-only value for the right-hand side of a row. */
export function RowValue({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span title={title} className="text-base text-kumo-default tabular-nums sm:text-right">
      {children}
    </span>
  );
}

/** Save button area at the end of a group: an "unsaved" hint on the left and the button(s). */
export function GroupActions({ dirty, children, note }: { dirty?: boolean; children: ReactNode; note?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-3 px-5 py-3.5 sm:px-6">
      {(note || dirty) && <span className="mr-auto text-sm text-kumo-subtle">{note ?? 'Unsaved changes'}</span>}
      {children}
    </div>
  );
}

/** "Test" outcome next to a button. */
export function TestResult({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <span role="status" className={`text-sm ${ok ? 'text-kumo-success' : 'text-kumo-danger'}`}>
      {children}
    </span>
  );
}

/** A disclosure for reference text (setup steps, rules) that most visits don't need. */
export function Disclosure({ summary, children, defaultOpen = false }: { summary: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  return (
    <details open={defaultOpen} className="group rounded-xl bg-kumo-base ring ring-kumo-line">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-5 py-4 text-base font-medium text-kumo-strong select-none hover:bg-kumo-tint focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-focus sm:px-6 [&::-webkit-details-marker]:hidden">
        {summary}
        <ChevronRightIcon size={16} className="shrink-0 text-kumo-subtle transition-transform group-open:rotate-90" />
      </summary>
      <div className="border-t border-kumo-line px-5 py-4 text-sm leading-relaxed text-kumo-default sm:px-6">{children}</div>
    </details>
  );
}

/** Page wrapper for the settings-style pages: a narrow column (System Settings width), sections spaced gap-8. */
export function SettingsPage({ header, children, wide = false }: { header?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <div className={`mx-auto w-full ${wide ? 'max-w-5xl' : 'max-w-3xl'}`}>
      {header}
      <div className="flex flex-col gap-8">{children}</div>
    </div>
  );
}
