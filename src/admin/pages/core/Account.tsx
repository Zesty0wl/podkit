import { useEffect, useState, type FormEvent } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { Input } from '@cloudflare/kumo/components/input';
import { AlertIcon } from '../../components/icons';
import { ApiError, api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { Link, setSearchParams, useSearchParams } from '../../lib/router';
import { useSession } from '../../lib/session';
import { useConfirm } from '../../components/ConfirmDialog';
import { notify } from '../../components/toast';
import { ErrorState, PageHeader } from '../../components/ui';
import { useConfirmIdentity, type AccountInfo } from './ConfirmIdentity';
import { GroupActions, RowValue, SettingsGroup, SettingsPage, SettingsRow, When } from './settings-ui';
import { CodeForm, PROVIDERS, PROVIDER_NAME, problemText, startProvider, type Provider } from './sign-in-ui';

const ROLE_LABEL = { admin: 'Admin', editor: 'Editor', report: 'Reports only' } as const;
const METHOD_LABEL: Record<string, string> = { password: 'a password', google: 'Google', apple: 'Apple', email: 'an emailed code', link: 'a one-time link' };

/** "Safari on macOS" */
function deviceName(ua: string | null): string {
  const s = ua ?? '';
  const browser = /Edg\//.test(s) ? 'Edge' : /Firefox\/|FxiOS/.test(s) ? 'Firefox' : /Chrome\/|CriOS/.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'Browser';
  const os = /iPhone/.test(s) ? 'iPhone' : /iPad/.test(s) ? 'iPad' : /Android/.test(s) ? 'Android' : /Mac OS X/.test(s) ? 'Mac' : /Windows/.test(s) ? 'Windows' : /Linux/.test(s) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

export default function Account() {
  const { session, refresh } = useSession();
  const me = session.user!;
  const on = session.sign_in;
  const sp = useSearchParams();
  const account = useApi<AccountInfo>('/api/auth/account');
  const [confirmIdentityEl, withProof] = useConfirmIdentity(account.data ?? null);
  const [confirmEl, confirm] = useConfirm();
  const [username, setUsername] = useState(me.username);
  const [email, setEmail] = useState(me.email);
  const [emailCode, setEmailCode] = useState<{ id: string; email: string } | null>(null);
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [busy, setBusy] = useState<'profile' | 'email' | 'password' | 'sessions' | null>(null);
  const [problem] = useState(() => problemText(sp));

  // Back from Google or Apple after confirming.
  useEffect(() => {
    if (!sp.get('confirmed') && !sp.get('problem') && !sp.get('connected')) return;
    if (sp.get('confirmed')) notify.success('Thanks, that’s confirmed', 'You can make the change now.');
    const added = PROVIDER_NAME[sp.get('connected') as Provider];
    if (added) notify.success(`${added} is connected`);
    setSearchParams({ confirmed: null, connected: null, problem: null, provider: null });
  }, [sp]);

  if (account.error) return <ErrorState error={account.error} retry={account.reload} />;
  const info = account.data;

  const during = async (what: typeof busy, fn: () => Promise<void>) => {
    setBusy(what);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  };

  const saveProfile = (e: FormEvent) => {
    e.preventDefault();
    void during('profile', async () => {
      try {
        await api.patch('/api/auth/profile', { username });
        await refresh();
        notify.success('Name saved');
      } catch (err) {
        notify.error(err, 'Not saved');
      }
    });
  };

  const emailChanged = async (to: string) => {
    await refresh();
    setEmailCode(null);
    setEmail(to);
    notify.success('Email changed');
  };

  const changeEmail = (e: FormEvent) => {
    e.preventDefault();
    void during('email', () =>
      withProof(async () => {
        const to = email.trim();
        const r = await api.post<{ changed: boolean; id?: string }>('/api/auth/email-change', { email: to });
        if (r.changed) await emailChanged(to);
        else setEmailCode({ id: r.id!, email: to });
      }),
    );
  };

  const changePassword = (e: FormEvent) => {
    e.preventDefault();
    void during('password', () =>
      withProof(async () => {
        await api.post('/api/auth/password', { current_password: pw.current, new_password: pw.next });
        setPw({ current: '', next: '', confirm: '' });
        account.reload();
        notify.success(info?.has_password ? 'Password changed' : 'Password set', 'Other devices have been signed out.');
      }),
    );
  };

  // The server checks too; asking here first saves a trip to Google or Apple that would be refused.
  const connect = (p: Provider) =>
    withProof(async () => {
      const now = await api.get<AccountInfo>('/api/auth/account');
      if (!now.recent) throw new ApiError(403, 'Confirm it’s you first', { code: 'confirm_identity' });
      startProvider(p, { intent: 'connect', next: `/admin/account?connected=${p}` });
    });

  const disconnect = async (p: Provider) => {
    const ok = await confirm({ title: `Disconnect ${PROVIDER_NAME[p]}?`, description: `You won’t be able to sign in with this ${PROVIDER_NAME[p]} account.`, confirmLabel: 'Disconnect', destructive: true });
    if (!ok) return;
    await withProof(async () => {
      await api.del(`/api/auth/identities/${p}`);
      account.reload();
      notify.success(`${PROVIDER_NAME[p]} disconnected`);
    });
  };

  const signOut = async (id: string) => {
    try {
      await api.del(`/api/auth/sessions/${id}`);
      notify.success('Device signed out');
    } catch (err) {
      notify.error(err);
    }
    account.reload();
  };

  const signOutOthers = () =>
    void during('sessions', async () => {
      try {
        await api.post('/api/auth/sessions/revoke-others');
        account.reload();
        notify.success('Signed out of every other device');
      } catch (err) {
        notify.error(err);
      }
    });

  const mismatch = !!pw.confirm && pw.next !== pw.confirm;
  const tooShort = !!pw.next && pw.next.length < 10;
  const shown = PROVIDERS.filter((p) => on[p] || info?.identities.some((i) => i.provider === p));

  return (
    <SettingsPage
      header={
        <PageHeader
          title="Your account"
          description={`Signed in as ${me.email}, with ${me.role === 'report' ? 'read-only access' : `${ROLE_LABEL[me.role].toLowerCase()} access`}.`}
        />
      }
    >
      {confirmEl}
      {confirmIdentityEl}
      {problem && <Banner variant="error" icon={<AlertIcon size={16} />} description={problem} />}
      <Dialog.Root open={!!emailCode} onOpenChange={(o: boolean) => !o && setEmailCode(null)}>
        <Dialog size="base" className="p-6">
          <Dialog.Title className="text-lg font-semibold">Check your new address</Dialog.Title>
          <Dialog.Description className="mt-2 mb-5 text-sm text-kumo-subtle">We’ve sent a code to {emailCode?.email}. Your email changes once you’ve typed it here.</Dialog.Description>
          {emailCode && (
            <CodeForm
              label="Six-digit code"
              submitLabel="Change email"
              onCode={async (code) => {
                await api.post('/api/auth/email-change/verify', { id: emailCode.id, code });
                await emailChanged(emailCode.email);
              }}
              onRestart={() => setEmailCode(null)}
            />
          )}
        </Dialog>
      </Dialog.Root>

      <SettingsGroup title="Profile">
        <form onSubmit={saveProfile}>
          <SettingsRow label="Name" help="Shown in the activity log." htmlFor="acct-name">
            <div className="flex w-full gap-2 sm:w-96">
              <Input id="acct-name" className="min-w-0 flex-1" autoComplete="nickname" value={username} onChange={(e) => setUsername(e.target.value)} />
              <Button type="submit" variant="secondary" loading={busy === 'profile'} disabled={!username.trim() || username === me.username}>
                Save
              </Button>
            </div>
          </SettingsRow>
        </form>
        <form onSubmit={changeEmail}>
          <SettingsRow label="Email" help={on.email ? 'Sign-in codes go here.' : 'You sign in with this.'} htmlFor="acct-email">
            <div className="flex w-full gap-2 sm:w-96">
              <Input id="acct-email" className="min-w-0 flex-1" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
              <Button type="submit" variant="secondary" loading={busy === 'email'} disabled={!email.trim() || email.trim().toLowerCase() === me.email.toLowerCase()}>
                Change
              </Button>
            </div>
          </SettingsRow>
        </form>
        <SettingsRow label="Role" help={me.role === 'admin' ? undefined : 'Only an admin can change it.'}>
          <RowValue>{ROLE_LABEL[me.role]}</RowValue>
        </SettingsRow>
      </SettingsGroup>

      {info && shown.length > 0 && (
        <SettingsGroup title="Connected accounts" description="Sign in with these too, even if they use a different email address.">
          {shown.map((p) => {
            const i = info.identities.find((x) => x.provider === p);
            return (
              <SettingsRow key={p} label={PROVIDER_NAME[p]} help={i ? `${i.email ?? 'Connected'}${on[p] ? '' : ' (turned off by an admin)'}` : 'Not connected'}>
                {i ? (
                  <Button variant="secondary" onClick={() => void disconnect(p)}>
                    Disconnect
                  </Button>
                ) : (
                  <Button variant="secondary" onClick={() => void connect(p)}>
                    Connect
                  </Button>
                )}
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      )}

      {info && on.password && (
        <form onSubmit={changePassword}>
          <SettingsGroup
            title="Password"
            description={
              <>
                {info.has_password ? 'Changing it' : 'Setting one'} signs you out of your other devices. API tokens keep working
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
            {info.has_password && (
              <SettingsRow label="Current password" htmlFor="acct-pw-current" field>
                <Input id="acct-pw-current" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
              </SettingsRow>
            )}
            <SettingsRow label="New password" help="At least 10 characters." htmlFor="acct-pw-new" field>
              <Input id="acct-pw-new" type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} variant={tooShort ? 'error' : 'default'} />
            </SettingsRow>
            <SettingsRow label="Confirm new password" htmlFor="acct-pw-confirm" field>
              <div>
                <Input
                  id="acct-pw-confirm"
                  className="w-full"
                  type="password"
                  autoComplete="new-password"
                  value={pw.confirm}
                  onChange={(e) => setPw({ ...pw, confirm: e.target.value })}
                  variant={mismatch ? 'error' : 'default'}
                />
                {mismatch && <p className="mt-1.5 text-sm text-kumo-danger">The passwords don’t match.</p>}
              </div>
            </SettingsRow>
            <GroupActions>
              <Button type="submit" variant="primary" loading={busy === 'password'} disabled={(info.has_password && !pw.current) || pw.next.length < 10 || !pw.confirm || mismatch}>
                {info.has_password ? 'Change password' : 'Set password'}
              </Button>
            </GroupActions>
          </SettingsGroup>
        </form>
      )}

      {info && (
        <SettingsGroup
          title="Devices"
          description="Where you’re signed in to PodKit."
          actions={
            info.sessions.length > 1 && (
              <Button variant="secondary" loading={busy === 'sessions'} onClick={signOutOthers}>
                Sign out other devices
              </Button>
            )
          }
        >
          {info.sessions.map((s) => (
            <SettingsRow
              key={s.id}
              label={
                <span className="flex flex-wrap items-center gap-2">
                  {deviceName(s.user_agent)}
                  {s.current && <Badge variant="neutral">This device</Badge>}
                </span>
              }
              help={
                <>
                  Signed in with {METHOD_LABEL[s.method] ?? s.method} <When iso={s.created_at} className="lowercase" />
                  {s.ip && ` · ${s.ip}`}
                </>
              }
            >
              {!s.current && (
                <Button variant="secondary" aria-label={`Sign out ${deviceName(s.user_agent)}`} onClick={() => void signOut(s.id)}>
                  Sign out
                </Button>
              )}
            </SettingsRow>
          ))}
        </SettingsGroup>
      )}
    </SettingsPage>
  );
}
