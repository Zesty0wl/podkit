/** Social media settings: Omnipost connection, publishing accounts, default slot, back-catalogue autopilot. */
import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { CheckCircle, Info, XCircle } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { ErrorState, Loading, PageHeader, Section } from '../../components/ui';
import { errorMessage, formatDateTime } from '../../components/format';
import { notify } from '../../components/toast';
import { useConfirm } from '../../components/ConfirmDialog';

interface Account {
  id: string;
  platform: string;
  accountName?: string;
  displayName?: string;
}

export interface SocialSettingsView {
  default_day: number;
  default_time: string;
  backfill_enabled: boolean;
  timezone: string;
  next_slot: { utc: string; local: string };
  backfill: { next_episode: { id: number; title: string } | null; last: { episode_id: number; title: string; posted_at: string | null } | null };
  omnipost: {
    configured: boolean;
    enabled: boolean;
    api_url: string;
    token: { set: boolean; hint: string };
    installation_id: string;
    selected_accounts: Record<string, string>;
    accounts_by_platform: Record<string, Account[]>;
  };
  platform_names: Record<string, string>;
  warnings?: string[];
}

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const NONE = '__none__';

function accountLabel(a: Account) {
  return a.displayName ? `${a.displayName} (${a.accountName ?? a.id})` : (a.accountName ?? a.id);
}

