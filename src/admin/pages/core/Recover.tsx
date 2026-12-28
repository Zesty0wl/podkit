/** The way back in when nothing else works: the SECRET_KEY proves the deployment is yours. */
import { useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Banner } from '@cloudflare/kumo/components/banner';
import { AlertIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { Link, navigate } from '../../lib/router';
import { useSession } from '../../lib/session';
import { AuthCard } from './AuthCard';

export default function Recover() {
  const { refresh } = useSession();
  const [f, setF] = useState({ secret: '', email: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ path: string }>('/api/auth/recover', { secret_key: f.secret, email: f.email });
      await refresh();
      navigate(r.path, { replace: true });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <AuthCard
      title="Get back in"
      subtitle="For whoever deployed PodKit. This turns passwords back on and lets you choose a new one."
      footer={
        <Link href="/admin/login" className="text-kumo-link hover:underline">
          Back to sign in
        </Link>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-5">
        {error && <Banner variant="error" icon={<AlertIcon size={16} />} description={error} />}
        <Input
          label="Deployment secret key"
          size="lg"
          type="password"
          autoComplete="off"
          required
          value={f.secret}
          onChange={(e) => setF({ ...f, secret: e.target.value })}
          description="The SECRET_KEY you set when you deployed PodKit."
        />
        <Input label="Your admin account’s email" size="lg" type="email" autoComplete="email" required value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        <Button type="submit" variant="primary" size="lg" className="w-full justify-center" loading={busy} disabled={!f.secret || !f.email.trim()}>
          Continue
        </Button>
      </form>
    </AuthCard>
  );
}
