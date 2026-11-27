/** Riffology Vault settings: an optional, private album catalogue used to pick episode artwork. */
import { useEffect, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { CheckCircle, Info, XCircle } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import { ErrorState, Loading, PageHeader, Section } from '../../components/ui';
import { errorMessage } from '../../components/format';
import { notify } from '../../components/toast';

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

  useEffect(() => {
    if (!data) return;
    setEnabled(data.enabled);
    setRecordUsage(data.record_usage);
  }, [data]);

  if (loading && !data) return <Loading />;
  if (error || !data) return <ErrorState error={error} retry={reload} />;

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
    try {
      setData(await api.put<VaultView>('/api/vault/settings', { clear_key: true, enabled: false }));
      notify.success('API key removed');
    } catch (e) {
      notify.error(e);
    }
  };

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title="Riffology Vault"
        description="Optional: find podcast-ready album covers in the Riffology Vault when creating or editing an episode."
        actions={<Badge variant={data.active ? 'success' : 'neutral'}>{data.active ? 'On' : 'Off'}</Badge>}
      />
      <div className="mb-6">
        <Banner
          variant="secondary"
          icon={<Info />}
          description="The Riffology Vault is the Riffology team's private album catalogue. It needs a Vault API key, and stays off unless you add one and switch it on. Nothing else in PodKit depends on it."
        />
      </div>
      {data.api_key.set && !data.enabled && (
        <div className="mb-6">
          <Banner variant="alert" description='The Vault is switched off, so "Find album art" is hidden in the episode editor. Turn it on below and save.' />
        </div>
      )}
      <div className="grid gap-6 lg:grid-cols-5">
        <div className="lg:col-span-3">
          <Section title="Album art">
            <Switch label='Show "Find album art" in the episode editor' checked={enabled} onCheckedChange={(v: boolean) => setEnabled(v)} />
            <SensitiveInput
              label="API key"
              value={key}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKey(e.target.value)}
              placeholder={data.api_key.set ? `Saved (${data.api_key.hint}). Leave blank to keep it.` : 'rv_api_…'}
              autoComplete="new-password"
            />
            <p className="text-xs text-kumo-subtle">
              Create one in the{' '}
              <a href="https://vault.riffology.co/admin/access" target="_blank" rel="noreferrer" className="text-kumo-link underline">
                Vault admin
              </a>
              , under API &amp; MCP access. Stored encrypted.
            </p>
            <Switch label="Mark chosen albums as used for the podcast" checked={recordUsage} onCheckedChange={(v: boolean) => setRecordUsage(v)} />
            <p className="text-xs text-kumo-subtle">
              When you choose a cover, the album is recorded in the Vault with purpose "podcast", so <code>unused_months</code> picks skip it.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" loading={saving} onClick={() => void save()}>
                Save
              </Button>
              <Button variant="secondary" loading={testing} disabled={!data.api_key.set && !key.trim()} onClick={() => void runTest()}>
                Test connection
              </Button>
              {data.api_key.set && (
                <Button variant="secondary-destructive" onClick={() => void removeKey()}>
                  Remove key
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
        </div>
        <aside className="lg:col-span-2">
          <Section title="How it works">
            <ul className="list-disc space-y-1.5 pl-5 text-sm text-kumo-subtle">
              <li>In the episode editor, Find album art opens a search, starting from the episode title.</li>
              <li>Search by artist or album name. Only albums with cover art are shown.</li>
              <li>Choosing a cover copies the Vault's podcast version (square, 1500px or more) into your media storage as the episode artwork, optimised for Apple Podcasts.</li>
            </ul>
          </Section>
        </aside>
      </div>
    </div>
  );
}
