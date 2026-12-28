/** Which ways to sign in are on, at the bottom of the Users page. */
import { useState, type ReactNode } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import { notify } from '../../components/toast';
import { ErrorState } from '../../components/ui';
import { noAutofill, typed } from './sign-in-ui';
import { GroupActions, SettingsGroup, SettingsRow } from './settings-ui';

interface Settings {
  google: { enabled: boolean; client_id: string; has_secret: boolean; redirect_uri: string };
  apple: { enabled: boolean; services_id: string; team_id: string; key_id: string; has_key: boolean; redirect_uri: string; domain: string };
  email: { enabled: boolean; from: string; available: boolean };
  password: { off: boolean; can_turn_off: boolean };
}
type Save = (method: keyof Settings, body: Record<string, unknown>, done: string) => Promise<boolean>;

export function SignInSettings() {
  const { data, error, reload, setData } = useApi<Settings>('/api/sign-in');
  const { refresh } = useSession();
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return null;

  const save: Save = async (method, body, done) => {
    try {
      setData(await api.put<Settings>(`/api/sign-in/${method}`, body));
      await refresh();
      notify.success(done);
      return true;
    } catch (e) {
      notify.error(e, "Couldn't save");
      return false;
    }
  };

  return (
    <>
      <Email s={data.email} save={save} />
      <Apple s={data.apple} save={save} />
      <Google s={data.google} save={save} />
      <Passwords s={data.password} save={save} />
    </>
  );
}

function Actions({ dirty, onSave, label = 'Save changes', note }: { dirty: boolean; onSave: () => Promise<unknown>; label?: string; note?: ReactNode }) {
  const [busy, setBusy] = useState(false);
  return (
    <GroupActions dirty={dirty} note={note}>
      <Button
        variant="primary"
        loading={busy}
        disabled={!dirty}
        onClick={() => {
          setBusy(true);
          void onSave().finally(() => setBusy(false));
        }}
      >
        {label}
      </Button>
    </GroupActions>
  );
}

/** Applies an edit, and turns the method on when that completes its details for the first time. */
function filled<T extends { enabled: boolean }>(f: T, edit: Partial<T>, firstTime: boolean, complete: (f: T) => boolean): T {
  const next = { ...f, ...edit };
  return firstTime && !complete(f) && complete(next) ? { ...next, enabled: true } : next;
}

function Email({ s, save }: { s: Settings['email']; save: Save }) {
  const { session } = useSession();
  const [f, setF] = useState({ enabled: s.enabled, from: s.from });
  const fill = (v: Partial<typeof f>) => setF(filled(f, v, !s.from, (x) => !!x.from.trim()));
  const dirty = f.enabled !== s.enabled || f.from.trim() !== s.from;
  return (
    <SettingsGroup id="sign-in-email" title="Email sign-in" description="Sends a code and a link to anyone listed above when they ask to sign in. PodKit emails invites too.">
      {s.available ? (
        <>
          <SettingsRow label="Emailed codes" htmlFor="si-email-on">
            <Switch id="si-email-on" checked={f.enabled} onCheckedChange={(v: boolean) => setF({ ...f, enabled: v })} aria-label="Emailed codes" />
          </SettingsRow>
          <SettingsRow label="Send from" htmlFor="si-email-from" field help="An address on a domain set up for Email Sending in your Cloudflare account.">
            <Input {...noAutofill} id="si-email-from" type="text" inputMode="email" placeholder="podcast@example.com" value={f.from} onChange={typed((v) => fill({ from: v }))} />
          </SettingsRow>
          <Actions
            dirty={dirty}
            label={f.enabled ? 'Send a test and save' : 'Save changes'}
            note={f.enabled && dirty ? `A test goes to ${session.user?.email}.` : undefined}
            onSave={() => save('email', f, f.enabled ? 'Email sign-in is on. Check your inbox for the test.' : 'Email sign-in saved')}
          />
        </>
      ) : (
        <SettingsRow label="Not available yet" help="This deployment can’t send email. Add the EMAIL binding to your Wrangler config and deploy again: the README explains how." />
      )}
    </SettingsGroup>
  );
}

function Google({ s, save }: { s: Settings['google']; save: Save }) {
  const [f, setF] = useState({ enabled: s.enabled, client_id: s.client_id, client_secret: '' });
  const fill = (v: Partial<typeof f>) => setF(filled(f, v, !s.has_secret, (x) => !!(x.client_id.trim() && x.client_secret.trim())));
  const dirty = f.enabled !== s.enabled || f.client_id.trim() !== s.client_id || !!f.client_secret.trim();
  const keeps = s.has_secret && f.client_id.trim() === s.client_id;
  return (
    <SettingsGroup
      id="sign-in-google"
      title="Google sign-in"
      description="Gmail and Google Workspace accounts work straight away if the email matches. Other Google accounts can be connected from an invite or the Account page."
    >
      <SettingsRow label="Continue with Google" htmlFor="si-google-on">
        <Switch id="si-google-on" checked={f.enabled} onCheckedChange={(v: boolean) => setF({ ...f, enabled: v })} aria-label="Continue with Google" />
      </SettingsRow>
      <SettingsRow label="Redirect URI" help="In Google Cloud Console, create an OAuth client ID of type Web application and add this exact address to it." stacked>
        <ClipboardText text={s.redirect_uri} />
      </SettingsRow>
      <SettingsRow label="Client ID" htmlFor="si-google-id" field>
        <Input {...noAutofill} id="si-google-id" placeholder="1234-abc.apps.googleusercontent.com" value={f.client_id} onChange={typed((v) => fill({ client_id: v }))} />
      </SettingsRow>
      <SettingsRow label="Client secret" htmlFor="si-google-secret" field help={keeps ? 'Saved. Leave blank to keep it.' : 'Stored encrypted.'}>
        <Input
          {...noAutofill}
          id="si-google-secret"
          aria-label="Google client secret"
          className="font-mono"
          spellCheck={false}
          placeholder={keeps ? 'Saved' : 'GOCSPX-…'}
          value={f.client_secret}
          onChange={typed((v) => fill({ client_secret: v }))}
        />
      </SettingsRow>
      <Actions
        dirty={dirty}
        onSave={async () => {
          if (await save('google', f, 'Google sign-in saved')) setF({ ...f, client_id: f.client_id.trim(), client_secret: '' });
        }}
      />
    </SettingsGroup>
  );
}

