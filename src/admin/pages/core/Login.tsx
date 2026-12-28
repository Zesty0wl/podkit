import { useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Banner } from '@cloudflare/kumo/components/banner';
import { AlertIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { Link, navigate, useSearchParams } from '../../lib/router';
import { useSession, type SessionInfo } from '../../lib/session';
import { AuthCard } from './AuthCard';
import { CodeForm, Or, PROVIDERS, ProviderButton, problemText, startProvider } from './sign-in-ui';

export default function Login() {
  const { session, refresh } = useSession();
  const on = session.sign_in;
  const sp = useSearchParams();
  const next = sp.get('next');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [withPassword, setWithPassword] = useState(false);
  const [sent, setSent] = useState<{ id: string; minutes: number } | null>(null);
  const [error, setError] = useState<string | null>(() => problemText(sp));
  const [busy, setBusy] = useState(false);

  const usePassword = on.password && (withPassword || !on.email);
  const providers = PROVIDERS.filter((p) => on[p]);
  const done = async () => {
    await refresh();
    navigate(next && next.startsWith('/admin') && !next.startsWith('/admin/login') ? next : '/admin', { replace: true });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (usePassword) {
        await api.post<SessionInfo>('/api/auth/login', { email, password });
        await done();
      } else {
        setSent(await api.post<{ id: string; minutes: number }>('/api/auth/email/start', { email, next }));
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <AuthCard
        title="Check your email"
        subtitle={`If ${email.trim()} has an account here, a code and a sign-in link are on their way. They last ${sent.minutes} minutes.`}
        footer="Nothing after a few minutes? Check your junk folder, or ask an admin which address your account uses."
      >
        <CodeForm
          label="Six-digit code"
          submitLabel="Sign in"
          onCode={async (code) => {
            await api.post('/api/auth/email/verify', { id: sent.id, code });
            await done();
          }}
          onRestart={() => setSent(null)}
        />
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="Sign in to PodKit"
      subtitle="Manage your podcast."
      footer={
        <>
          Can’t sign in? Ask an admin for a new link. If you deployed PodKit, you can{' '}
          <Link href="/admin/recover" className="text-kumo-link hover:underline">
            get back in with its secret key
          </Link>
          .
        </>
      }
    >
      <div className="flex flex-col gap-5">
        {error && <Banner variant="error" icon={<AlertIcon size={16} />} description={error} />}
        {providers.length > 0 && (
          <div className="flex flex-col gap-3">
            {providers.map((p) => (
              <ProviderButton key={p} provider={p} onClick={() => startProvider(p, { next })} />
            ))}
          </div>
        )}
        {providers.length > 0 && (on.email || on.password) && <Or />}
        {(on.email || on.password) && (
          <form onSubmit={submit} className="flex flex-col gap-5" noValidate>
            <Input
              label={usePassword ? 'Email or name' : 'Email'}
              size="lg"
              type={usePassword ? 'text' : 'email'}
              autoComplete={usePassword ? 'username' : 'email'}
              autoFocus={providers.length === 0}
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            {usePassword && <Input label="Password" size="lg" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />}
            <Button type="submit" variant="primary" size="lg" className="w-full justify-center" loading={busy} disabled={!email.trim() || (usePassword && !password)}>
              {usePassword ? 'Sign in' : 'Email me a code'}
            </Button>
            {on.email && on.password && (
              <Button
                type="button"
                variant="ghost"
                className="-mt-2 w-full justify-center"
                onClick={() => {
                  setWithPassword(!withPassword);
                  setError(null);
                }}
              >
                {withPassword ? 'Email me a code instead' : 'Use a password instead'}
              </Button>
            )}
          </form>
        )}
      </div>
    </AuthCard>
  );
}
