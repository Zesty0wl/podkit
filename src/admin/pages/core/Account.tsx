import { useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { api } from '../../lib/api';
import { Link } from '../../lib/router';
import { useSession } from '../../lib/session';
import { notify } from '../../components/toast';
import { PageHeader, Section } from '../../components/ui';

const ROLE_LABEL = { admin: 'Admin', editor: 'Editor', report: 'Reports only' } as const;

export default function Account() {
  const { session, refresh } = useSession();
  const me = session.user!;
  const [profile, setProfile] = useState({ username: me.username, email: me.email });
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [busy, setBusy] = useState<'profile' | 'password' | 'sessions' | null>(null);

  const saveProfile = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('profile');
    try {
      await api.patch('/api/auth/profile', profile);
      await refresh();
      notify.success('Profile saved');
    } catch (err) {
      notify.error(err, 'Not saved');
    } finally {
      setBusy(null);
    }
  };

  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (pw.next !== pw.confirm) {
      notify.error('The new passwords don’t match.', 'Not changed');
      return;
    }
    setBusy('password');
    try {
      await api.post('/api/auth/password', { current_password: pw.current, new_password: pw.next });
      setPw({ current: '', next: '', confirm: '' });
      notify.success('Password changed', 'Other devices have been signed out.');
    } catch (err) {
      notify.error(err, 'Not changed');
    } finally {
      setBusy(null);
    }
  };

  const signOutOthers = async () => {
    setBusy('sessions');
    try {
      await api.post('/api/auth/sessions/revoke-others');
      notify.success('Signed out of every other device');
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(null);
    }
  };

  const profileDirty = profile.username !== me.username || profile.email !== me.email;

  return (
    <>
      <PageHeader title="Your account" description={`Signed in as ${me.email} · ${ROLE_LABEL[me.role]}`} />
      <div className="grid gap-5 lg:grid-cols-2">
        <Section title="Profile">
          <form onSubmit={saveProfile} className="space-y-4">
            <Input label="Display name" autoComplete="nickname" value={profile.username} onChange={(e) => setProfile({ ...profile, username: e.target.value })} />
            <Input label="Email" type="email" autoComplete="email" value={profile.email} onChange={(e) => setProfile({ ...profile, email: e.target.value })} description="You sign in with this." />
            <Button type="submit" variant="primary" loading={busy === 'profile'} disabled={!profileDirty}>
              Save profile
            </Button>
          </form>
        </Section>
        <Section
          title="Password"
          description={
            <>
              Changing it signs you out of other devices. API tokens keep working
              {me.role === 'admin' ? (
                <>
                  : revoke them on the <Link href="/admin/mcp">MCP page</Link> if you need to.
                </>
              ) : (
                '; ask an admin to revoke yours if you need to.'
              )}
            </>
          }
        >
          <form onSubmit={changePassword} className="space-y-4">
            <input type="text" autoComplete="username" value={me.email} readOnly hidden />
            <Input label="Current password" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
            <Input label="New password" type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} description="At least 10 characters." />
            <Input label="Confirm new password" type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
            <Button type="submit" variant="primary" loading={busy === 'password'} disabled={!pw.current || pw.next.length < 10 || !pw.confirm}>
              Change password
            </Button>
          </form>
        </Section>
        <Section title="Devices" description="Sign out of PodKit everywhere except this browser, for example after using a shared computer.">
          <Button loading={busy === 'sessions'} onClick={signOutOthers}>
            Sign out other devices
          </Button>
        </Section>
      </div>
    </>
  );
}
