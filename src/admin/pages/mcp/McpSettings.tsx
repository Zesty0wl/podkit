/**
 * MCP server settings: enable switch, API tokens (create once-shown / revoke), client setup
 * snippets and the tools each role gets. Backed by /api/mcp (src/worker/mcp/admin-api.ts).
 */
import { useMemo, useState } from 'react';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { CodeBlock } from '@cloudflare/kumo/components/code';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { Input } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { CheckIcon, CopyIcon, TrashIcon, XIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import { ErrorState, Loading, PageHeader } from '../../components/ui';
import { Disclosure, SettingsGroup, SettingsPage, StatusPanel, When, ago, fullDate } from '../integrations/settings-ui';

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

function fill(template: string, endpoint: string, token: string): string {
  return template.replaceAll('{{endpoint}}', endpoint).replaceAll('{{token}}', token);
}

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      variant="secondary"
      icon={done ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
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
        <Tabs variant="segmented" value={current.id} onValueChange={setTab} tabs={clients.map((c) => ({ value: c.id, label: c.label }))} />
      </div>
      <div className="min-w-0 overflow-x-auto rounded-lg text-sm [&_pre]:break-all [&_pre]:whitespace-pre-wrap">
        <CodeBlock code={code} lang={current.lang} />
      </div>
      <div className="flex justify-end">
        <CopyButton text={code} />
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
          <Dialog.Title className="text-xl font-semibold text-kumo-strong">{created ? 'Token created' : 'Create an access token'}</Dialog.Title>
          <Dialog.Close render={(p) => <Button {...p} variant="ghost" shape="square" icon={<XIcon size={16} />} aria-label="Close" title="Close" />} />
        </div>

        {created ? (
          <div className="flex flex-col gap-4">
            <Banner variant="alert" title="Copy it now" description="This is the only time the full token is shown. PodKit stores only a hash of it." />
            <ClipboardText text={created.raw} />
            <p className="text-base text-kumo-default">
              It acts as <strong className="font-semibold text-kumo-strong">{created.token.user?.username}</strong>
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
            <Dialog.Description className="text-base text-kumo-subtle">
              A token acts as the user you choose and gets that user’s tools: reporters see analytics, editors also manage
              episodes, and admins also change settings and read raw logs.
            </Dialog.Description>
            <Input label="Name" placeholder="e.g. Laptop, office desktop" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            <Select<number>
              label="Acts as"
              className="w-full"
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
              <p className="text-sm text-kumo-subtle">A read-only admin token can still read the raw logs. They show listener IDs; IP addresses from the last 24 hours are included only when asked for, and each such read is recorded in the activity log.</p>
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
        <Dialog.Title className="mb-2 text-lg font-semibold text-kumo-strong">Revoke “{token?.name}”?</Dialog.Title>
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
        <code key={n} className="rounded-md bg-kumo-recessed px-1.5 py-0.5 text-xs text-kumo-default ring ring-kumo-hairline">
          {n}
        </code>
      ))}
    </div>
  );
}

/** Relative date for use mid-sentence ("used just now", "created 3 Oct 2026"). */
const inline = (iso: string) => ago(iso).replace(/^Just now$/, 'just now');

function TokenRow({ token, onRevoke }: { token: McpToken; onRevoke: () => void }) {
  const u = token.user;
  return (
    <li className="group flex items-start gap-4 px-5 py-4 sm:px-6">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate font-medium text-kumo-strong">{token.name}</span>
        <span className="text-sm text-kumo-subtle">
          {u ? (
            <>
              Acts as {u.username} ({ROLE_LABEL[u.role]}){token.read_only ? ', read-only' : ''}
              {!u.is_active && <span className="text-kumo-warning"> · user is inactive, so the token doesn’t work</span>}
            </>
          ) : (
            <span className="text-kumo-warning">Its user was deleted, so the token doesn’t work</span>
          )}
        </span>
        <span className="text-xs text-kumo-subtle">
          <code className="font-mono">{token.token_prefix}…</code>
          {' · '}
          {token.last_used_at ? (
            <>
              Used <span title={fullDate(token.last_used_at)}>{inline(token.last_used_at)}</span>
            </>
          ) : (
            'Never used'
          )}
          {' · '}Created <span title={fullDate(token.created_at)}>{inline(token.created_at)}</span>
        </span>
      </div>
      <Button
        variant="ghost"
        shape="square"
        icon={<TrashIcon size={16} />}
        aria-label={`Revoke ${token.name}`}
        title="Revoke"
        onClick={onRevoke}
        className="shrink-0 opacity-70 group-hover:opacity-100 focus-visible:opacity-100"
      />
    </li>
  );
}

