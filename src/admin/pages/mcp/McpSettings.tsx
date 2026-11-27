/**
 * MCP server settings: enable switch, API tokens (create once-shown / revoke), client setup
 * snippets and the tools each role gets. Backed by /api/mcp (src/worker/mcp/admin-api.ts).
 */
import { useMemo, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { CodeBlock } from '@cloudflare/kumo/components/code';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { Empty } from '@cloudflare/kumo/components/empty';
import { Input } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Loader } from '@cloudflare/kumo/components/loader';
import { Select } from '@cloudflare/kumo/components/select';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { CheckIcon, CopyIcon, KeyIcon, PlusIcon, TrashIcon, XIcon } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { useSession } from '../../lib/session';

type Role = 'admin' | 'editor' | 'report';

interface McpToken {
  id: number;
  name: string;
  token_prefix: string;
  read_only: boolean;
  last_used_at: string | null;
  created_at: string;
  user: { id: number; username: string; role: Role; is_active: boolean } | null;
}

interface McpClient {
  id: string;
  label: string;
  lang: 'bash' | 'jsonc';
  template: string;
}

interface McpInfo {
  enabled: boolean;
  endpoint: string;
  protocol_versions: string[];
  tokens: McpToken[];
  users: { id: number; username: string; role: Role }[];
  tool_groups: Record<'read' | 'edit' | 'admin' | 'logs', string[]>;
  clients: McpClient[];
}

const ROLE_LABEL: Record<Role, string> = { admin: 'Admin', editor: 'Editor', report: 'Reporter' };

const when = (iso: string | null) =>
  iso
    ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso))
    : 'Never';

function fill(template: string, endpoint: string, token: string): string {
  return template.replaceAll('{{endpoint}}', endpoint).replaceAll('{{token}}', token);
}

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      variant="secondary"
      size="sm"
      icon={done ? CheckIcon : CopyIcon}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          /* clipboard unavailable */
        }
      }}
    >
      {done ? 'Copied' : label}
    </Button>
  );
}

function ClientSnippets({ clients, endpoint, token }: { clients: McpClient[]; endpoint: string; token: string }) {
  const [tab, setTab] = useState(clients[0]?.id ?? '');
  const current = clients.find((c) => c.id === tab) ?? clients[0];
  if (!current) return null;
  const code = fill(current.template, endpoint, token);
  return (
    <div className="flex flex-col gap-3">
      <div className="overflow-x-auto">
        <Tabs variant="segmented" size="sm" value={current.id} onValueChange={setTab} tabs={clients.map((c) => ({ value: c.id, label: c.label }))} />
      </div>
      <div className="relative min-w-0">
        <div className="overflow-x-auto rounded-md text-sm">
          <CodeBlock code={code} lang={current.lang} />
        </div>
        <div className="mt-2 flex justify-end">
          <CopyButton text={code} />
        </div>
      </div>
    </div>
  );
}

function CreateTokenDialog({
  open,
  onOpenChange,
  info,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  info: McpInfo;
  onCreated: () => void;
}) {
  const { session } = useSession();
  const [name, setName] = useState('');
  const [userId, setUserId] = useState<number | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ token: McpToken; raw: string } | null>(null);

  const owner = userId ?? session.user?.id ?? info.users[0]?.id ?? null;
  const ownerUser = info.users.find((u) => u.id === owner);

  const reset = () => {
    setName('');
    setUserId(null);
    setReadOnly(false);
    setError(null);
    setCreated(null);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ token: McpToken; raw_token: string }>('/api/mcp/tokens', {
        name: name.trim() || 'MCP client',
        user_id: owner,
        read_only: readOnly,
      });
      setCreated({ token: res.token, raw: res.raw_token });
      onCreated();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(o: boolean) => {
        onOpenChange(o);
        if (!o) reset();
      }}
    >
      <Dialog size="lg" className="p-6">
        <div className="mb-4 flex items-start justify-between gap-4">
          <Dialog.Title className="text-xl font-semibold">{created ? 'Token created' : 'Create an access token'}</Dialog.Title>
          <Dialog.Close render={(p) => <Button {...p} variant="ghost" shape="square" icon={XIcon} aria-label="Close" />} />
        </div>

        {created ? (
          <div className="flex flex-col gap-4">
            <Banner variant="alert" title="Copy it now" description="This is the only time the full token is shown. PodKit stores only a hash of it." />
            <ClipboardText text={created.raw} />
            <p className="text-sm text-kumo-subtle">
              It acts as <strong>{created.token.user?.username}</strong>
              {created.token.read_only ? ' with read-only access (analytics only).' : ` with their ${ROLE_LABEL[created.token.user?.role ?? 'report'].toLowerCase()} access.`}
            </p>
            <ClientSnippets clients={info.clients} endpoint={info.endpoint} token={created.raw} />
            <div className="flex justify-end">
              <Dialog.Close render={(p) => <Button {...p} variant="primary">Done</Button>} />
            </div>
          </div>
        ) : (
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <Dialog.Description className="text-sm text-kumo-subtle">
              A token acts as the user you choose. Reporters get the analytics tools; editors also get episode tools;
              admins also get podcast settings, YouTube and raw log tools.
            </Dialog.Description>
            <Input label="Name" placeholder="e.g. Laptop, office desktop" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            <Select<number>
              label="Acts as"
              value={owner ?? undefined}
              onValueChange={(v) => setUserId(v as number)}
              renderValue={(v) => {
                const u = info.users.find((x) => x.id === v);
                return u ? `${u.username} (${ROLE_LABEL[u.role]})` : 'Choose a user';
              }}
            >
              {info.users.map((u) => (
                <Select.Option key={u.id} value={u.id}>
                  {u.username} ({ROLE_LABEL[u.role]})
                </Select.Option>
              ))}
            </Select>
            <Checkbox
              label="Read-only: analytics tools only, whatever the user's role"
              checked={readOnly}
              onCheckedChange={(c: boolean) => setReadOnly(!!c)}
            />
            {readOnly && ownerUser?.role === 'admin' && (
              <p className="text-sm text-kumo-subtle">A read-only admin token can still read the raw logs, which include listener IPs (masked unless asked for).</p>
            )}
            {error && <Banner variant="error" title="Couldn't create the token" description={error} />}
            <div className="flex justify-end gap-2">
              <Dialog.Close render={(p) => <Button {...p} variant="secondary">Cancel</Button>} />
              <Button type="submit" variant="primary" loading={busy} disabled={!owner}>
                Create token
              </Button>
            </div>
          </form>
        )}
      </Dialog>
    </Dialog.Root>
  );
}

