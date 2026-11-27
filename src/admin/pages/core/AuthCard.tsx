import type { ReactNode } from 'react';

/** Centred card used by the sign-in, setup and password pages. */
export function AuthCard({ title, subtitle, children, wide }: { title: string; subtitle?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <main className="flex min-h-dvh items-start justify-center px-4 py-10 sm:items-center">
      <div className={`w-full ${wide ? 'max-w-2xl' : 'max-w-sm'}`}>
        <div className="mb-6 flex items-center justify-center gap-2 text-kumo-default">
          <svg viewBox="0 0 32 32" className="size-8" aria-hidden>
            <rect width="32" height="32" rx="8" fill="#f6821f" />
            <rect x="12" y="6" width="8" height="13" rx="4" fill="#fff" />
            <path d="M9 15a7 7 0 0 0 14 0M16 22v4" stroke="#fff" strokeWidth="2.2" fill="none" strokeLinecap="round" />
          </svg>
          <span className="text-xl font-semibold">PodKit</span>
        </div>
        <div className="rounded-2xl border border-kumo-line bg-kumo-base p-6 shadow-sm sm:p-8">
          <h1 className="text-xl font-semibold text-kumo-default">{title}</h1>
          {subtitle && <p className="mt-1 text-sm text-kumo-subtle">{subtitle}</p>}
          <div className="mt-6">{children}</div>
        </div>
      </div>
    </main>
  );
}
