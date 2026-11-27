import { useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Banner } from '@cloudflare/kumo/components/banner';
import { WarningCircle } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { navigate, useSearchParams } from '../../lib/router';
import { useSession, type SessionInfo } from '../../lib/session';
import { AuthCard } from './AuthCard';

export default function Login() {
  const { refresh } = useSession();
  const sp = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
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

  return (
    <AuthCard title="Sign in" subtitle="Manage your podcast">
      <form onSubmit={submit} className="space-y-4" noValidate>
        {error && <Banner variant="error" icon={<WarningCircle weight="fill" />} description={error} />}
        <Input label="Email or name" type="text" autoComplete="username" autoFocus required value={email} onChange={(e) => setEmail(e.target.value)} />
        <Input label="Password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        <Button type="submit" variant="primary" className="w-full justify-center" loading={busy} disabled={!email || !password}>
          Sign in
        </Button>
        <p className="text-center text-xs text-kumo-subtle">Forgotten your password? Ask an admin for a reset link.</p>
      </form>
    </AuthCard>
  );
}
