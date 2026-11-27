import { useEffect, useMemo, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { ArrowSquareOut } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { notify } from '../../components/toast';
import { ErrorState, FieldLabel, Loading, PageHeader, SaveBar, Section } from '../../components/ui';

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
    <>
      <PageHeader title="Distribution" description="Where listeners can find the show. Links you tick appear on your website." />
      <div className="space-y-5">
        <Section title="Your feed" description="Submit this address to each directory.">
          <div>
            <FieldLabel>RSS feed</FieldLabel>
            <ClipboardText text={data.feed_url} />
          </div>
          {data.podcast_guid && (
            <div>
              <FieldLabel>Podcast GUID</FieldLabel>
              <ClipboardText size="base" text={data.podcast_guid} />
            </div>
          )}
        </Section>
        <Section title="Directories">
          <ul className="divide-y divide-kumo-line">
            {links.map((l) => (
              <li key={l.id} className="grid gap-2 py-3 first:pt-0 last:pb-0 sm:grid-cols-[10rem_1fr_auto] sm:items-center">
                <div className="flex items-center justify-between gap-2 sm:block">
                  <span className="font-medium text-kumo-default">{l.name}</span>
                  {l.submit_url && !l.url && (
                    <a href={l.submit_url} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-xs text-kumo-link hover:underline sm:mt-0.5">
                      Submit <ArrowSquareOut size={12} aria-hidden />
                    </a>
                  )}
                </div>
                <Input aria-label={`${l.name} link`} placeholder={`https:// link to the show on ${l.name}`} value={l.url} onChange={(e) => update(l.id, { url: e.target.value })} />
                <Checkbox label="Show on website" checked={l.show && !!l.url.trim()} disabled={!l.url.trim()} onCheckedChange={(v: boolean) => update(l.id, { show: v })} />
              </li>
            ))}
          </ul>
          {data.itunes_show_id && <p className="text-sm text-kumo-subtle">Apple Podcasts ID: {data.itunes_show_id}</p>}
        </Section>
      </div>
      <SaveBar dirty={dirty}>
        <Button variant="secondary" disabled={!dirty || saving} onClick={() => setLinks(data.links)}>
          Discard changes
        </Button>
        <Button variant="primary" loading={saving} disabled={!dirty} onClick={save}>
          Save links
        </Button>
      </SaveBar>
    </>
  );
}
