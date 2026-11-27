import { useState, type FormEvent } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { DotsThree, Key, PencilSimple, Plus, SignOut, Trash, UserMinus, UserPlus, X } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { Link } from '../../lib/router';
import type { Role } from '../../lib/session';
import { useConfirm } from '../../components/ConfirmDialog';
import { formatDateTime, relativeTime } from '../../components/format';
import { notify } from '../../components/toast';
import { ErrorState, FieldLabel, Loading, PageHeader } from '../../components/ui';

interface UserRow {
  id: number;
  username: string;
  email: string;
  role: Role;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
  has_password: boolean;
  pending_link: { purpose: 'invite' | 'reset'; expires_at: string } | null;
}

interface LinkInfo {
  url: string;
  purpose: 'invite' | 'reset';
  expires_at: string;
}

const ROLE_HELP: Record<Role, string> = {
  admin: 'Everything, including settings, users and backups',
  editor: 'Episodes, transcripts, AI and social posts',
  report: 'Read-only: dashboard, stats and episodes',
};
const ROLE_LABEL: Record<Role, string> = { admin: 'Admin', editor: 'Editor', report: 'Reports only' };

function RoleSelect({ value, onChange, disabled }: { value: Role; onChange: (r: Role) => void; disabled?: boolean }) {
  return (
    <div>
      <FieldLabel htmlFor="role">Role</FieldLabel>
      <select
        id="role"
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value as Role)}
        className="h-9 w-full rounded-lg border border-kumo-line bg-kumo-base px-2 text-sm text-kumo-default disabled:opacity-60"
      >
        {(Object.keys(ROLE_LABEL) as Role[]).map((r) => (
          <option key={r} value={r}>
            {ROLE_LABEL[r]}
          </option>
        ))}
      </select>
      <p className="mt-1 text-xs text-kumo-subtle">{ROLE_HELP[value]}</p>
    </div>
  );
}

