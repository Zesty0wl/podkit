import type { ReactNode } from 'react';

/** The PodKit app mark (same artwork as the sidebar). */
function Mark() {
  return (
    <svg viewBox="0 0 32 32" className="size-12" aria-hidden>
      <rect width="32" height="32" rx="8" fill="#f6821f" />
      <rect x="12" y="6" width="8" height="13" rx="4" fill="#fff" />
      <path d="M9 15a7 7 0 0 0 14 0M16 22v4" stroke="#fff" strokeWidth="2.2" fill="none" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Centred layout for the sign-in, setup and password pages: app mark, title and one line of context
 * above a single panel, and an optional quiet footer underneath.
 */
export function AuthCard({
  title,
  subtitle,
  children,
  wide,
  footer,
  plain,
}: {
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  wide?: boolean;
  footer?: ReactNode;
  /** Render the content without the panel (a message with a single button). */
  plain?: boolean;
}) {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center px-4 py-12">
      <div className={`flex w-full flex-col gap-8 ${wide ? 'max-w-xl' : 'max-w-sm'}`}>
        <div className="flex flex-col items-center gap-4 text-center">
          <Mark />
          <div className="flex flex-col gap-1.5">
            <h1 className="text-2xl font-semibold text-kumo-strong">{title}</h1>
            {subtitle && <p className="text-base text-kumo-subtle">{subtitle}</p>}
          </div>
        </div>
        {plain ? <div className="flex flex-col items-center gap-3">{children}</div> : <div className="rounded-2xl bg-kumo-base p-6 shadow-sm ring ring-kumo-line sm:p-8">{children}</div>}
        {footer && <div className="text-center text-sm text-kumo-subtle">{footer}</div>}
      </div>
    </main>
  );
}
