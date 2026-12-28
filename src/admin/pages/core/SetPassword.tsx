import { useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Banner } from '@cloudflare/kumo/components/banner';
import { AlertIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { navigate, useParams, useSearchParams } from '../../lib/router';
import { useSession } from '../../lib/session';
import { Loading } from '../../components/ui';
import { AuthCard } from './AuthCard';
import { Or, PROVIDERS, ProviderButton, problemText, startProvider } from './sign-in-ui';

interface LinkInfo {
  valid: boolean;
  reason?: 'used' | 'expired' | 'unknown';
  purpose?: 'invite' | 'reset';
  username?: string;
  email?: string;
}

/** Invite and reset links: choose a password, connect Google or Apple, or just sign in and use email from then on. */
export default function SetPassword() {
  const { token } = useParams<{ token: string }>();
  const { session, refresh } = useSession();
  const on = session.sign_in;
  const sp = useSearchParams();
  const info = useApi<LinkInfo>(`/api/auth/password/${encodeURIComponent(token)}`);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(() => problemText(sp));
  const [busy, setBusy] = useState(false);

  if (info.loading)
    return (
      <AuthCard title="Welcome to PodKit" plain>
        <Loading />
      </AuthCard>
    );
  const d = info.data;
  if (!d?.valid) {
    const why = d?.reason === 'used' ? 'It has already been used.' : d?.reason === 'expired' ? 'It has expired.' : "It isn't a valid link.";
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

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/api/auth/password/${encodeURIComponent(token)}/accept`);
      await refresh();
      navigate('/admin', { replace: true });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  const invite = d.purpose === 'invite';
  const providers = PROVIDERS.filter((p) => on[p]);
  const others = providers.length > 0 || on.email;
  return (
    <AuthCard
      title={invite ? `Welcome, ${d.username}` : others ? 'Get back in' : 'Choose a new password'}
      subtitle={invite ? (others ? 'Choose how you’ll sign in.' : 'Choose a password to finish setting up your account.') : `For ${d.email}.`}
      footer={invite ? `Your account’s email is ${d.email}.` : 'This signs you out on your other devices.'}
    >
      <div className="flex flex-col gap-5">
        {error && <Banner variant="error" icon={<AlertIcon size={16} />} description={error} />}
        {others && (
          <div className="flex flex-col gap-3">
            {providers.map((p) => (
              <ProviderButton key={p} provider={p} disabled={busy} onClick={() => startProvider(p, { intent: 'invite', invite: token })} />
            ))}
            {on.email && (
              <Button type="button" variant="secondary" size="lg" className="w-full justify-center" disabled={busy} onClick={() => void accept()}>
                Use emailed codes
              </Button>
            )}
          </div>
        )}
        {others && on.password && <Or />}
        {on.password && (
      <form onSubmit={submit} className="flex flex-col gap-5">
        <input type="text" autoComplete="username" value={d.email} readOnly hidden />
        <Input
          label="New password"
          size="lg"
          type="password"
          autoComplete="new-password"
          autoFocus={!others}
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
        )}
      </div>
    </AuthCard>
  );
}
