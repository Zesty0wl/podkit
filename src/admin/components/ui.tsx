/** Page layout building blocks shared by the console pages. */
import type { ReactNode } from 'react';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Loader } from '@cloudflare/kumo/components/loader';
import { WarningCircle } from '@phosphor-icons/react';
import { errorMessage } from './format';

/** Page title block (large title, one-line description, up to two actions). No icons: see DESIGN.md. */
export function PageHeader({
  title,
  description,
  actions,
  back,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  back?: ReactNode;
}) {
  return (
    <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        {back && <div className="mb-1 text-sm">{back}</div>}
        <h1 className="min-w-0 truncate text-2xl font-semibold text-kumo-strong sm:text-3xl">{title}</h1>
        {description && <p className="max-w-3xl text-base text-kumo-subtle">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

/** A titled card. */
export function Section({
  title,
  description,
  actions,
  children,
  className = '',
  id,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={`rounded-xl bg-kumo-base ring ring-kumo-line ${className}`}>
      {(title || actions) && (
        <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-5 sm:px-6 sm:pt-6">
          <div className="min-w-0">
            {title && <h2 className="text-lg font-semibold text-kumo-strong">{title}</h2>}
            {description && <p className="mt-1 max-w-3xl text-sm text-kumo-subtle">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      <div className="space-y-5 p-5 sm:p-6">{children}</div>
    </section>
  );
}

/** Two-column responsive grid for form fields. */
export function FieldGrid({ children, cols = 2 }: { children: ReactNode; cols?: 2 | 3 }) {
  return <div className={`grid grid-cols-1 gap-4 ${cols === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>{children}</div>;
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex items-center gap-3 py-12 text-sm text-kumo-subtle" role="status">
      <Loader size="sm" />
      {label}
    </div>
  );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <Banner
      variant="error"
      icon={<WarningCircle weight="fill" />}
      title="Couldn't load this page"
      description={errorMessage(error)}
      action={retry ? <Button size="sm" onClick={retry}>Try again</Button> : undefined}
    />
  );
}

/** Sticky footer bar for long forms (Save / Cancel). */
export function SaveBar({ children, dirty }: { children: ReactNode; dirty?: boolean }) {
  return (
    <div className="sticky bottom-0 z-10 -mx-4 mt-8 flex flex-wrap items-center justify-end gap-3 border-t border-kumo-line bg-kumo-base/95 px-4 py-3 backdrop-blur sm:-mx-8 sm:px-8">
      {dirty && <span className="mr-auto text-sm text-kumo-subtle">Unsaved changes</span>}
      {children}
    </div>
  );
}

/** Small native select styled to match Kumo inputs (for compact filters). */
export function NativeSelect({
  value,
  onChange,
  options,
  label,
  className = '',
  id,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  label: string;
  className?: string;
  id?: string;
}) {
  return (
    <select
      id={id}
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={`h-9 rounded-lg border border-kumo-line bg-kumo-base px-2 text-sm text-kumo-default focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus ${className}`}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

export function FieldLabel({ htmlFor, children, hint }: { htmlFor?: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="mb-1.5 block text-sm font-medium text-kumo-default">
      {children}
      {hint && <span className="ml-1 font-normal text-kumo-subtle">{hint}</span>}
    </label>
  );
}