function Apple({ s, save }: { s: Settings['apple']; save: Save }) {
  const [f, setF] = useState({ enabled: s.enabled, services_id: s.services_id, team_id: s.team_id, key_id: s.key_id, private_key: '' });
  const fill = (v: Partial<typeof f>) => setF(filled(f, v, !s.has_key, (x) => !!(x.services_id.trim() && x.team_id.trim() && x.key_id.trim() && x.private_key.trim())));
  const dirty = f.enabled !== s.enabled || f.services_id.trim() !== s.services_id || f.team_id.trim() !== s.team_id || f.key_id.trim() !== s.key_id || !!f.private_key.trim();
  const keeps = s.has_key && f.key_id.trim() === s.key_id;
  return (
    <SettingsGroup
      id="sign-in-apple"
      title="Apple sign-in"
      description="iCloud addresses work straight away if the email matches. Other Apple Accounts, and Hide My Email, can be connected from an invite or the Account page. Needs a paid Apple Developer membership."
    >
      <SettingsRow label="Continue with Apple" htmlFor="si-apple-on">
        <Switch id="si-apple-on" checked={f.enabled} onCheckedChange={(v: boolean) => setF({ ...f, enabled: v })} aria-label="Continue with Apple" />
      </SettingsRow>
      <SettingsRow label="Domain and return URL" help="In your Apple Developer account, turn on Sign in with Apple for a Services ID and add both of these to it." stacked>
        <div className="flex flex-col gap-2">
          <ClipboardText text={s.domain} />
          <ClipboardText text={s.redirect_uri} />
        </div>
      </SettingsRow>
      <SettingsRow label="Services ID" htmlFor="si-apple-id" field>
        <Input {...noAutofill} id="si-apple-id" placeholder="com.example.podcast.signin" value={f.services_id} onChange={typed((v) => fill({ services_id: v }))} />
      </SettingsRow>
      <SettingsRow label="Team ID" htmlFor="si-apple-team" field>
        <Input {...noAutofill} id="si-apple-team" placeholder="AB12CD34EF" value={f.team_id} onChange={typed((v) => fill({ team_id: v }))} />
      </SettingsRow>
      <SettingsRow label="Key ID" htmlFor="si-apple-key-id" field help="From a key with Sign in with Apple turned on.">
        <Input {...noAutofill} id="si-apple-key-id" placeholder="GH56IJ78KL" value={f.key_id} onChange={typed((v) => fill({ key_id: v }))} />
      </SettingsRow>
      <SettingsRow label="Private key" help={keeps ? 'Saved. Leave blank to keep it.' : 'Everything in the .p8 file Apple gave you. Stored encrypted.'} stacked>
        <InputArea
          {...noAutofill}
          aria-label="Apple private key"
          className="w-full font-mono"
          rows={3}
          spellCheck={false}
          placeholder={keeps ? 'Saved' : '-----BEGIN PRIVATE KEY-----'}
          value={f.private_key}
          onChange={typed((v) => fill({ private_key: v }))}
        />
      </SettingsRow>
      <Actions
        dirty={dirty}
        onSave={async () => {
          if (await save('apple', f, 'Apple sign-in saved'))
            setF({ ...f, services_id: f.services_id.trim(), team_id: f.team_id.trim().toUpperCase(), key_id: f.key_id.trim().toUpperCase(), private_key: '' });
        }}
      />
    </SettingsGroup>
  );
}

function Passwords({ s, save }: { s: Settings['password']; save: Save }) {
  const [busy, setBusy] = useState(false);
  const blocked = !s.off && !s.can_turn_off;
  return (
    <SettingsGroup id="sign-in-password" title="Passwords">
      <SettingsRow
        label="Allow passwords"
        htmlFor="si-password"
        help={
          blocked
            ? 'To turn these off, first sign in yourself with Google, Apple or an emailed code.'
            : 'Saved passwords stop working while this is off, and work again if you turn it back on. If you’re ever locked out, the deployment’s SECRET_KEY lets you back in.'
        }
      >
        <Switch
          id="si-password"
          checked={!s.off}
          disabled={busy || blocked}
          aria-label="Allow passwords"
          onCheckedChange={(v: boolean) => {
            setBusy(true);
            void save('password', { off: !v }, v ? 'Passwords are on' : 'Passwords are off').finally(() => setBusy(false));
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
