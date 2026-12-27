import { useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Banner } from '@cloudflare/kumo/components/banner';
import { AlertIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { navigate, useSearchParams } from '../../lib/router';
import { useSession, type SessionInfo } from '../../lib/session';
import { AuthCard } from './AuthCard';

/** Why Google sign-in came back without signing anyone in (codes from google-sign-in/routes.ts). */
const GOOGLE_ERRORS: Record<string, string> = {
  off: 'Google sign-in isn’t turned on for this podcast.',
  cancelled: 'Google sign-in was cancelled.',
  expired: 'That took too long or was started in another window. Try again.',
  failed: 'Google sign-in didn’t work. Try again, or use your password.',
  no_account: 'No PodKit user has that Google address. Ask an admin to check the email on your account.',
  inactive: 'This account has been deactivated. Ask an admin to restore it.',
};

export default function Login() {
  const { session, refresh } = useSession();
  const sp = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(() => GOOGLE_ERRORS[sp.get('google') ?? ''] ?? null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post<SessionInfo>('/api/auth/login', { email, password });
      await refresh();
      const next = sp.get('next');
      navigate(next && next.startsWith('/admin') && !next.startsWith('/admin/login') ? next : '/admin', { replace: true });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  const google = () => {
    const next = sp.get('next');
    window.location.assign(`/admin/auth/google/start${next ? `?${new URLSearchParams({ next })}` : ''}`);
  };

  return (
    <AuthCard title="Sign in to PodKit" subtitle="Manage your podcast." footer="Forgotten your password? Ask an admin for a reset link.">
      <form onSubmit={submit} className="flex flex-col gap-5" noValidate>
        {error && <Banner variant="error" icon={<AlertIcon size={16} />} description={error} />}
        <Input label="Email or name" size="lg" type="text" autoComplete="username" autoFocus required value={email} onChange={(e) => setEmail(e.target.value)} />
        <Input label="Password" size="lg" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        <Button type="submit" variant="primary" size="lg" className="mt-1 w-full justify-center" loading={busy} disabled={!email || !password}>
          Sign in
        </Button>
        {session.google_sign_in && (
          <Button type="button" variant="secondary" size="lg" className="w-full justify-center" onClick={google}>
            Sign in with Google
          </Button>
        )}
      </form>
    </AuthCard>
  );
}