function LinkDialog({ link, name, onClose }: { link: LinkInfo | null; name: string; onClose: () => void }) {
  return (
    <Dialog.Root open={!!link} onOpenChange={(o: boolean) => !o && onClose()}>
      <Dialog size="lg" className="p-6">
        <div className="mb-3 flex items-start justify-between gap-4">
          <Dialog.Title className="text-lg font-semibold">{link?.purpose === 'invite' ? `Invite link for ${name}` : `Password reset link for ${name}`}</Dialog.Title>
          <Dialog.Close render={(p) => <Button {...p} variant="ghost" shape="square" icon={X} aria-label="Close" />} />
        </div>
        <Dialog.Description className="mb-4 text-sm text-kumo-subtle">
          PodKit doesn't send email. Copy this link and send it to {name} yourself. It works once and expires {link ? formatDateTime(link.expires_at) : ''}. It
          won't be shown again.
          {link?.purpose === 'reset' && (
            <>
              {' '}
              Setting a new password signs {name} out everywhere, but their API tokens keep working: revoke them on the <Link href="/admin/mcp">MCP page</Link> if
              they might be compromised.
            </>
          )}
        </Dialog.Description>
        {link && <ClipboardText text={link.url} />}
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
      <Dialog size="lg" className="p-6">
        <div className="mb-4 flex items-start justify-between gap-4">
          <Dialog.Title className="text-lg font-semibold">{user ? `Edit ${user.username}` : 'Add a user'}</Dialog.Title>
          <Dialog.Close render={(p) => <Button {...p} variant="ghost" shape="square" icon={X} aria-label="Close" />} />
        </div>
        <form onSubmit={submit} className="space-y-4">
          {error && (
            <p role="alert" className="text-sm text-kumo-danger">
              {error}
            </p>
          )}
          <Input label="Display name" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} />
          <Input label="Email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          <RoleSelect value={f.role} onChange={(role) => setF({ ...f, role })} />
          {user ? (
            <Input
              label="New password"
              type="password"
              autoComplete="new-password"
              value={f.password}
              onChange={(e) => setF({ ...f, password: e.target.value })}
              description={
                <>
                  Leave empty to keep the current one. A reset link is usually better. A new password signs them out everywhere; their API tokens keep working
                  until you revoke them on the <Link href="/admin/mcp">MCP page</Link>.
                </>
              }
            />
          ) : (
            <>
              <label className="flex items-center gap-2 text-sm text-kumo-default">
                <input type="checkbox" checked={withPassword} onChange={(e) => setWithPassword(e.target.checked)} />
                Set a password now instead of sending an invite link
              </label>
              {withPassword && (
                <Input label="Password" type="password" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} description="At least 10 characters." />
              )}
            </>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Dialog.Close render={(p) => <Button {...p} variant="secondary">Cancel</Button>} />
            <Button type="submit" variant="primary" loading={busy} disabled={!f.username.trim() || !f.email.trim()}>
              {user ? 'Save' : withPassword ? 'Create user' : 'Create and get invite link'}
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

  return (
    <>
      {confirmEl}
      <PageHeader
        title="Users"
        description="Who can sign in to this console. Invite links are copied and sent by you; PodKit doesn't send email."
        actions={
          <Button variant="primary" icon={UserPlus} onClick={() => setEditing('new')}>
            Add user
          </Button>
        }
      />
      <div className="overflow-x-auto rounded-xl border border-kumo-line bg-kumo-base">
        <Table>
          <Table.Header>
            <Table.Row>
              <Table.Head>User</Table.Head>
              <Table.Head>Role</Table.Head>
              <Table.Head>Status</Table.Head>
              <Table.Head>Last sign-in</Table.Head>
              <Table.Head className="w-12">
                <span className="sr-only">Actions</span>
              </Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {data.users.map((u) => {
              const me = u.id === data.me;
              return (
                <Table.Row key={u.id}>
                  <Table.Cell>
                    <div className="min-w-48">
                      <div className="font-medium text-kumo-default">
                        {u.username} {me && <span className="text-xs font-normal text-kumo-subtle">(you)</span>}
                      </div>
                      <div className="text-sm text-kumo-subtle">{u.email}</div>
                    </div>
                  </Table.Cell>
                  <Table.Cell>
                    <Badge variant={u.role === 'admin' ? 'purple' : u.role === 'editor' ? 'blue' : 'neutral'}>{ROLE_LABEL[u.role]}</Badge>
                  </Table.Cell>
                  <Table.Cell>
                    {!u.is_active ? (
                      <Badge variant="neutral">Deactivated</Badge>
                    ) : !u.has_password ? (
                      <Badge variant="warning">{u.pending_link ? 'Invited' : 'No password'}</Badge>
                    ) : u.pending_link ? (
                      <Badge variant="info">Reset pending</Badge>
                    ) : (
                      <Badge variant="success">Active</Badge>
                    )}
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap text-sm text-kumo-subtle" title={formatDateTime(u.last_login_at)}>
                    {u.last_login_at ? relativeTime(u.last_login_at) : 'Never'}
                  </Table.Cell>
                  <Table.Cell>
                    <DropdownMenu>
                      <DropdownMenu.Trigger render={<Button variant="ghost" shape="square" size="sm" icon={DotsThree} aria-label={`Actions for ${u.username}`} />} />
                      <DropdownMenu.Content>
                        <DropdownMenu.Item icon={PencilSimple} onClick={() => setEditing(u)}>
                          Edit
                        </DropdownMenu.Item>
                        {!me && u.is_active && (
                          <DropdownMenu.Item icon={Key} onClick={() => newLink(u)}>
                            {u.has_password ? 'Create password reset link' : 'Create new invite link'}
                          </DropdownMenu.Item>
                        )}
                        {!me && (
                          <DropdownMenu.Item icon={SignOut} onClick={() => signOutEverywhere(u)}>
                            Sign out everywhere
                          </DropdownMenu.Item>
                        )}
                        {!me && (
                          <DropdownMenu.Item icon={u.is_active ? UserMinus : Plus} onClick={() => toggleActive(u)}>
                            {u.is_active ? 'Deactivate' : 'Reactivate'}
                          </DropdownMenu.Item>
                        )}
                        {!me && (
                          <DropdownMenu.Item icon={Trash} variant="danger" onClick={() => remove(u)}>
                            Delete
                          </DropdownMenu.Item>
                        )}
                      </DropdownMenu.Content>
                    </DropdownMenu>
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </Table.Body>
        </Table>
      </div>
      <div className="mt-4 grid gap-2 text-sm text-kumo-subtle sm:grid-cols-3">
        {(Object.keys(ROLE_HELP) as Role[]).map((r) => (
          <p key={r}>
            <strong className="text-kumo-default">{ROLE_LABEL[r]}:</strong> {ROLE_HELP[r]}.
          </p>
        ))}
      </div>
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
    </>
  );
}