function RevokeDialog({ token, onClose, onRevoked }: { token: McpToken | null; onClose: () => void; onRevoked: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog.Root
      role="alertdialog"
      open={!!token}
      onOpenChange={(o: boolean) => {
        if (!o) {
          setError(null);
          onClose();
        }
      }}
    >
      <Dialog size="base" className="p-6">
        <Dialog.Title className="mb-2 text-lg font-semibold">Revoke “{token?.name}”?</Dialog.Title>
        <Dialog.Description className="text-sm text-kumo-subtle">
          Clients using this token stop working immediately. This can't be undone; create a new token if you need access again.
        </Dialog.Description>
        {error && <Banner className="mt-3" variant="error" title="Couldn't revoke the token" description={error} />}
        <div className="mt-6 flex justify-end gap-2">
          <Dialog.Close render={(p) => <Button {...p} variant="secondary">Cancel</Button>} />
          <Button
            variant="destructive"
            loading={busy}
            onClick={async () => {
              if (!token) return;
              setBusy(true);
              try {
                await api.del(`/api/mcp/tokens/${token.id}`);
                onRevoked();
                onClose();
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            Revoke
          </Button>
        </div>
      </Dialog>
    </Dialog.Root>
  );
}

function ToolList({ names }: { names: string[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {names.map((n) => (
        <code key={n} className="rounded bg-kumo-tint px-1.5 py-0.5 text-xs">
          {n}
        </code>
      ))}
    </div>
  );
}

export default function McpSettings() {
  const { data: info, error, loading, reload, setData } = useApi<McpInfo>('/api/mcp');
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<McpToken | null>(null);
  const [toggling, setToggling] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const toolCount = useMemo(() => (info ? Object.values(info.tool_groups).reduce((n, g) => n + g.length, 0) : 0), [info]);

  if (loading && !info) {
    return (
      <div className="flex justify-center p-12">
        <Loader />
      </div>
    );
  }
  if (error || !info) {
    return (
      <div className="p-6">
        <Banner variant="error" title="Couldn't load the MCP settings" description={error?.message ?? 'Unknown error'} />
      </div>
    );
  }

  const toggle = async (enabled: boolean) => {
    setToggling(true);
    setToggleError(null);
    try {
      await api.put('/api/mcp/settings', { enabled });
      setData({ ...info, enabled });
    } catch (e) {
      setToggleError((e as Error).message);
    } finally {
      setToggling(false);
    }
  };

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 p-4 sm:p-6">
      <header>
        <h1 className="text-2xl font-semibold">MCP server</h1>
        <p className="mt-1 text-kumo-subtle">
          Let AI assistants read your analytics and create, edit and publish episodes through the Model Context Protocol.
        </p>
      </header>

      <LayerCard>
        <LayerCard.Secondary>Server</LayerCard.Secondary>
        <LayerCard.Primary className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Switch label="Enable MCP server" checked={info.enabled} disabled={toggling} onCheckedChange={(v: boolean) => void toggle(v)} />
            <Badge variant={info.enabled ? 'success' : 'secondary'}>{info.enabled ? 'On' : 'Off'}</Badge>
          </div>
          {toggleError && <Banner variant="error" title="Couldn't change the setting" description={toggleError} />}
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Endpoint (Streamable HTTP)</span>
            <ClipboardText text={info.endpoint} size="base" />
            <p className="text-sm text-kumo-subtle">
              Protocol versions {info.protocol_versions.join(', ')}. Requests need an <code>Authorization: Bearer pk_…</code> header.
              {!info.enabled && ' The endpoint answers 404 until the server is enabled.'}
            </p>
          </div>
        </LayerCard.Primary>
      </LayerCard>

      <LayerCard>
        <LayerCard.Secondary className="flex items-center justify-between gap-3">
          <span>Access tokens</span>
          <Button variant="primary" size="sm" icon={PlusIcon} onClick={() => setCreating(true)}>
            Create token
          </Button>
        </LayerCard.Secondary>
        <LayerCard.Primary className="p-0">
          {info.tokens.length === 0 ? (
            <Empty
              size="sm"
              icon={<KeyIcon size={28} />}
              title="No tokens yet"
              description="Create a token for each AI client. You can revoke it at any time."
              className="py-8"
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Name</Table.Head>
                    <Table.Head>Acts as</Table.Head>
                    <Table.Head>Access</Table.Head>
                    <Table.Head>Token</Table.Head>
                    <Table.Head>Last used</Table.Head>
                    <Table.Head>Created</Table.Head>
                    <Table.Head>
                      <span className="sr-only">Actions</span>
                    </Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {info.tokens.map((t) => (
                    <Table.Row key={t.id}>
                      <Table.Cell className="font-medium">{t.name}</Table.Cell>
                      <Table.Cell>
                        {t.user ? (
                          <span>
                            {t.user.username} <span className="text-kumo-subtle">({ROLE_LABEL[t.user.role]})</span>
                            {!t.user.is_active && (
                              <Badge className="ml-1" variant="warning">
                                Inactive
                              </Badge>
                            )}
                          </span>
                        ) : (
                          <span className="text-kumo-subtle">Deleted user</span>
                        )}
                      </Table.Cell>
                      <Table.Cell>{t.read_only ? <Badge variant="secondary">Read-only</Badge> : <Badge variant="primary">Role</Badge>}</Table.Cell>
                      <Table.Cell>
                        <code className="text-xs">{t.token_prefix}…</code>
                      </Table.Cell>
                      <Table.Cell className="whitespace-nowrap text-sm">{when(t.last_used_at)}</Table.Cell>
                      <Table.Cell className="whitespace-nowrap text-sm">{when(t.created_at)}</Table.Cell>
                      <Table.Cell className="text-right">
                        <Button variant="ghost" size="sm" shape="square" icon={TrashIcon} aria-label={`Revoke ${t.name}`} onClick={() => setRevoking(t)} />
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </div>
          )}
        </LayerCard.Primary>
      </LayerCard>

      <LayerCard>
        <LayerCard.Secondary>Connect a client</LayerCard.Secondary>
        <LayerCard.Primary className="flex flex-col gap-3">
          <p className="text-sm text-kumo-subtle">Replace YOUR_TOKEN with a token from above. New tokens show these snippets ready-filled.</p>
          <ClientSnippets clients={info.clients} endpoint={info.endpoint} token="YOUR_TOKEN" />
        </LayerCard.Primary>
      </LayerCard>

      <LayerCard>
        <LayerCard.Secondary>Tools ({toolCount})</LayerCard.Secondary>
        <LayerCard.Primary className="flex flex-col gap-4 text-sm">
          <div className="flex flex-col gap-1.5">
            <strong>Analytics and episode details (all roles, including read-only tokens)</strong>
            <ToolList names={info.tool_groups.read} />
          </div>
          <div className="flex flex-col gap-1.5">
            <strong>Episodes (editors and admins)</strong>
            <ToolList names={info.tool_groups.edit} />
          </div>
          <div className="flex flex-col gap-1.5">
            <strong>Podcast settings and YouTube (admins)</strong>
            <ToolList names={info.tool_groups.admin} />
          </div>
          <div className="flex flex-col gap-1.5">
            <strong>Raw logs (admins, including read-only admin tokens)</strong>
            <ToolList names={info.tool_groups.logs} />
            <p className="text-kumo-subtle">Listener IPs are masked unless the assistant asks for them with include_full_ips.</p>
          </div>
          <p className="text-kumo-subtle">
            Episodes created over MCP start as drafts. Audio is downloaded from a URL you give, and an episode isn't published
            until its audio has arrived. Download figures include YouTube views when the YouTube integration is on.
          </p>
        </LayerCard.Primary>
      </LayerCard>

      <CreateTokenDialog open={creating} onOpenChange={setCreating} info={info} onCreated={() => void reload()} />
      <RevokeDialog token={revoking} onClose={() => setRevoking(null)} onRevoked={() => void reload()} />
    </div>
  );
}
