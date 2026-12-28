import { useState, type FormEvent } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { KebabHorizontalIcon, XIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { Link } from '../../lib/router';
import { useSession, type Methods, type Role } from '../../lib/session';
import { useConfirm } from '../../components/ConfirmDialog';
import { formatDateTime, relativeTime } from '../../components/format';
import { notify } from '../../components/toast';
import { ErrorState, Loading, PageHeader } from '../../components/ui';
import { SignInSettings } from './SignInSettings';
import { PROVIDER_NAME, type Provider } from './sign-in-ui';
import { SettingsPage } from './settings-ui';

interface UserRow {
  id: number;
  username: string;
  email: string;
  role: Role;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
  has_password: boolean;
  providers: Provider[];
  pending_link: { purpose: 'invite' | 'reset'; expires_at: string } | null;
}

interface LinkInfo {
  url: string;
  purpose: 'invite' | 'reset';
  expires_at: string;
  /** PodKit sent it to them. */
  emailed: boolean;
}

const ROLES: { value: Role; label: string; help: string }[] = [
  { value: 'admin', label: 'Admin', help: 'Everything, including settings, users and backups.' },
  { value: 'editor', label: 'Editor', help: 'Episodes, transcripts, AI insights and social posts.' },
  { value: 'report', label: 'Reports only', help: 'Read-only: the dashboard, stats and episodes.' },
];
const ROLE_LABEL = Object.fromEntries(ROLES.map((r) => [r.value, r.label])) as Record<Role, string>;

/** Signed-in status that needs attention; nothing for an ordinary active account. */
function statusOf(u: UserRow, on: Methods): { label: string; variant: 'warning' | 'neutral' } | null {
  if (!u.is_active) return { label: 'Deactivated', variant: 'neutral' };
  if (u.pending_link) return u.last_login_at ? { label: 'New link sent', variant: 'neutral' } : { label: 'Invited', variant: 'warning' };
  if (!on.email && !(on.password && u.has_password) && !u.providers.some((p) => on[p])) return { label: 'Can’t sign in yet', variant: 'warning' };
  return null;
}

/** "Google, password": the ways this person can sign in now, besides emailed codes. */
function waysIn(u: UserRow, on: Methods): string {
  return [...u.providers.filter((p) => on[p]).map((p) => PROVIDER_NAME[p]), ...(on.password && u.has_password ? ['Password'] : [])].join(', ');
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

function RolePicker({ value, onChange }: { value: Role; onChange: (r: Role) => void }) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 text-base font-medium text-kumo-default">Role</legend>
      <div role="radiogroup" aria-label="Role" className="flex flex-col gap-2">
        {ROLES.map((r) => {
          const on = r.value === value;
          return (
            <button
              key={r.value}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onChange(r.value)}
              className={`flex flex-col gap-0.5 rounded-lg px-4 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-focus ${
                on ? 'bg-kumo-base ring-2 ring-kumo-brand' : 'bg-kumo-base ring ring-kumo-line hover:bg-kumo-tint'
              }`}
            >
              <span className="font-medium text-kumo-strong">{r.label}</span>
              <span className="text-sm text-kumo-subtle">{r.help}</span>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

function DialogHeader({ title }: { title: string }) {
  return (
    <div className="mb-5 flex items-start justify-between gap-4">
      <Dialog.Title className="text-xl font-semibold text-kumo-strong">{title}</Dialog.Title>
      <Dialog.Close render={(p) => <Button {...p} variant="ghost" shape="square" icon={<XIcon size={16} />} aria-label="Close" />} />
    </div>
  );
}

function LinkDialog({ link, name, onClose }: { link: LinkInfo | null; name: string; onClose: () => void }) {
  return (
    <Dialog.Root open={!!link} onOpenChange={(o: boolean) => !o && onClose()}>
      <Dialog size="lg" className="p-6">
        <DialogHeader title={link?.purpose === 'invite' ? `Invite link for ${name}` : `Sign-in link for ${name}`} />
        <Dialog.Description className="mb-4 text-base text-kumo-default">
          {link?.emailed ? `PodKit has emailed this link to ${name}. You can copy it too, in case it doesn’t arrive.` : `Copy this link and send it to ${name} yourself.`}
        </Dialog.Description>
        {link && <ClipboardText size="base" text={link.url} />}
        <p className="mt-3 text-sm text-kumo-subtle">
          It works once, expires {link ? formatDateTime(link.expires_at) : ''} and won't be shown again.
          {link?.purpose === 'reset' && (
            <>
              {' '}
              Using it signs {name} out everywhere, but their API tokens keep working: revoke them on the{' '}
              <Link href="/admin/mcp" className="text-kumo-link hover:underline">
                MCP page
              </Link>{' '}
              if they might be compromised.
            </>
          )}
        </p>
        <div className="mt-6 flex justify-end">
          <Dialog.Close render={(p) => <Button {...p} variant="primary">Done</Button>} />
        </div>
      </Dialog>
    </Dialog.Root>
  );
}

function UserDialog({ user, open, onClose, onSaved }: { user: UserRow | null; open: boolean; onClose: () => void; onSaved: (u: UserRow, link: LinkInfo | null) => void }) {
  const [f, setF] = useState({ username: user?.username ?? '', email: user?.email ?? '', role: (user?.role ?? 'editor') as Role, password: '' });
  const [withPassword, setWithPassword] = useState(false);
  const { session } = useSession();
  const passwords = session.sign_in.password;
  const self = user?.id === session.user?.id;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (user) {
        const body: Record<string, unknown> = { username: f.username, email: f.email, role: f.role };
        if (f.password) body.password = f.password;
        const r = await api.patch<{ user: UserRow }>(`/api/users/${user.id}`, body);
        onSaved(r.user, null);
      } else {
        const r = await api.post<{ user: UserRow; link: LinkInfo | null }>('/api/users', {
          username: f.username,
          email: f.email,
          role: f.role,
          ...(withPassword ? { password: f.password } : {}),
        });
        onSaved(r.user, r.link);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog.Root open={open} onOpenChange={(o: boolean) => !o && onClose()}>
      <Dialog size="lg" className="max-h-[90dvh] overflow-y-auto p-6">
        <DialogHeader title={user ? `Edit ${user.username}` : 'Add a user'} />
        <form onSubmit={submit} className="flex flex-col gap-5">
          {error && <Banner variant="error" description={error} />}
          <div className="grid gap-4 sm:grid-cols-2">
            <Input label="Name" autoComplete="off" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} />
            <Input label="Email" type="email" autoComplete="off" value={f.email} disabled={self} onChange={(e) => setF({ ...f, email: e.target.value })} />
          </div>
          {self ? (
            <p className="-mt-2 text-sm text-kumo-subtle">Change your own email and password on your Account page.</p>
          ) : (
            user && f.email.trim().toLowerCase() !== user.email.toLowerCase() && <p className="-mt-2 text-sm text-kumo-subtle">A new email signs them out and disconnects their Google and Apple accounts.</p>
          )}
          <RolePicker value={f.role} onChange={(role) => setF({ ...f, role })} />
          {!passwords || self ? null : user ? (
            <Input
              label="New password"
              type="password"
              autoComplete="new-password"
              value={f.password}
              onChange={(e) => setF({ ...f, password: e.target.value })}
              description="Leave empty to keep the current one; a new link is usually better. A new password signs them out everywhere."
            />
          ) : (
            <div className="flex flex-col gap-3 rounded-lg bg-kumo-recessed p-4">
              <div className="flex items-center justify-between gap-4">
                <label htmlFor="user-set-password" className="min-w-0">
                  <span className="block text-base text-kumo-strong">Set a password now</span>
                  <span className="block text-sm text-kumo-subtle">Otherwise they get an invite link and choose how they sign in.</span>
                </label>
                <Switch id="user-set-password" checked={withPassword} onCheckedChange={(v: boolean) => setWithPassword(v)} aria-label="Set a password now" />
              </div>
              {withPassword && (
                <Input
                  aria-label="Password"
                  placeholder="At least 10 characters"
                  type="password"
                  autoComplete="new-password"
                  value={f.password}
                  onChange={(e) => setF({ ...f, password: e.target.value })}
                />
              )}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <Dialog.Close render={(p) => <Button {...p} variant="secondary">Cancel</Button>} />
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              disabled={!f.username.trim() || !f.email.trim() || (!user && withPassword && f.password.length < 10)}
            >
              {user ? 'Save' : withPassword ? 'Add user' : 'Add and invite'}
            </Button>
          </div>
        </form>
      </Dialog>
    </Dialog.Root>
  );
}

export default function Users() {
  const { data, error, loading, reload, setData } = useApi<{ users: UserRow[]; me: number }>('/api/users');
  const [editing, setEditing] = useState<UserRow | 'new' | null>(null);
  const [link, setLink] = useState<{ link: LinkInfo; name: string } | null>(null);
  const [confirmEl, confirm] = useConfirm();
  const { session } = useSession();
  const on = session.sign_in;

  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return loading ? <Loading /> : null;

  const replace = (u: UserRow) => setData({ ...data, users: data.users.some((x) => x.id === u.id) ? data.users.map((x) => (x.id === u.id ? u : x)) : [...data.users, u] });

  const act = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      notify.error(e);
    }
  };

  const newLink = (u: UserRow) =>
    act(async () => {
      const r = await api.post<{ link: LinkInfo; user: UserRow }>(`/api/users/${u.id}/link`);
      replace(r.user);
      setLink({ link: r.link, name: u.username });
    });

  const toggleActive = (u: UserRow) =>
    act(async () => {
      if (u.is_active) {
        const ok = await confirm({
          title: `Deactivate ${u.username}?`,
          description: 'They are signed out everywhere and their API tokens stop working. You can reactivate them later.',
          confirmLabel: 'Deactivate',
          destructive: true,
        });
        if (!ok) return;
      }
      replace((await api.patch<{ user: UserRow }>(`/api/users/${u.id}`, { is_active: !u.is_active })).user);
      notify.success(u.is_active ? `${u.username} deactivated` : `${u.username} reactivated`);
    });

  const remove = (u: UserRow) =>
    act(async () => {
      const ok = await confirm({
        title: `Delete ${u.username}?`,
        description: 'Their account, sessions and API tokens are removed. Their past activity stays in the log.',
        confirmLabel: 'Delete user',
        destructive: true,
      });
      if (!ok) return;
      await api.del(`/api/users/${u.id}`);
      setData({ ...data, users: data.users.filter((x) => x.id !== u.id) });
      notify.success(`${u.username} deleted`);
    });

  const signOutEverywhere = (u: UserRow) =>
    act(async () => {
      await api.post(`/api/users/${u.id}/sessions/revoke`);
      notify.success(`${u.username} has been signed out everywhere`);
    });

  // Admins first, then by name.
  const order: Role[] = ['admin', 'editor', 'report'];
  const users = [...data.users].sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role) || a.username.localeCompare(b.username));

  return (
    <SettingsPage
      header={
        <PageHeader
          title="Users"
          description={on.email ? 'People who can sign in to this console. PodKit emails their invites.' : 'People who can sign in to this console. You share invite links yourself.'}
          actions={
            <Button variant="primary" onClick={() => setEditing('new')}>
              Add user
            </Button>
          }
        />
      }
    >
      {confirmEl}
      <ul className="divide-y divide-kumo-line rounded-xl bg-kumo-base ring ring-kumo-line">
        {users.map((u) => {
          const me = u.id === data.me;
          const status = statusOf(u, on);
          const ways = waysIn(u, on);
          return (
            <li key={u.id} className="group relative flex items-center gap-4 px-5 py-4 transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-kumo-tint sm:px-6">
              <span
                aria-hidden
                className={`flex size-10 shrink-0 items-center justify-center rounded-full bg-kumo-recessed text-sm font-medium text-kumo-default ring ring-kumo-line ${u.is_active ? '' : 'opacity-50'}`}
              >
                {initials(u.username)}
              </span>
              <div className={`flex min-w-0 flex-1 flex-col gap-0.5 ${u.is_active ? '' : 'opacity-60'}`}>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <button
                    type="button"
                    onClick={() => setEditing(u)}
                    className="truncate text-left font-medium text-kumo-strong after:absolute after:inset-0 after:content-[''] group-hover:underline focus-visible:outline-none"
                  >
                    {u.username}
                  </button>
                  {me && <span className="text-sm text-kumo-subtle">You</span>}
                  {status && <Badge variant={status.variant}>{status.label}</Badge>}
                </div>
                <span className="truncate text-sm text-kumo-subtle">
                  {u.email}
                  {ways && ` · ${ways}`}
                </span>
              </div>
              <div className={`hidden shrink-0 flex-col items-end gap-0.5 text-right sm:flex ${u.is_active ? '' : 'opacity-60'}`}>
                <span className="text-sm text-kumo-default">{ROLE_LABEL[u.role]}</span>
                <span className="text-xs text-kumo-subtle" title={u.last_login_at ? formatDateTime(u.last_login_at) : undefined}>
                  {u.last_login_at ? `Signed in ${relativeTime(u.last_login_at)}` : 'Never signed in'}
                </span>
              </div>
              <div className="relative z-10 shrink-0">
                <DropdownMenu>
                  <DropdownMenu.Trigger
                    render={<Button variant="ghost" shape="square" icon={<KebabHorizontalIcon size={16} />} aria-label={`More actions for ${u.username}`} title="More" />}
                  />
                  <DropdownMenu.Content align="end">
                    <DropdownMenu.Item onClick={() => setEditing(u)}>Edit…</DropdownMenu.Item>
                    {!me && u.is_active && (
                      <DropdownMenu.Item onClick={() => newLink(u)}>{u.last_login_at ? 'Create sign-in link' : 'Create new invite link'}</DropdownMenu.Item>
                    )}
                    {!me && <DropdownMenu.Item onClick={() => signOutEverywhere(u)}>Sign out everywhere</DropdownMenu.Item>}
                    {!me && (
                      <>
                        <DropdownMenu.Separator />
                        <DropdownMenu.Item onClick={() => toggleActive(u)}>{u.is_active ? 'Deactivate…' : 'Reactivate'}</DropdownMenu.Item>
                        <DropdownMenu.Item variant="danger" onClick={() => remove(u)}>
                          Delete…
                        </DropdownMenu.Item>
                      </>
                    )}
                  </DropdownMenu.Content>
                </DropdownMenu>
              </div>
            </li>
          );
        })}
      </ul>
      <SignInSettings />
      {editing && (
        <UserDialog
          key={editing === 'new' ? 'new' : editing.id}
          open
          user={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(u, l) => {
            replace(u);
            setEditing(null);
            if (l) setLink({ link: l, name: u.username });
            else notify.success('User saved');
          }}
        />
      )}
      <LinkDialog link={link?.link ?? null} name={link?.name ?? ''} onClose={() => setLink(null)} />
    </SettingsPage>
  );
}
