import { useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Banner } from '@cloudflare/kumo/components/banner';
import { AlertIcon } from '../../components/icons';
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

  if (info.loading)
    return (
      <AuthCard title="Set your password" plain>
        <Loading />
      </AuthCard>
    );
  const d = info.data;
  if (!d?.valid) {
    const why = d?.reason === 'used' ? 'It has already been used.' : d?.reason === 'expired' ? 'It has expired.' : "It isn't a valid password link.";
    return (
      <AuthCard title="This link doesn't work" subtitle={`${why} Ask an admin for a new one.`} plain>
        <Button variant="secondary" size="lg" onClick={() => navigate('/admin/login')}>
          Go to sign in
        </Button>
      </AuthCard>
    );
  }

  const mismatch = !!confirm && password !== confirm;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== confirm) {
      setError('The passwords don’t match.');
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

  const invite = d.purpose === 'invite';
  return (
    <AuthCard
      title={invite ? `Welcome, ${d.username}` : 'Choose a new password'}
      subtitle={invite ? `Choose a password to finish setting up your account.` : `For ${d.email}.`}
      footer={invite ? `You'll sign in with ${d.email}.` : 'Setting a new password signs you out on your other devices.'}
    >
      <form onSubmit={submit} className="flex flex-col gap-5">
        {error && <Banner variant="error" icon={<AlertIcon size={16} />} description={error} />}
        <input type="text" autoComplete="username" value={d.email} readOnly hidden />
        <Input
          label="New password"
          size="lg"
          type="password"
          autoComplete="new-password"
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          description="At least 10 characters."
        />
        <Input
          label="Confirm password"
          size="lg"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          error={mismatch ? 'The passwords don’t match.' : undefined}
        />
        <Button type="submit" variant="primary" size="lg" className="mt-1 w-full justify-center" loading={busy} disabled={password.length < 10 || !confirm || mismatch}>
          {invite ? 'Set password and sign in' : 'Change password and sign in'}
        </Button>
      </form>
    </AuthCard>
  );
}
