import { useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { api } from '../../lib/api';
import { Link } from '../../lib/router';
import { useSession } from '../../lib/session';
import { notify } from '../../components/toast';
import { PageHeader } from '../../components/ui';
import { GroupActions, RowValue, SettingsGroup, SettingsPage, SettingsRow } from './settings-ui';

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
  const mismatch = !!pw.confirm && pw.next !== pw.confirm;
  const tooShort = !!pw.next && pw.next.length < 10;

  return (
    <SettingsPage
      header={
        <PageHeader
          title="Your account"
          description={`Signed in as ${me.email}, with ${me.role === 'report' ? 'read-only access' : `${ROLE_LABEL[me.role].toLowerCase()} access`}.`}
        />
      }
    >

      <form onSubmit={saveProfile}>
        <SettingsGroup title="Profile">
          <SettingsRow label="Name" help="Shown in the activity log." htmlFor="acct-name" field>
            <Input id="acct-name" autoComplete="nickname" value={profile.username} onChange={(e) => setProfile({ ...profile, username: e.target.value })} />
          </SettingsRow>
          <SettingsRow label="Email" help="You sign in with this." htmlFor="acct-email" field>
            <Input id="acct-email" type="email" autoComplete="email" value={profile.email} onChange={(e) => setProfile({ ...profile, email: e.target.value })} />
          </SettingsRow>
          <SettingsRow label="Role" help={me.role === 'admin' ? undefined : 'Only an admin can change it.'}>
            <RowValue>{ROLE_LABEL[me.role]}</RowValue>
          </SettingsRow>
          <GroupActions>
            <Button type="submit" variant="primary" loading={busy === 'profile'} disabled={!profileDirty}>
              Save profile
            </Button>
          </GroupActions>
        </SettingsGroup>
      </form>

      <form onSubmit={changePassword}>
        <SettingsGroup
          title="Password"
          description={
            <>
              Changing it signs you out of your other devices. API tokens keep working
              {me.role === 'admin' ? (
                <>
                  ; revoke them on the{' '}
                  <Link href="/admin/mcp" className="text-kumo-link hover:underline">
                    MCP page
                  </Link>{' '}
                  if you need to.
                </>
              ) : (
                '; ask an admin to revoke yours if you need to.'
              )}
            </>
          }
        >
          <input type="text" autoComplete="username" value={me.email} readOnly hidden />
          <SettingsRow label="Current password" htmlFor="acct-pw-current" field>
            <Input id="acct-pw-current" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
          </SettingsRow>
          <SettingsRow label="New password" help="At least 10 characters." htmlFor="acct-pw-new" field>
            <Input
              id="acct-pw-new"
              type="password"
              autoComplete="new-password"
              value={pw.next}
              onChange={(e) => setPw({ ...pw, next: e.target.value })}
              variant={tooShort ? 'error' : 'default'}
            />
          </SettingsRow>
          <SettingsRow label="Confirm new password" htmlFor="acct-pw-confirm" field>
            <Input
              id="acct-pw-confirm"
              type="password"
              autoComplete="new-password"
              value={pw.confirm}
              onChange={(e) => setPw({ ...pw, confirm: e.target.value })}
              variant={mismatch ? 'error' : 'default'}
            />
            {mismatch && <p className="mt-1.5 text-sm text-kumo-danger">The passwords don’t match.</p>}
          </SettingsRow>
          <GroupActions>
            <Button type="submit" variant="primary" loading={busy === 'password'} disabled={!pw.current || pw.next.length < 10 || !pw.confirm || mismatch}>
              Change password
            </Button>
          </GroupActions>
        </SettingsGroup>
      </form>

      <SettingsGroup title="Devices">
        <SettingsRow label="Other devices" help="Sign out of PodKit everywhere except this browser, for example after using a shared computer.">
          <Button variant="secondary" loading={busy === 'sessions'} onClick={signOutOthers}>
            Sign out other devices
          </Button>
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}
