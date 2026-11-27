import { useEffect, useMemo, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { LinkExternalIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { notify } from '../../components/toast';
import { ErrorState, Loading, PageHeader, SaveBar } from '../../components/ui';
import { RowValue, SettingsGroup, SettingsPage, SettingsRow } from './settings-ui';

interface LinkRow {
  id: string;
  name: string;
  url: string;
  show: boolean;
  submit_url: string | null;
}

interface Resp {
  links: LinkRow[];
  itunes_show_id: string | null;
  feed_url: string;
  podcast_guid: string | null;
}

function DirectoryRow({ link, onChange }: { link: LinkRow; onChange: (patch: Partial<LinkRow>) => void }) {
  const has = !!link.url.trim();
  const inputId = `dir-${link.id}`;
  return (
    <li className="grid gap-x-6 gap-y-2 px-5 py-4 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto] sm:items-center sm:px-6">
      <div className="flex min-w-0 items-center justify-between gap-3 sm:block">
        <div className="min-w-0">
          <label htmlFor={inputId} className="block text-base font-medium text-kumo-strong">
            {link.name}
          </label>
          {!has && link.submit_url ? (
            <a href={link.submit_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm text-kumo-link hover:underline">
              Submit the show <LinkExternalIcon size={12} aria-hidden />
            </a>
          ) : (
            <span className="block text-sm text-kumo-subtle">{!has ? 'Not listed' : link.show ? 'On your website' : 'Hidden from your website'}</span>
          )}
        </div>
        {/* On phones the switch sits beside the name; from sm up it has its own column. */}
        <div className="sm:hidden">
          <Switch checked={link.show && has} disabled={!has} onCheckedChange={(v: boolean) => onChange({ show: v })} aria-label={`Show ${link.name} on your website`} />
        </div>
      </div>
      <Input id={inputId} className="w-full" placeholder={`Link to the show on ${link.name}`} value={link.url} onChange={(e) => onChange({ url: e.target.value })} />
      <div className="hidden sm:block">
        <Switch
          checked={link.show && has}
          disabled={!has}
          onCheckedChange={(v: boolean) => onChange({ show: v })}
          aria-label={`Show ${link.name} on your website`}
          title={has ? 'Show on your website' : 'Add a link first'}
        />
      </div>
    </li>
  );
}

export default function Distribution() {
  const { data, error, loading, reload, setData } = useApi<Resp>('/api/podcast/distribution');
  const [links, setLinks] = useState<LinkRow[]>([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (data) setLinks(data.links);
  }, [data]);
  const dirty = useMemo(() => !!data && JSON.stringify(links) !== JSON.stringify(data.links), [links, data]);

  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data) return loading ? <Loading /> : null;
  const update = (id: string, patch: Partial<LinkRow>) => setLinks(links.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  const listed = links.filter((l) => l.url.trim()).length;
  const shown = links.filter((l) => l.url.trim() && l.show).length;

  const save = async () => {
    setSaving(true);
    try {
      const r = await api.put<Pick<Resp, 'links' | 'itunes_show_id'>>('/api/podcast/distribution', { links: links.map(({ id, url, show }) => ({ id, url, show })) });
      setData({ ...data, ...r });
      notify.success('Distribution links saved');
    } catch (e) {
      notify.error(e, 'Not saved');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsPage header={<PageHeader title="Distribution" description="Where listeners can find the show, and which of those places your website links to." />}>

      <SettingsGroup title="Your feed" description="Submit this address to each directory. They check it for new episodes.">
        <SettingsRow label="Feed address" field>
          <ClipboardText size="base" text={data.feed_url} />
        </SettingsRow>
        {data.podcast_guid && (
          <SettingsRow label="Podcast GUID" help="Some directories ask for it." field>
            <ClipboardText size="base" text={data.podcast_guid} />
          </SettingsRow>
        )}
        {data.itunes_show_id && (
          <SettingsRow label="Apple Podcasts ID" help="Read from your Apple Podcasts link.">
            <RowValue>{data.itunes_show_id}</RowValue>
          </SettingsRow>
        )}
      </SettingsGroup>

      <SettingsGroup
        title="Directories"
        description="Paste the show's link from each directory. Switch one on to list it under “Listen on” on your website."
        actions={
          <span className="text-sm text-kumo-subtle tabular-nums">
            {listed} listed · {shown} on your website
          </span>
        }
      >
        <ul className="divide-y divide-kumo-line">
          {links.map((l) => (
            <DirectoryRow key={l.id} link={l} onChange={(patch) => update(l.id, patch)} />
          ))}
        </ul>
      </SettingsGroup>

      <SaveBar dirty={dirty}>
        <Button variant="secondary" disabled={!dirty || saving} onClick={() => setLinks(data.links)}>
          Discard changes
        </Button>
        <Button variant="primary" loading={saving} disabled={!dirty} onClick={save}>
          Save changes
        </Button>
      </SaveBar>
    </SettingsPage>
  );
}
