import { useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Banner } from '@cloudflare/kumo/components/banner';
import { WarningCircle } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { navigate, useParams } from '../../lib/router';
import { useSession } from '../../lib/session';
import { Loading } from '../../components/ui';
import { AuthCard } from './AuthCard';

interface LinkInfo {
  valid: boolean;
  reason?: 'used' | 'expired' | 'unknown';
  purpose?: 'invite' | 'reset';
  username?: string;
  email?: string;
}

export default function SetPassword() {
  const { token } = useParams<{ token: string }>();
  const { refresh } = useSession();
  const info = useApi<LinkInfo>(`/api/auth/password/${encodeURIComponent(token)}`);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (info.loading) return <AuthCard title="Set your password"><Loading /></AuthCard>;
  const d = info.data;
  if (!d?.valid) {
    return (
      <AuthCard title="This link doesn't work">
        <p className="text-sm text-kumo-subtle">
          {d?.reason === 'used' ? 'It has already been used.' : d?.reason === 'expired' ? 'It has expired.' : 'It is not a valid password link.'} Ask an
          admin for a new one.
        </p>
        <Button className="mt-4" onClick={() => navigate('/admin/login')}>
          Go to sign in
        </Button>
      </AuthCard>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== confirm) {
      setError('The passwords don’t match');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.post(`/api/auth/password/${encodeURIComponent(token)}`, { password });
      await refresh();
      navigate('/admin', { replace: true });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <AuthCard
      title={d.purpose === 'invite' ? `Welcome, ${d.username}` : 'Choose a new password'}
      subtitle={d.purpose === 'invite' ? `Set a password to finish creating your account (${d.email}).` : `For ${d.email}.`}
    >
      <form onSubmit={submit} className="space-y-4">
        {error && <Banner variant="error" icon={<WarningCircle weight="fill" />} description={error} />}
        <input type="text" autoComplete="username" value={d.email} readOnly hidden />
        <Input label="New password" type="password" autoComplete="new-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} description="At least 10 characters." />
        <Input label="Confirm password" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        <Button type="submit" variant="primary" className="w-full justify-center" loading={busy} disabled={password.length < 10 || !confirm}>
          Set password and sign in
        </Button>
      </form>
    </AuthCard>
  );
}
