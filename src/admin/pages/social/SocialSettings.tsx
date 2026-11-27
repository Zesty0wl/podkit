/** Social media settings: Omnipost connection, publishing accounts, default slot, back-catalogue autopilot. */
import { useEffect, useMemo, useState } from 'react';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { Link } from '../../lib/router';
import { ErrorState, Loading, PageHeader, SaveBar } from '../../components/ui';
import { errorMessage } from '../../components/format';
import { notify } from '../../components/toast';
import { useConfirm } from '../../components/ConfirmDialog';
import { RowValue, SettingsGroup, SettingsPage, SettingsRow, StatusPanel, TestResult, When } from '../integrations/settings-ui';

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

/** "Tuesday 1 December at 14:00" in the show's time zone. */
function slotLabel(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  const day = d.toLocaleDateString('en-GB', { timeZone, weekday: 'long', day: 'numeric', month: 'long' });
  const time = d.toLocaleTimeString('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' });
  return `${day} at ${time}`;
}

/** "X, Bluesky and Threads" */
function listNames(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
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

  const sameMap = (a: Record<string, string>, b: Record<string, string>) =>
    [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => (a[k] || '') === (b[k] || ''));
  const dirty =
    apiUrl !== o.api_url ||
    token.trim() !== '' ||
    enabled !== o.enabled ||
    !sameMap(selected, o.selected_accounts) ||
    day !== data.default_day ||
    time !== data.default_time ||
    backfill !== data.backfill_enabled;

  const savedNetworks = platforms.filter((p) => o.selected_accounts[p]).map((p) => data.platform_names[p]);
  const hasAccounts = Object.values(accounts).some((l) => l.length);
  const nextSlot = slotLabel(data.next_slot.utc, data.timezone);

  const status = !o.configured
    ? { tone: 'off' as const, title: 'Not connected', detail: 'Add your Omnipost API URL and token below, then test the connection.' }
    : !o.enabled
      ? { tone: 'paused' as const, title: 'Publishing is off', detail: 'Omnipost is connected, but PodKit won’t post anything until you turn publishing on.' }
      : savedNetworks.length === 0
        ? { tone: 'paused' as const, title: 'No accounts chosen', detail: 'Publishing is on, but no network has an account yet.' }
        : { tone: 'on' as const, title: 'Publishing', detail: `Episode posts go to ${listNames(savedNetworks)}.` };

  return (
    <SettingsPage
      header={
        <PageHeader
          title="Social media"
          description="Post about new episodes on X, Bluesky, Threads, Facebook and Instagram through Omnipost."
        />
      }
    >
      {confirmEl}
      <StatusPanel
        tone={status.tone}
        title={status.title}
        detail={status.detail}
        facts={
          o.configured
            ? [
                { label: 'Networks', value: savedNetworks.length ? `${savedNetworks.length} of ${platforms.length}` : 'None' },
                { label: 'Next default slot', value: <span title={nextSlot}>{nextSlot.replace(/ at .*/, '')}</span> },
                { label: 'Autopilot', value: data.backfill_enabled ? 'On' : 'Off' },
                {
                  label: 'Last autopilot post',
                  value: data.backfill.last?.posted_at ? <When iso={data.backfill.last.posted_at} /> : 'None yet',
                },
              ]
            : undefined
        }
      />

      {warnings.length > 0 && <Banner variant="alert" title="Saved with warnings" description={warnings.join(' ')} />}

      <SettingsGroup
        title="Omnipost"
        id="social-omnipost"
        footer="Social account logins and engagement analytics stay in Omnipost. PodKit stores only the API token (encrypted) and the account IDs you choose."
      >
        <SettingsRow label="Publish posts" htmlFor="social-enabled" help="Send scheduled episode posts to the accounts below.">
          <Switch id="social-enabled" checked={enabled} onCheckedChange={(v: boolean) => setEnabled(v)} />
        </SettingsRow>
        <SettingsRow label="API URL" htmlFor="social-url" field>
          <Input
            id="social-url"
            aria-label="API URL"
            value={apiUrl}
            onChange={(e) => setApiUrl(e.target.value)}
            placeholder="https://omnipost.example.com/api/v1"
            type="url"
          />
        </SettingsRow>
        <SettingsRow label="API token" htmlFor="social-token" help={o.token.set ? `Saved (${o.token.hint}). Leave blank to keep it.` : undefined} field>
          <SensitiveInput
            id="social-token"
            aria-label="API token"
            value={token}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setToken(e.target.value)}
            placeholder={o.token.set ? 'Saved' : 'omni_…'}
            autoComplete="off"
          />
        </SettingsRow>
        <SettingsRow label="Connection" help="Checks the URL and token and reloads your Omnipost accounts.">
          <div className="flex flex-col items-start gap-2 sm:items-end">
            <Button variant="secondary" loading={testing} onClick={() => void testConnection()}>
              Test connection
            </Button>
            {test && <TestResult ok={test.ok}>{test.msg}</TestResult>}
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="Accounts"
        description="One Omnipost account per network. Networks set to Don’t post are skipped."
        footer={!hasAccounts ? 'Test the connection to load your Omnipost accounts.' : undefined}
      >
        {platforms.map((p) => {
          const list = accounts[p] ?? [];
          const items: Record<string, string> = { [NONE]: 'Don’t post' };
          for (const a of list) items[a.id] = accountLabel(a);
          return (
            <SettingsRow key={p} label={data.platform_names[p]} field>
              <Select
                aria-label={data.platform_names[p]}
                className="w-full min-w-0"
                value={selected[p] || NONE}
                onValueChange={(v) => setSelected({ ...selected, [p]: v && v !== NONE ? String(v) : '' })}
                items={items}
                disabled={!list.length}
              />
            </SettingsRow>
          );
        })}
      </SettingsGroup>

      <SettingsGroup
        title="Schedule"
        description={
          <>
            When an episode has no post time of its own, it goes out at the next default slot. Times are in the show’s time zone ({data.timezone}
            ).
          </>
        }
      >
        <SettingsRow label="Day" field>
          <Select
            aria-label="Day of the week"
            className="w-full"
            value={String(day)}
            onValueChange={(v) => setDay(Number(v ?? 1))}
            items={Object.fromEntries(DAYS.map((d, i) => [String(i), d]))}
          />
        </SettingsRow>
        <SettingsRow label="Time" htmlFor="social-time" field>
          <Input id="social-time" aria-label="Time" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
        </SettingsRow>
        <SettingsRow label="Next slot">
          <RowValue>{nextSlot}</RowValue>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Back-catalogue autopilot">
        <SettingsRow
          label="Post about older episodes"
          htmlFor="social-backfill"
          help="In a week with no new episode, post about an older one at the default slot, oldest first. AI copy that fails the fact check is replaced by a plain template."
        >
          <Switch id="social-backfill" checked={backfill} onCheckedChange={(v: boolean) => setBackfill(v)} />
        </SettingsRow>
        {data.backfill_enabled && data.backfill.next_episode && (
          <SettingsRow label="Up next">
            <RowValue>
              <Link href={`/admin/episodes/${data.backfill.next_episode.id}`} className="text-kumo-link hover:underline">
                {data.backfill.next_episode.title}
              </Link>
            </RowValue>
          </SettingsRow>
        )}
        {data.backfill.last && (
          <SettingsRow label="Last posted" help={data.backfill.last.posted_at ? <When iso={data.backfill.last.posted_at} /> : undefined}>
            <RowValue>
              <Link href={`/admin/episodes/${data.backfill.last.episode_id}`} className="text-kumo-link hover:underline">
                {data.backfill.last.title}
              </Link>
            </RowValue>
          </SettingsRow>
        )}
      </SettingsGroup>

      {o.configured && (
        <SettingsGroup>
          <SettingsRow label="Disconnect Omnipost" help="Stops publishing and removes the saved token. Past post records are kept.">
            <Button variant="secondary-destructive" onClick={() => void disconnect()}>
              Disconnect
            </Button>
          </SettingsRow>
        </SettingsGroup>
      )}

      <SaveBar dirty={dirty}>
        <span className="hidden text-sm text-kumo-subtle sm:inline">Saving tests the connection; publishing stays off if it fails.</span>
        <Button variant="secondary" disabled={!dirty || saving} onClick={() => load(data)}>
          Discard
        </Button>
        <Button variant="primary" loading={saving} disabled={!dirty} onClick={() => void save()}>
          Save changes
        </Button>
      </SaveBar>
    </SettingsPage>
  );
}
