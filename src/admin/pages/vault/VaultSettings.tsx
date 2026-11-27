/** Riffology Vault settings: an optional, private album catalogue used to pick episode artwork. */
import { useEffect, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import { ErrorState, Loading, PageHeader } from '../../components/ui';
import { errorMessage } from '../../components/format';
import { notify } from '../../components/toast';
import { useConfirm } from '../../components/ConfirmDialog';
import { GroupActions, SettingsGroup, SettingsPage, SettingsRow, StatusPanel, TestResult } from '../integrations/settings-ui';

interface VaultView {
  enabled: boolean;
  active: boolean;
  api_key: { set: boolean; hint: string };
  record_usage: boolean;
  warning?: string;
}

export default function VaultSettings() {
  const { data, error, loading, reload, setData } = useApi<VaultView>('/api/vault/settings');
  const [key, setKey] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [recordUsage, setRecordUsage] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; msg: string } | null>(null);
  const { refresh } = useSession();
  const [confirmEl, confirm] = useConfirm();

  useEffect(() => {
    if (!data) return;
    setEnabled(data.enabled);
    setRecordUsage(data.record_usage);
  }, [data]);

  if (loading && !data) return <Loading />;
  if (error || !data) return <ErrorState error={error} retry={reload} />;

  const dirty = enabled !== data.enabled || recordUsage !== data.record_usage || key.trim() !== '';

  const save = async () => {
    setSaving(true);
    try {
      const r = await api.put<VaultView>('/api/vault/settings', { api_key: key || undefined, enabled, record_usage: recordUsage });
      setKey('');
      setData(r);
      void refresh(); // the sidebar lists the Vault once it has a key
      if (r.warning) notify.warning(r.warning);
      else notify.success('Riffology Vault settings saved');
    } catch (e) {
      notify.error(e, "Couldn't save");
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      const r = await api.post<{ success: boolean; message?: string; error?: string }>('/api/vault/test', { api_key: key.trim() || undefined });
      setTest({ ok: r.success, msg: r.success ? (r.message ?? 'Connected') : (r.error ?? 'Failed') });
    } catch (e) {
      setTest({ ok: false, msg: errorMessage(e) });
    } finally {
      setTesting(false);
    }
  };

  const removeKey = async () => {
    const ok = await confirm({
      title: 'Remove the Vault API key?',
      description: 'Find album art disappears from the episode editor until you add a key again.',
      confirmLabel: 'Remove key',
      destructive: true,
    });
    if (!ok) return;
    try {
      setData(await api.put<VaultView>('/api/vault/settings', { clear_key: true, enabled: false }));
      void refresh();
      notify.success('API key removed');
    } catch (e) {
      notify.error(e);
    }
  };

  const hasKey = data.api_key.set;
  const status = data.active
    ? { tone: 'on' as const, title: 'On', detail: 'Find album art is available in the episode editor.' }
    : hasKey
      ? { tone: 'paused' as const, title: 'Off', detail: 'A key is saved, but Find album art is hidden. Switch it on below.' }
      : { tone: 'off' as const, title: 'Not set up', detail: 'Add a Vault API key to search the catalogue for album covers.' };

  return (
    <SettingsPage
      header={
        <PageHeader
          title="Riffology Vault"
          description="Find podcast-ready album covers in the Riffology team's private album catalogue. Optional: nothing else depends on it."
        />
      }
    >
      {confirmEl}
      <StatusPanel tone={status.tone} title={status.title} detail={status.detail} />

      <SettingsGroup title="Album art">
        <SettingsRow
          label="Find album art"
          htmlFor="vault-enabled"
          help="Show a cover search in the episode editor, starting from the episode title."
        >
          <Switch id="vault-enabled" checked={enabled} onCheckedChange={(v: boolean) => setEnabled(v)} />
        </SettingsRow>
        <SettingsRow
          label="Mark covers as used"
          htmlFor="vault-usage"
          help="Record chosen albums in the Vault as used for the podcast, so later picks skip them."
        >
          <Switch id="vault-usage" checked={recordUsage} onCheckedChange={(v: boolean) => setRecordUsage(v)} />
        </SettingsRow>
        <SettingsRow
          label="API key"
          htmlFor="vault-key"
          stacked
          help={
            <>
              Create one in the{' '}
              <a href="https://vault.riffology.co/admin/access" target="_blank" rel="noreferrer" className="text-kumo-link hover:underline">
                Vault admin
              </a>{' '}
              under API &amp; MCP access. Stored encrypted.
            </>
          }
        >
          <div className="flex flex-col gap-3">
            <SensitiveInput
              id="vault-key"
              aria-label="API key"
              value={key}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKey(e.target.value)}
              placeholder={hasKey ? `Saved (${data.api_key.hint}). Enter a new key to replace it.` : 'rv_api_…'}
              autoComplete="new-password"
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" loading={testing} disabled={!hasKey && !key.trim()} onClick={() => void runTest()}>
                Test connection
              </Button>
              {hasKey && (
                <Button variant="secondary-destructive" onClick={() => void removeKey()}>
                  Remove key
                </Button>
              )}
              {test && <TestResult ok={test.ok}>{test.msg}</TestResult>}
            </div>
          </div>
        </SettingsRow>
        <GroupActions dirty={dirty}>
          <Button variant="primary" loading={saving} disabled={!dirty} onClick={() => void save()}>
            Save changes
          </Button>
        </GroupActions>
      </SettingsGroup>

      <p className="px-1 text-sm text-kumo-subtle">
        Choosing a cover copies the Vault's square podcast version (1500 px or larger) into your media storage as the episode artwork. Only
        albums with cover art appear in the search.
      </p>
    </SettingsPage>
  );
}
