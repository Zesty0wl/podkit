/** Shared by the sign-in, invite and account pages: provider buttons, code entry and problem messages. */
import { useState, type ChangeEvent, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';

export type Provider = 'google' | 'apple';
export const PROVIDERS: Provider[] = ['apple', 'google'];
export const PROVIDER_NAME: Record<Provider, string> = { google: 'Google', apple: 'Apple' };

function Logo({ provider }: { provider: Provider }) {
  if (provider === 'apple')
    return (
      <svg viewBox="0 0 24 24" className="size-4.5" fill="currentColor" aria-hidden>
        <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />
      </svg>
    );
  return (
    <svg viewBox="0 0 24 24" className="size-4.5" aria-hidden>
      <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z" />
      <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z" />
      <path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29A11.93 11.93 0 0 0 0 12c0 1.94.47 3.77 1.29 5.38l3.98-3.09z" />
      <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z" />
    </svg>
  );
}

export function startProvider(provider: Provider, params: Record<string, string | null | undefined> = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  window.location.assign(`/admin/auth/${provider}/start${q.size ? `?${q}` : ''}`);
}

export function ProviderButton({ provider, onClick, disabled }: { provider: Provider; onClick: () => void; disabled?: boolean }) {
  return (
    <Button type="button" variant="secondary" size="lg" className="w-full justify-center" icon={<Logo provider={provider} />} onClick={onClick} disabled={disabled}>
      Continue with {PROVIDER_NAME[provider]}
    </Button>
  );
}

export function Or() {
  return (
    <div className="flex items-center gap-3 text-sm text-kumo-subtle" role="separator">
      <span className="h-px flex-1 bg-kumo-line" />
      or
      <span className="h-px flex-1 bg-kumo-line" />
    </div>
  );
}

/** Why a trip to Google or Apple came back without working (codes from worker/sign-in/routes.ts). */
export function problemText(sp: URLSearchParams): string | null {
  const name = PROVIDER_NAME[sp.get('provider') as Provider];
  if (!name) return null;
  const text: Record<string, string> = {
    off: `${name} sign-in isn’t turned on for this podcast.`,
    cancelled: `${name} sign-in was cancelled.`,
    expired: 'That took too long or was started in another window. Try again.',
    failed: `${name} sign-in didn’t work. Try again, or use another way to sign in.`,
    no_account: `No PodKit user has that ${name} address. Ask an admin to check the email on your account.`,
    not_connected: `That ${name} account isn’t connected to a PodKit user yet. Sign in another way, then connect it on your Account page, or ask an admin for a new link.`,
    other_account: `That isn’t the ${name} account connected to this PodKit user.`,
    in_use: `That ${name} account is already connected to another PodKit user.`,
    inactive: 'This account has been deactivated. Ask an admin to restore it.',
    link_used: 'This link has expired or has already been used. Ask an admin for a new one.',
    confirm: 'Confirm it’s you first, then connect the account.',
  };
  return text[sp.get('problem') ?? ''] ?? null;
}

/** Six-digit code entry. `onCode` throws to show its message. */
export function CodeForm({ label, submitLabel, onCode, onRestart }: { label: string; submitLabel: string; onCode: (code: string) => Promise<void>; onRestart: () => void }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const digits = code.replace(/\D/g, '');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onCode(digits);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-5" noValidate>
      <Input
        label={label}
        size="lg"
        inputMode="numeric"
        autoComplete="one-time-code"
        autoFocus
        maxLength={12}
        placeholder="123 456"
        value={code}
        onChange={(e) => setCode(e.target.value)}
        error={error ?? undefined}
      />
      <Button type="submit" variant="primary" size="lg" className="w-full justify-center" loading={busy} disabled={digits.length !== 6}>
        {submitLabel}
      </Button>
      <Button type="button" variant="ghost" className="w-full justify-center" onClick={onRestart}>
        Start again
      </Button>
    </form>
  );
}

// Password managers fill a saved login into settings boxes on load, whatever the autocomplete and ignore hints say.
// `noAutofill` asks them not to. `typed` makes sure: it drops values a script put there, and React then restores the
// box. Typing and pasting are trusted events, so they work as usual.
export const noAutofill = { autoComplete: 'off', 'data-lpignore': 'true', 'data-1p-ignore': 'true', 'data-bwignore': 'true', 'data-form-type': 'other' };
export const typed = (set: (value: string) => void) => (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
  if (e.nativeEvent.isTrusted) set(e.target.value);
};
