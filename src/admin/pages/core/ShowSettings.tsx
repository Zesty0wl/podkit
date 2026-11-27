import { useEffect, useMemo, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Switch } from '@cloudflare/kumo/components/switch';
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
import { ErrorState, FieldGrid, FieldLabel, Loading, NativeSelect, PageHeader, SaveBar, Section } from '../../components/ui';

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
    <>
      <PageHeader title="Show settings" description="Details that appear in podcast apps, directories and on your website." />
      <div className="space-y-5">
        <Section title="Show">
          <Input label="Title" value={form.title} onChange={(e) => set('title', e.target.value)} />
          <FieldGrid>
            <Input label="Author" value={form.author} onChange={(e) => set('author', e.target.value)} description="Shown as the show's creator in apps." />
            <Input label="Owner email" type="email" value={form.email} onChange={(e) => set('email', e.target.value)} description="Directories use it to confirm you own the show." />
          </FieldGrid>
          <InputArea label="Description" rows={5} value={form.description} onValueChange={(v) => set('description', v)} />
          <CategoryPicker value={form.categories} onChange={(v) => set('categories', v)} />
          <FieldGrid cols={3}>
            <Input label="Language" value={form.language} onChange={(e) => set('language', e.target.value)} description="e.g. en-GB" />
            <div>
              <FieldLabel htmlFor="ptype">Show type</FieldLabel>
              <NativeSelect
                id="ptype"
                label="Show type"
                className="w-full"
                value={form.podcast_type}
                onChange={(v) => set('podcast_type', v as Form['podcast_type'])}
                options={[
                  { value: 'episodic', label: 'Episodic (newest first)' },
                  { value: 'serial', label: 'Serial (play in order)' },
                ]}
              />
            </div>
            <Input label="Copyright" value={form.copyright} onChange={(e) => set('copyright', e.target.value)} />
          </FieldGrid>
          <Input label="Website" placeholder="https://" value={form.website_url} onChange={(e) => set('website_url', e.target.value)} description="Your show's main website (if it isn't the PodKit site)." />
          <Checkbox label="The show contains explicit content" checked={form.explicit} onCheckedChange={(v: boolean) => set('explicit', v)} />
        </Section>

        <Section title="Artwork" description="Saved straight away. Apple requires a square JPEG or PNG between 1400 and 3000 pixels.">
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
        </Section>

        <Section title="Address and time zone">
          <Input
            label="Public address"
            placeholder="https://podcast.example.com"
            value={form.base_url}
            onChange={(e) => set('base_url', e.target.value)}
            description="Used for the feed, audio links and the website. Leave empty to use the address this console is on."
          />
          <div>
            <FieldLabel>Your feed</FieldLabel>
            <ClipboardText text={p.feed_url} />
          </div>
          <div className="max-w-sm">
            <FieldLabel htmlFor="tz" hint="for schedules and daily stats">
              Time zone
            </FieldLabel>
            <TimezoneSelect id="tz" value={form.timezone} onChange={(v) => set('timezone', v)} />
          </div>
        </Section>

        <Section title="Hosts and crew" description="Podcasting 2.0 people tags for the whole show.">
          <PersonsEditor value={form.persons} onChange={(v) => set('persons', v)} addLabel="Add host" />
        </Section>

        <Section title="Funding and location" description="Podcasting 2.0 extras shown by supporting apps.">
          <FieldGrid>
            <Input label="Support link" placeholder="https://" value={form.funding_url} onChange={(e) => set('funding_url', e.target.value)} />
            <Input label="Support link text" placeholder="Support the show" value={form.funding_text} onChange={(e) => set('funding_text', e.target.value)} />
          </FieldGrid>
          <FieldGrid cols={3}>
            <Input label="Location" placeholder="London, UK" value={form.location_name} onChange={(e) => set('location_name', e.target.value)} />
            <Input label="Coordinates" placeholder="geo:51.5072,-0.1276" value={form.location_geo} onChange={(e) => set('location_geo', e.target.value)} />
            <Input label="OpenStreetMap ID" placeholder="R65606" value={form.location_osm} onChange={(e) => set('location_osm', e.target.value)} />
          </FieldGrid>
        </Section>

        <Section title="Feed">
          <InputArea
            label="Episode description footer"
            rows={3}
            value={form.description_footer}
            onValueChange={(v) => set('description_footer', v)}
            description="HTML added to the end of every episode description in the feed (links, credits)."
          />
          <Input
            label="Podcast GUID"
            value={form.guid ?? ''}
            onChange={(e) => set('guid', e.target.value)}
            description="Identifies the show across hosts. Don't change it after directories know about the show; clear it to generate a new one."
          />
          <div className="space-y-3 rounded-lg border border-kumo-line p-4">
            <Switch label="Announce a new feed address (itunes:new-feed-url)" checked={form.new_feed_url_enabled} onCheckedChange={(v: boolean) => set('new_feed_url_enabled', v)} />
            {form.new_feed_url_enabled && <Input label="New feed URL" placeholder="https://" value={form.new_feed_url} onChange={(e) => set('new_feed_url', e.target.value)} />}
          </div>
          <div className="space-y-3 rounded-lg border border-kumo-line p-4">
            <Switch label="Redirect this feed to another address" checked={form.feed_redirect_enabled} onCheckedChange={(v: boolean) => set('feed_redirect_enabled', v)} />
            {form.feed_redirect_enabled && (
              <FieldGrid>
                <Input label="Redirect to" placeholder="https://" value={form.feed_redirect_url} onChange={(e) => set('feed_redirect_url', e.target.value)} />
                <div>
                  <FieldLabel htmlFor="rtype">Redirect type</FieldLabel>
                  <NativeSelect
                    id="rtype"
                    label="Redirect type"
                    className="w-full"
                    value={String(form.feed_redirect_type)}
                    onChange={(v) => set('feed_redirect_type', Number(v))}
                    options={[
                      { value: '301', label: '301 Permanent (moving hosts)' },
                      { value: '302', label: '302 Temporary' },
                    ]}
                  />
                </div>
              </FieldGrid>
            )}
            <p className="text-xs text-kumo-subtle">Only use this when moving the show away from PodKit. Apps follow a permanent redirect and stop asking here.</p>
          </div>
        </Section>

        <Section title="Measurement prefixes" description="Route audio requests through third-party analytics before they reach your files.">
          <div className="space-y-3">
            <Switch label="OP3 (Open Podcast Prefix Project)" checked={form.op3_enabled} onCheckedChange={(v: boolean) => set('op3_enabled', v)} />
            {form.op3_enabled && <Input label="OP3 prefix" value={form.op3_prefix} onChange={(e) => set('op3_prefix', e.target.value)} />}
            <Switch label="Podtrac" checked={form.podtrac_enabled} onCheckedChange={(v: boolean) => set('podtrac_enabled', v)} />
            {form.podtrac_enabled && <Input label="Podtrac prefix" value={form.podtrac_prefix} onChange={(e) => set('podtrac_prefix', e.target.value)} />}
          </div>
        </Section>

        <Section title="Download stats" description="Requests from these IP addresses aren't counted, so your own listening doesn't skew the numbers.">
          <InputArea
            label="Excluded IP addresses"
            rows={4}
            value={form.excluded_download_ips}
            onValueChange={(v) => set('excluded_download_ips', v)}
            description="One per line (or comma-separated). IPv4 or IPv6."
            className="font-mono"
          />
        </Section>
      </div>
      <SaveBar dirty={dirty}>
        <Button variant="secondary" disabled={!dirty || saving} onClick={() => setForm(original)}>
          Discard changes
        </Button>
        <Button variant="primary" loading={saving} disabled={!dirty} onClick={save}>
          Save changes
        </Button>
      </SaveBar>
    </>
  );
}
