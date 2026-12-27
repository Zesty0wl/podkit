import { useEffect, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { Input } from '@cloudflare/kumo/components/input';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { notify } from '../../components/toast';
import { ErrorState } from '../../components/ui';
import { GroupActions, SettingsGroup, SettingsRow } from './settings-ui';

interface Settings {
  enabled: boolean;
  client_id: string;
  has_secret: boolean;
  redirect_uri: string;
}

/** "Sign in with Google" settings, at the bottom of the Users page. */
export function GoogleSignInSettings() {
  const { data, error, reload, setData } = useApi<Settings>('/api/google-sign-in');
  const [enabled, setEnabled] = useState(false);
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!data) return;
    setEnabled(data.enabled);
    setClientId(data.client_id);
  }, [data]);

  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return null;
  const dirty = enabled !== data.enabled || clientId.trim() !== data.client_id || secret.trim() !== '';
  const keepsSecret = data.has_secret && clientId.trim() === data.client_id;

  const save = async () => {
    setSaving(true);
    try {
      setData(await api.put<Settings>('/api/google-sign-in', { enabled, client_id: clientId, client_secret: secret || undefined }));
      setSecret('');
      notify.success('Google sign-in saved');
    } catch (e) {
      notify.error(e, "Couldn't save");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup
      id="google-sign-in"
      title="Google sign-in"
      description="Lets the people listed above sign in with a Gmail or Google Workspace account that has the same email address. It never adds anyone new, and passwords keep working."
    >
      <SettingsRow label="Sign in with Google" htmlFor="gsi-enabled" help="Shows a Google button on the sign-in page.">
        <Switch id="gsi-enabled" checked={enabled} onCheckedChange={(v: boolean) => setEnabled(v)} aria-label="Sign in with Google" />
      </SettingsRow>
      <SettingsRow label="Redirect URI" help="In Google Cloud Console, create an OAuth client ID of type Web application and add this exact address to it." stacked>
        <ClipboardText text={data.redirect_uri} />
      </SettingsRow>
      <SettingsRow label="OAuth client ID" htmlFor="gsi-client" field help="From that OAuth client.">
        <Input
          id="gsi-client"
          aria-label="Google sign-in client ID"
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          placeholder="1234-abc.apps.googleusercontent.com"
          autoComplete="off"
        />
      </SettingsRow>
      <SettingsRow label="OAuth client secret" htmlFor="gsi-secret" field help={keepsSecret ? 'Saved. Leave blank to keep it.' : 'Stored encrypted.'}>
        <SensitiveInput
          id="gsi-secret"
          aria-label="Google sign-in client secret"
          value={secret}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSecret(e.target.value)}
          placeholder={keepsSecret ? 'Saved' : 'GOCSPX-…'}
          autoComplete="new-password"
        />
      </SettingsRow>
      <GroupActions dirty={dirty}>
        <Button variant="primary" loading={saving} disabled={!dirty} onClick={() => void save()}>
          Save changes
        </Button>
      </GroupActions>
    </SettingsGroup>
  );
}