export default function McpSettings() {
  const { data: info, error, loading, reload, setData } = useApi<McpInfo>('/api/mcp');
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<McpToken | null>(null);
  const [toggling, setToggling] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const toolCount = useMemo(() => (info ? Object.values(info.tool_groups).reduce((n, g) => n + g.length, 0) : 0), [info]);
  const lastUsed = useMemo(
    () => (info?.tokens ?? []).map((t) => t.last_used_at).filter((x): x is string => !!x).sort().pop() ?? null,
    [info],
  );

  if (loading && !info) return <Loading />;
  if (error || !info) return <ErrorState error={error} retry={reload} />;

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
    <SettingsPage
      header={
        <PageHeader
          title="MCP server"
          description="Let AI assistants read your analytics and create, edit and publish episodes through the Model Context Protocol."
        />
      }
    >
      <StatusPanel
        tone={info.enabled ? 'on' : 'off'}
        title={info.enabled ? 'On' : 'Off'}
        detail={
          info.enabled
            ? 'Assistants with an access token can connect to the endpoint below.'
            : 'The endpoint answers 404 until you turn the server on. Existing tokens are kept.'
        }
        actions={<Switch aria-label="MCP server" checked={info.enabled} disabled={toggling} onCheckedChange={(v: boolean) => void toggle(v)} />}
        facts={[
          { label: 'Access tokens', value: String(info.tokens.length) },
          { label: 'Last used', value: lastUsed ? <When iso={lastUsed} /> : 'Never' },
          { label: 'Tools', value: String(toolCount) },
          { label: 'Transport', value: 'Streamable HTTP' },
        ]}
      >
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium text-kumo-strong">Endpoint</span>
          <ClipboardText text={info.endpoint} />
          <p className="text-sm text-kumo-subtle">
            Requests need an <code className="font-mono text-[0.9em]">Authorization: Bearer pk_…</code> header. Protocol versions{' '}
            {info.protocol_versions.join(', ')}.
          </p>
        </div>
      </StatusPanel>
      {toggleError && <Banner variant="error" title="Couldn't change the setting" description={toggleError} />}

      <SettingsGroup
        title="Access tokens"
        description="One token per assistant or computer, so you can revoke each on its own."
        actions={
          info.tokens.length > 0 && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              Create token
            </Button>
          )
        }
      >
        {info.tokens.length === 0 ? (
          <div className="flex flex-col items-start gap-3 px-5 py-6 sm:px-6">
            <p className="text-base text-kumo-default">No tokens yet. Create one for each AI client you want to connect.</p>
            <Button variant="primary" onClick={() => setCreating(true)}>
              Create token
            </Button>
          </div>
        ) : (
          <ul className="divide-y divide-kumo-line">
            {info.tokens.map((t) => (
              <TokenRow key={t.id} token={t} onRevoke={() => setRevoking(t)} />
            ))}
          </ul>
        )}
      </SettingsGroup>

      <SettingsGroup title="Connect a client" description="Replace YOUR_TOKEN with a token. New tokens show these snippets ready-filled.">
        <div className="px-5 py-4 sm:px-6">
          <ClientSnippets clients={info.clients} endpoint={info.endpoint} token="YOUR_TOKEN" />
        </div>
      </SettingsGroup>

      <Disclosure summary={`Tools each role gets (${toolCount})`}>
        <div className="flex flex-col gap-5">
          <ToolGroup title="Analytics and episode details" who="All roles, including read-only tokens" names={info.tool_groups.read} />
          <ToolGroup title="Episodes" who="Editors and admins" names={info.tool_groups.edit} />
          <ToolGroup title="Podcast settings and YouTube" who="Admins" names={info.tool_groups.admin} />
          <ToolGroup
            title="Raw logs"
            who="Admins, including read-only admin tokens. Listener IPs are masked unless the assistant asks for them with include_full_ips."
            names={info.tool_groups.logs}
          />
          <p className="text-kumo-subtle">
            Episodes created over MCP start as drafts. Audio is downloaded from a URL you give, and an episode isn’t published until its audio has
            arrived. Download figures include YouTube views when the YouTube integration is on.
          </p>
        </div>
      </Disclosure>

      <CreateTokenDialog open={creating} onOpenChange={setCreating} info={info} onCreated={() => void reload()} />
      <RevokeDialog token={revoking} onClose={() => setRevoking(null)} onRevoked={() => void reload()} />
    </SettingsPage>
  );
}

function ToolGroup({ title, who, names }: { title: string; who: string; names: string[] }) {
  return (
    <div className="flex flex-col gap-2">
      <div>
        <h3 className="font-medium text-kumo-strong">{title}</h3>
        <p className="text-kumo-subtle">{who}</p>
      </div>
      <ToolList names={names} />
    </div>
  );
}