export default function SocialSettings() {
  const { data, error, loading, reload, setData } = useApi<SocialSettingsView>('/api/social/settings');
  const [confirmEl, ask] = useConfirm();
  const [apiUrl, setApiUrl] = useState('');
  const [token, setToken] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [accounts, setAccounts] = useState<Record<string, Account[]>>({});
  const [day, setDay] = useState(1);
  const [time, setTime] = useState('11:00');
  const [backfill, setBackfill] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; msg: string } | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  const load = (d: SocialSettingsView) => {
    setApiUrl(d.omnipost.api_url);
    setToken('');
    setEnabled(d.omnipost.enabled);
    setSelected(d.omnipost.selected_accounts);
    setAccounts(d.omnipost.accounts_by_platform);
    setDay(d.default_day);
    setTime(d.default_time);
    setBackfill(d.backfill_enabled);
  };
  useEffect(() => {
    if (data) load(data);
  }, [data]);

  const platforms = useMemo(() => Object.keys(data?.platform_names ?? {}), [data]);

  const testConnection = async () => {
    setTesting(true);
    setTest(null);
    try {
      const r = await api.post<{ success: boolean; message: string; accounts?: Account[] }>('/api/social/test', {
        api_url: apiUrl.trim(),
        api_token: token.trim(),
      });
      setTest({ ok: r.success, msg: r.message });
      if (r.success && r.accounts) {
        const by: Record<string, Account[]> = {};
        for (const p of platforms) by[p] = r.accounts.filter((a) => a.platform === p);
        setAccounts(by);
      }
    } catch (e) {
      setTest({ ok: false, msg: errorMessage(e) });
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setWarnings([]);
    try {
      const r = await api.put<SocialSettingsView>('/api/social/settings', {
        api_url: apiUrl.trim(),
        api_token: token.trim() || undefined,
        enabled,
        selected_accounts: selected,
        default_day: day,
        default_time: time,
        backfill_enabled: backfill,
      });
      setData(r);
      setWarnings(r.warnings ?? []);
      notify.success('Social media settings saved');
    } catch (e) {
      notify.error(e, "Couldn't save settings");
    } finally {
      setSaving(false);
    }
  };

  const disconnect = async () => {
    const ok = await ask({
      title: 'Disconnect Omnipost?',
      description: 'Publishing stops and the saved token is removed. Historical post records stay as they are.',
      confirmLabel: 'Disconnect',
      destructive: true,
    });
    if (!ok) return;
    try {
      const r = await api.post<{ message: string; settings: SocialSettingsView }>('/api/social/disconnect');
      setData(r.settings);
      notify.success(r.message);
    } catch (e) {
      notify.error(e, "Couldn't disconnect");
    }
  };

  if (loading && !data) return <Loading />;
  if (error || !data) return <ErrorState error={error} retry={reload} />;
  const o = data.omnipost;

  return (
    <div className="mx-auto max-w-5xl">
      {confirmEl}
      <PageHeader title="Social media" description="Publish episode posts to X, Bluesky, Threads, Facebook and Instagram through Omnipost." />
      {warnings.length > 0 && (
        <div className="mb-4">
          <Banner variant="alert" title="Saved with warnings" description={warnings.join(' ')} />
        </div>
      )}
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Section
            title="Omnipost connection"
            actions={
              o.configured ? (
                <Badge variant={o.enabled ? 'success' : 'warning'}>{o.enabled ? 'Enabled' : 'Connected, publishing off'}</Badge>
              ) : (
                <Badge variant="neutral">Not configured</Badge>
              )
            }
          >
            <Input
              label="API URL"
              value={apiUrl}
              onChange={(e) => setApiUrl(e.target.value)}
              placeholder="https://omnipost.example.com/api/v1"
              type="url"
            />
            <SensitiveInput
              label="API token"
              value={token}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setToken(e.target.value)}
              placeholder={o.token.set ? `Saved (${o.token.hint}). Leave blank to keep it.` : 'omni_…'}
              autoComplete="off"
            />
            <Switch label="Enable publishing" checked={enabled} onCheckedChange={(v: boolean) => setEnabled(v)} />
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" loading={testing} onClick={() => void testConnection()}>
                Test and refresh accounts
              </Button>
              {o.configured && (
                <Button variant="secondary-destructive" onClick={() => void disconnect()}>
                  Disconnect
                </Button>
              )}
              {test && (
                <span role="status" className={`flex items-center gap-1 text-sm ${test.ok ? 'text-kumo-success' : 'text-kumo-danger'}`}>
                  {test.ok ? <CheckCircle /> : <XCircle />}
                  {test.msg}
                </span>
              )}
            </div>
          </Section>

          <Section title="Publishing accounts" description="Choose one Omnipost account for each network PodKit should post to.">
            <div className="grid gap-4 sm:grid-cols-2">
              {platforms.map((p) => {
                const list = accounts[p] ?? [];
                const items: Record<string, string> = { [NONE]: 'Do not publish' };
                for (const a of list) items[a.id] = accountLabel(a);
                return (
                  <Select
                    key={p}
                    label={data.platform_names[p]}
                    value={selected[p] || NONE}
                    onValueChange={(v) => setSelected({ ...selected, [p]: v && v !== NONE ? String(v) : '' })}
                    items={items}
                    disabled={!list.length}
                  />
                );
              })}
            </div>
            {!Object.values(accounts).some((l) => l.length) && (
              <p className="text-sm text-kumo-subtle">Test the connection to load your Omnipost accounts.</p>
            )}
          </Section>

          <div className="flex items-center gap-3">
            <Button variant="primary" loading={saving} onClick={() => void save()}>
              Save settings
            </Button>
            <span className="text-sm text-kumo-subtle">Saving tests the connection; publishing stays off if it fails.</span>
          </div>
        </div>

        <div className="space-y-6">
          <Section title="Default post slot" description={`Times are in the show's time zone (${data.timezone}).`}>
            <Select
              label="Day of the week"
              value={String(day)}
              onValueChange={(v) => setDay(Number(v ?? 1))}
              items={Object.fromEntries(DAYS.map((d, i) => [String(i), d]))}
            />
            <Input label="Time" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
            <p className="text-sm text-kumo-subtle">Next slot: {formatDateTime(data.next_slot.utc, data.timezone)}</p>
          </Section>

          <Section
            title="Back-catalogue autopilot"
            actions={<Switch label="On" checked={backfill} onCheckedChange={(v: boolean) => setBackfill(v)} />}
          >
            <p className="text-sm text-kumo-subtle">
              When no new episode has gone out in the week before the default slot, PodKit posts about an older episode, oldest
              first, looping through the catalogue. AI copy that the fact check flags is replaced by a plain template.
            </p>
            {data.backfill_enabled && data.backfill.next_episode && (
              <p className="text-sm">
                <span className="text-kumo-subtle">Next: </span>
                <strong>{data.backfill.next_episode.title}</strong>
              </p>
            )}
            {data.backfill.last && (
              <p className="text-sm text-kumo-subtle">
                Last: {data.backfill.last.title} ({formatDateTime(data.backfill.last.posted_at, data.timezone)})
              </p>
            )}
          </Section>

          <Banner
            variant="secondary"
            icon={<Info />}
            description="Social account credentials and engagement analytics stay in Omnipost. PodKit stores only the API token (encrypted) and the chosen account IDs."
          />
        </div>
      </div>
    </div>
  );
}
