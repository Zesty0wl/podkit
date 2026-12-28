/**
 * "Confirm it's you", for changes to how someone signs in. `useConfirmIdentity()` returns
 * [element, run]: `run(fn)` does fn, and if the server wants proof first, asks for it and tries again.
 */
import { useCallback, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { Input } from '@cloudflare/kumo/components/input';
import { ApiError, api } from '../../lib/api';
import { useSession } from '../../lib/session';
import { notify } from '../../components/toast';
import { CodeForm, Or, PROVIDERS, ProviderButton, startProvider, type Provider } from './sign-in-ui';

export interface AccountInfo {
  has_password: boolean;
  recent: boolean;
  identities: { provider: Provider; email: string | null; created_at: string; last_used_at: string | null }[];
  sessions: { id: string; created_at: string; last_seen_at: string | null; ip: string | null; user_agent: string | null; method: string; current: boolean }[];
}

const needsProof = (e: unknown) => e instanceof ApiError && (e.body as { code?: string } | null)?.code === 'confirm_identity';

export function useConfirmIdentity(account: AccountInfo | null): [ReactNode, (fn: () => Promise<void>) => Promise<void>] {
  const [pending, setPending] = useState<(() => Promise<void>) | null>(null);

  const run = useCallback(async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      if (needsProof(e)) setPending(() => fn);
      else notify.error(e);
    }
  }, []);

  const confirmed = async () => {
    const fn = pending;
    setPending(null);
    if (fn) await run(fn);
  };

  const element = (
    <Dialog.Root open={!!pending} onOpenChange={(o: boolean) => !o && setPending(null)}>
      <Dialog size="base" className="p-6">
        <Dialog.Title className="text-lg font-semibold">Confirm it’s you</Dialog.Title>
        <Dialog.Description className="mt-2 mb-5 text-sm text-kumo-subtle">It’s been a while since you signed in, and this changes how you do it.</Dialog.Description>
        {account && pending && <Ways account={account} onDone={confirmed} />}
      </Dialog>
    </Dialog.Root>
  );
  return [element, run];
}

function Ways({ account, onDone }: { account: AccountInfo; onDone: () => Promise<void> }) {
  const { session } = useSession();
  const on = session.sign_in;
  const [password, setPassword] = useState('');
  const [codeId, setCodeId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const attempt = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (codeId) {
    return (
      <CodeForm
        label={`Code sent to ${session.user!.email}`}
        submitLabel="Confirm"
        onCode={async (code) => {
          await api.post('/api/auth/confirm/code', { id: codeId, code });
          await onDone();
        }}
        onRestart={() => setCodeId(null)}
      />
    );
  }

  const withPassword = on.password && account.has_password;
  const providers = PROVIDERS.filter((p) => on[p] && account.identities.some((i) => i.provider === p));
  if (!withPassword && !on.email && !providers.length) {
    return <p className="text-base text-kumo-default">Sign out and in again, then come back to make this change.</p>;
  }
  return (
    <div className="flex flex-col gap-4">
      {withPassword && (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void attempt(async () => {
              await api.post('/api/auth/confirm/password', { password });
              await onDone();
            });
          }}
        >
          <Input label="Password" type="password" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
          <Button type="submit" variant="primary" size="lg" className="w-full justify-center" loading={busy} disabled={!password}>
            Confirm
          </Button>
        </form>
      )}
      {error && (
        <p role="alert" className="text-sm text-kumo-danger">
          {error}
        </p>
      )}
      {withPassword && (on.email || providers.length > 0) && <Or />}
      {on.email && (
        <Button
          variant="secondary"
          size="lg"
          className="w-full justify-center"
          disabled={busy}
          onClick={() => void attempt(async () => setCodeId((await api.post<{ id: string }>('/api/auth/confirm/email')).id))}
        >
          Email me a code
        </Button>
      )}
      {providers.map((p) => (
        <ProviderButton key={p} provider={p} onClick={() => startProvider(p, { intent: 'confirm', next: '/admin/account?confirmed=1' })} />
      ))}
    </div>
  );
}
