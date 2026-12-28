/** Where the button in a sign-in email leads. It waits for a click, so mail scanners can't use the link up. */
import { useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Banner } from '@cloudflare/kumo/components/banner';
import { AlertIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { navigate } from '../../lib/router';
import { useSession } from '../../lib/session';
import { AuthCard } from './AuthCard';

export default function EmailLink() {
  const { refresh } = useSession();
  const [token] = useState(() => location.hash.slice(1));
  const [error, setError] = useState<string | null>(token ? null : 'This link is incomplete. Open it from the email again, or ask for a new one.');
  const [busy, setBusy] = useState(false);

  const go = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ next: string }>('/api/auth/email/verify', { token });
      await refresh();
      navigate(r.next, { replace: true });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <AuthCard title="Sign in to PodKit" subtitle={error ? undefined : 'Only continue if you asked for this email.'} plain>
      {error ? (
        <>
          <Banner variant="error" icon={<AlertIcon size={16} />} description={error} />
          <Button variant="secondary" size="lg" onClick={() => navigate('/admin/login', { replace: true })}>
            Go to sign in
          </Button>
        </>
      ) : (
        <Button variant="primary" size="lg" loading={busy} onClick={() => void go()}>
          Sign in
        </Button>
      )}
    </AuthCard>
  );
}
