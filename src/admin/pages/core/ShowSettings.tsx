import { useEffect, useMemo, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { useSession } from '../../lib/session';
import type { ShowCategory } from '../../../shared/podcast-categories';
import { ArtworkField } from '../../components/ArtworkField';
import { CategoryPicker } from '../../components/CategoryPicker';
import { PersonsEditor, type Person } from '../../components/PersonsEditor';
import { TimezoneSelect } from '../../components/TimezoneSelect';
import { notify } from '../../components/toast';
import { ErrorState, Loading, PageHeader, SaveBar } from '../../components/ui';
import { SettingsGroup, SettingsPage, SettingsRow, SettingsSwitchRow } from './settings-ui';

interface Podcast {
  title: string;
  description: string;
  author: string;
  email: string;
  website_url: string;
  language: string;
  copyright: string;
  explicit: boolean;
  categories: ShowCategory[];
  base_url: string;
  guid: string | null;
  podcast_type: 'episodic' | 'serial';
  podtrac_enabled: boolean;
  podtrac_prefix: string;
  op3_enabled: boolean;
  op3_prefix: string;
  description_footer: string;
  feed_redirect_enabled: boolean;
  feed_redirect_url: string;
  feed_redirect_type: number;
  new_feed_url_enabled: boolean;
  new_feed_url: string;
  funding_url: string;
  funding_text: string;
  location_name: string;
  location_geo: string;
  location_osm: string;
  persons: Person[];
  timezone: string;
  artwork_url: string | null;
  artwork_thumb_url: string | null;
  public_url: string;
  feed_url: string;
}

interface Resp {
  podcast: Podcast;
  excluded_download_ips: string[];
}

type Form = Omit<Podcast, 'artwork_url' | 'artwork_thumb_url' | 'public_url' | 'feed_url'> & { excluded_download_ips: string };

const EDITABLE: (keyof Form)[] = [
  'title', 'description', 'author', 'email', 'website_url', 'language', 'copyright', 'explicit', 'categories', 'base_url', 'guid',
  'podcast_type', 'podtrac_enabled', 'podtrac_prefix', 'op3_enabled', 'op3_prefix', 'description_footer', 'feed_redirect_enabled',
  'feed_redirect_url', 'feed_redirect_type', 'new_feed_url_enabled', 'new_feed_url', 'funding_url', 'funding_text', 'location_name',
  'location_geo', 'location_osm', 'persons', 'timezone', 'excluded_download_ips',
];

function toForm(r: Resp): Form {
  const out = {} as Record<string, unknown>;
  for (const k of EDITABLE) out[k] = k === 'excluded_download_ips' ? r.excluded_download_ips.join('\n') : r.podcast[k as keyof Podcast];
  return out as Form;
}

export default function ShowSettings() {
  const { refresh } = useSession();
  const { data, error, loading, reload, setData } = useApi<Resp>('/api/podcast');
  const [form, setForm] = useState<Form | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (data) setForm(toForm(data));
  }, [data]);
  const original = useMemo(() => (data ? toForm(data) : null), [data]);
  const changed = useMemo(() => {
    if (!form || !original) return {};
    const out: Record<string, unknown> = {};
    for (const k of EDITABLE) if (JSON.stringify(form[k]) !== JSON.stringify(original[k])) out[k] = form[k];
    if (out.persons) out.persons = (out.persons as Person[]).filter((p) => p.name.trim());
    return out;
  }, [form, original]);
  const dirty = Object.keys(changed).length > 0;

  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data || !form) return loading ? <Loading /> : null;
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm({ ...form, [k]: v });
  const p = data.podcast;

  const save = async () => {
    setSaving(true);
    try {
      setData(await api.patch<Resp>('/api/podcast', changed));
      await refresh();
      notify.success('Show settings saved');
    } catch (e) {
      notify.error(e, 'Not saved');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsPage header={<PageHeader title="Show settings" description="Details that appear in podcast apps, directories and on your website." />}>

      <SettingsGroup title="Show details">
        <SettingsRow label="Title" htmlFor="show-title" field>
          <Input id="show-title" value={form.title} onChange={(e) => set('title', e.target.value)} />
        </SettingsRow>
        <SettingsRow label="Author" help="Shown as the show's creator in apps." htmlFor="show-author" field>
          <Input id="show-author" value={form.author} onChange={(e) => set('author', e.target.value)} />
        </SettingsRow>
        <SettingsRow label="Owner email" help="Directories use it to confirm you own the show." htmlFor="show-email" field>
          <Input id="show-email" type="email" value={form.email} onChange={(e) => set('email', e.target.value)} />
        </SettingsRow>
        <SettingsRow label="Description" help="The show summary in apps, directories and on your website." htmlFor="show-description" stacked>
          <InputArea id="show-description" aria-label="Description" rows={6} className="w-full" value={form.description} onValueChange={(v) => set('description', v)} />
        </SettingsRow>
        <SettingsRow label="Categories" help="Apple Podcasts lists the show under the first one." stacked>
          <CategoryPicker value={form.categories} onChange={(v) => set('categories', v)} />
        </SettingsRow>
        <SettingsRow
          label="Show type"
          help={form.podcast_type === 'serial' ? 'Apps suggest starting from the first episode.' : 'Apps show the newest episode first.'}
          field
        >
          <Select
            aria-label="Show type"
            className="w-full"
            value={form.podcast_type}
            onValueChange={(v) => set('podcast_type', (v as Form['podcast_type']) ?? 'episodic')}
            items={{ episodic: 'Episodic', serial: 'Serial' }}
          />
        </SettingsRow>
        <SettingsRow label="Language" help="A language code such as en-GB." htmlFor="show-language" field>
          <Input id="show-language" value={form.language} onChange={(e) => set('language', e.target.value)} />
        </SettingsRow>
        <SettingsRow label="Copyright" htmlFor="show-copyright" field>
          <Input id="show-copyright" value={form.copyright} onChange={(e) => set('copyright', e.target.value)} />
        </SettingsRow>
        <SettingsRow label="Website" help="Your show's main website, if it isn't the PodKit site." htmlFor="show-website" field>
          <Input id="show-website" placeholder="https://" value={form.website_url} onChange={(e) => set('website_url', e.target.value)} />
        </SettingsRow>
        <SettingsSwitchRow
          label="Explicit content"
          help="Marks the show as explicit in Apple Podcasts and other apps."
          checked={form.explicit}
          onChange={(v) => set('explicit', v)}
        />
      </SettingsGroup>

      <SettingsGroup title="Artwork" description="Saved as soon as you upload it, separately from the other settings.">
        <div className="px-5 py-4 sm:px-6">
          <ArtworkField<Resp>
            imageUrl={p.artwork_thumb_url}
            fallbackUrl={p.artwork_url}
            uploadPath="/api/podcast/artwork"
            onChange={async (r) => {
              setData({ podcast: r.podcast, excluded_download_ips: data.excluded_download_ips });
              await refresh();
            }}
            label="Show artwork"
          />
        </div>
      </SettingsGroup>

      <SettingsGroup title="Address and time zone">
        <SettingsRow
          label="Public address"
          help="Used for the feed, audio links and the website. Leave empty to use this console's address."
          htmlFor="show-base-url"
          field
        >
          <Input id="show-base-url" placeholder="https://podcast.example.com" value={form.base_url} onChange={(e) => set('base_url', e.target.value)} />
        </SettingsRow>
        <SettingsRow label="Feed address" help="Submit this to podcast directories." field>
          <ClipboardText size="base" text={p.feed_url} />
        </SettingsRow>
        <SettingsRow label="Time zone" help="For publishing schedules and daily stats." htmlFor="show-tz" field>
          <TimezoneSelect id="show-tz" value={form.timezone} onChange={(v) => set('timezone', v)} />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Hosts and crew" description="The people on the show, listed by apps that support Podcasting 2.0 and on your website.">
        <div className="flex flex-col gap-3 px-5 py-4 sm:px-6">
          <PersonsEditor value={form.persons} onChange={(v) => set('persons', v)} addLabel="Add a person" />
        </div>
      </SettingsGroup>

      <SettingsGroup title="Support and location" description="Podcasting 2.0 extras that supporting apps show alongside the show.">
        <SettingsRow label="Support link" help="Where listeners can support the show." htmlFor="show-funding-url" field>
          <Input id="show-funding-url" placeholder="https://" value={form.funding_url} onChange={(e) => set('funding_url', e.target.value)} />
        </SettingsRow>
        <SettingsRow label="Support link text" htmlFor="show-funding-text" field>
          <Input id="show-funding-text" placeholder="Support the show" value={form.funding_text} onChange={(e) => set('funding_text', e.target.value)} />
        </SettingsRow>
        <SettingsRow label="Location" help="Where the show is made or what it's about." htmlFor="show-location" field>
          <Input id="show-location" placeholder="London, UK" value={form.location_name} onChange={(e) => set('location_name', e.target.value)} />
        </SettingsRow>
        <SettingsRow label="Coordinates" htmlFor="show-geo" field>
          <Input id="show-geo" className="font-mono" placeholder="geo:51.5072,-0.1276" value={form.location_geo} onChange={(e) => set('location_geo', e.target.value)} />
        </SettingsRow>
        <SettingsRow label="OpenStreetMap ID" htmlFor="show-osm" field>
          <Input id="show-osm" className="font-mono" placeholder="R65606" value={form.location_osm} onChange={(e) => set('location_osm', e.target.value)} />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Feed">
        <SettingsRow
          label="Episode description footer"
          help="HTML added to the end of every episode description in the feed, such as links and credits."
          htmlFor="show-footer"
          stacked
        >
          <InputArea
            id="show-footer"
            aria-label="Episode description footer"
            rows={5}
            className="w-full font-mono text-sm"
            value={form.description_footer}
            onValueChange={(v) => set('description_footer', v)}
          />
        </SettingsRow>
        <SettingsRow
          label="Podcast GUID"
          help="Identifies the show across hosts. Don't change it once directories know the show; clear it to generate a new one."
          htmlFor="show-guid"
          field
        >
          <Input id="show-guid" className="font-mono" value={form.guid ?? ''} onChange={(e) => set('guid', e.target.value)} />
        </SettingsRow>
        <SettingsSwitchRow
          label="Announce a new feed address"
          help="Tells apps the show has a new feed URL (itunes:new-feed-url)."
          checked={form.new_feed_url_enabled}
          onChange={(v) => set('new_feed_url_enabled', v)}
        >
          <Input aria-label="New feed URL" placeholder="https://" value={form.new_feed_url} onChange={(e) => set('new_feed_url', e.target.value)} />
        </SettingsSwitchRow>
        <SettingsSwitchRow
          label="Redirect this feed"
          help="Only when moving the show away from PodKit. Apps follow a permanent redirect and stop checking here."
          checked={form.feed_redirect_enabled}
          onChange={(v) => set('feed_redirect_enabled', v)}
        >
          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_16rem]">
            <Input aria-label="Redirect to" placeholder="https://" value={form.feed_redirect_url} onChange={(e) => set('feed_redirect_url', e.target.value)} />
            <Select
              aria-label="Redirect type"
              className="w-full"
              value={String(form.feed_redirect_type)}
              onValueChange={(v) => set('feed_redirect_type', Number(v) || 301)}
              items={{ '301': 'Permanent (301)', '302': 'Temporary (302)' }}
            />
          </div>
        </SettingsSwitchRow>
      </SettingsGroup>

      <SettingsGroup title="Measurement prefixes" description="Send audio requests through third-party analytics on their way to your files.">
        <SettingsSwitchRow label="OP3" help="The Open Podcast Prefix Project: free, open download stats." checked={form.op3_enabled} onChange={(v) => set('op3_enabled', v)}>
          <Input aria-label="OP3 prefix" className="w-full font-mono" value={form.op3_prefix} onChange={(e) => set('op3_prefix', e.target.value)} />
        </SettingsSwitchRow>
        <SettingsSwitchRow label="Podtrac" checked={form.podtrac_enabled} onChange={(v) => set('podtrac_enabled', v)}>
          <Input aria-label="Podtrac prefix" className="w-full font-mono" value={form.podtrac_prefix} onChange={(e) => set('podtrac_prefix', e.target.value)} />
        </SettingsSwitchRow>
      </SettingsGroup>

      <SettingsGroup title="Download stats">
        <SettingsRow
          label="Excluded IP addresses"
          help="Downloads from these addresses aren't counted, so your own listening doesn't skew the numbers. One per line; IPv4 or IPv6."
          htmlFor="show-ips"
          stacked
        >
          <InputArea
            id="show-ips"
            aria-label="Excluded IP addresses"
            rows={4}
            className="w-full font-mono text-sm"
            value={form.excluded_download_ips}
            onValueChange={(v) => set('excluded_download_ips', v)}
          />
        </SettingsRow>
      </SettingsGroup>

      <SaveBar dirty={dirty}>
        <Button variant="secondary" disabled={!dirty || saving} onClick={() => setForm(original)}>
          Discard changes
        </Button>
        <Button variant="primary" loading={saving} disabled={!dirty} onClick={save}>
          Save changes
        </Button>
      </SaveBar>
    </SettingsPage>
  );
}
