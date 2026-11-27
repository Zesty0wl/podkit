/**
 * Episode editor. Follows the old wizard's order (title & art → audio → transcript & notes →
 * details → publish) as steps you can move between freely. A new episode is created as a draft
 * as soon as it has a title, so uploads and transcripts have something to attach to.
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { ArrowLeft, ArrowRight, ArrowSquareOut, ChartLine, ChatsCircle, FloppyDisk, Trash, Warning } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { Link, navigate, setSearchParams, useParams, useSearchParams } from '../../lib/router';
import { can, useSession } from '../../lib/session';
import { ArtworkField } from '../../components/ArtworkField';
import { useConfirm } from '../../components/ConfirmDialog';
import { DescriptionEditor } from '../../components/DescriptionEditor';
import { PersonsEditor } from '../../components/PersonsEditor';
import { StatusBadge } from '../../components/StatusBadge';
import { notify } from '../../components/toast';
import { ErrorState, FieldGrid, FieldLabel, Loading, NativeSelect, PageHeader, Section } from '../../components/ui';
import { AudioSection } from './episode/AudioSection';
import { PublishSection } from './episode/PublishSection';
import { SoundbitesEditor } from './episode/SoundbitesEditor';
import { formPatch, toForm, type EpisodeForm, type EpisodeResponse } from './episode/types';

const TranscriptPanel = lazy(() => import('../transcript/TranscriptPanel'));
const GenerateDescriptionButton = lazy(() => import('../zen/GenerateDescriptionButton'));
const VaultArtPicker = lazy(() => import('../vault/VaultArtPicker'));

const STEPS = [
  { value: 'basics', label: 'Title & artwork' },
  { value: 'audio', label: 'Audio' },
  { value: 'notes', label: 'Transcript & notes' },
  { value: 'details', label: 'Details' },
  { value: 'publish', label: 'Publish' },
];

interface NextNumbers {
  season_number: number | null;
  episode_number: number;
  recent_titles: { title: string; season: number | null; episode: number | null }[];
}

export default function EpisodeEditor() {
  const { id } = useParams<{ id?: string }>();
  return id && id !== 'new' ? <EditEpisode id={Number(id)} /> : <NewEpisode />;
}

function RecentTitles({ titles }: { titles: NextNumbers['recent_titles'] }) {
  if (!titles.length) return null;
  return (
    <div className="text-sm">
      <p className="mb-1 font-medium text-kumo-subtle">Recent episodes</p>
      <ul className="space-y-0.5 text-kumo-subtle">
        {titles.map((t, i) => (
          <li key={i} className="truncate">
            {t.title}
          </li>
        ))}
      </ul>
    </div>
  );
}

function NewEpisode() {
  const next = useApi<NextNumbers>('/api/episodes/next-numbers');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const n = next.data;
      const r = await api.post<EpisodeResponse>('/api/episodes', {
        title,
        ...(n ? { episode_number: n.episode_number, season_number: n.season_number } : {}),
      });
      navigate(`/admin/episodes/${r.episode.id}?step=basics`, { replace: true });
    } catch (err) {
      notify.error(err, 'Could not create the episode');
      setBusy(false);
    }
  };
  return (
    <>
      <PageHeader title="New episode" back={<Link href="/admin/episodes" className="text-kumo-subtle hover:underline">← Episodes</Link>} />
      <Section title="Start with a title" description="The episode is saved as a draft straight away; nothing is public until you publish it.">
        <form onSubmit={submit} className="space-y-4">
          <Input label="Episode title" size="lg" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Enter the episode title" />
          {next.data && (
            <p className="text-sm text-kumo-subtle">
              Suggested numbering: {next.data.season_number !== null ? `season ${next.data.season_number}, ` : ''}episode {next.data.episode_number}. You can change it under Details.
            </p>
          )}
          <RecentTitles titles={next.data?.recent_titles ?? []} />
          <Button type="submit" variant="primary" icon={ArrowRight} loading={busy} disabled={!title.trim()}>
            Create draft
          </Button>
        </form>
      </Section>
    </>
  );
}

function EditEpisode({ id }: { id: number }) {
  const { session } = useSession();
  const readOnly = !can(session.user, 'editor');
  const sp = useSearchParams();
  const step = STEPS.some((s) => s.value === sp.get('step')) ? sp.get('step')! : 'basics';
  const { data, error, loading, reload, setData } = useApi<EpisodeResponse>(`/api/episodes/${id}`);
  const show = useApi<{ podcast: { timezone: string; description_footer: string; title: string } }>('/api/podcast');
  const timezone = show.data?.podcast.timezone ?? 'Europe/London';
  const [form, setForm] = useState<EpisodeForm | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmEl, confirm] = useConfirm();

  // Reset the form whenever a fresh copy of the episode arrives.
  useEffect(() => {
    if (data) setForm(toForm(data.episode));
  }, [data]);

  const ep = data?.episode;
  const patch = useMemo(() => (ep && form ? formPatch(ep, form) : {}), [ep, form]);
  const dirty = Object.keys(patch).length > 0;

  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', h);
    return () => removeEventListener('beforeunload', h);
  }, [dirty]);

  const applyResponse = useCallback(
    (r: EpisodeResponse) => {
      setData(r);
      if (r.warnings?.length) notify.warning('Check this episode', r.warnings.join(' '));
    },
    [setData],
  );

  /** Keep unsaved form edits when only media changed on the server. */
  const mediaUpdated = useCallback(
    (r: EpisodeResponse) => {
      const keep = form && ep ? formPatch(ep, form) : {};
      setData(r);
      if (Object.keys(keep).length) setTimeout(() => setForm((f) => (f ? { ...f, ...(keep as Partial<EpisodeForm>) } : f)), 0);
    },
    [form, ep, setData],
  );

  const save = async (extra: Record<string, unknown> = {}) => {
    if (!ep) return;
    const body = { ...patch, ...extra };
    if (!Object.keys(body).length) return;
    if (body.title !== undefined && !String(body.title).trim()) {
      notify.error('The episode needs a title.', 'Not saved');
      return;
    }
    setSaving(true);
    try {
      const r = await api.patch<EpisodeResponse>(`/api/episodes/${ep.id}`, body);
      applyResponse(r);
      if (r.publish_deferred) notify.info('It will go live when the audio download finishes');
      else if (extra.status === 'published' && r.episode.is_live) notify.success('Episode published');
      else if (extra.status === 'scheduled') notify.success('Episode scheduled');
      else notify.success('Saved');
    } catch (err) {
      notify.error(err, 'Not saved');
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!ep) return;
    const ok = await confirm({
      title: `Delete “${ep.title}”?`,
      description: ep.is_live
        ? 'It is published: it will disappear from the feed and website, and its audio, artwork and transcript files will be deleted. Download stats are kept. Consider archiving instead.'
        : 'Its audio, artwork and transcript files will be deleted. This cannot be undone.',
      confirmLabel: 'Delete episode',
      destructive: true,
      typeToConfirm: ep.is_live ? 'DELETE' : undefined,
    });
    if (!ok) return;
    try {
      await api.del(`/api/episodes/${ep.id}`);
      notify.success('Episode deleted');
      navigate('/admin/episodes', { replace: true });
    } catch (err) {
      notify.error(err, 'Could not delete');
    }
  };

  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data || !form || !ep) return loading ? <Loading /> : null;
  const set = <K extends keyof EpisodeForm>(k: K, v: EpisodeForm[K]) => setForm({ ...form, [k]: v });
  const stepIndex = STEPS.findIndex((s) => s.value === step);
  const go = (v: string) => setSearchParams({ step: v === 'basics' ? null : v });

  return (
    <>
      {confirmEl}
      <PageHeader
        back={<Link href="/admin/episodes" className="text-kumo-subtle hover:underline">← Episodes</Link>}
        title={
          <span className="flex min-w-0 items-center gap-3">
            <span className="truncate">{ep.title}</span>
            <StatusBadge status={ep.status} isLive={ep.is_live} />
          </span>
        }
        description={
          ep.season_number !== null || ep.episode_number !== null
            ? `${ep.season_number !== null ? `Season ${ep.season_number} · ` : ''}${ep.episode_number !== null ? `Episode ${ep.episode_number}` : ''}`
            : undefined
        }
        actions={
          <>
            {ep.is_live && (
              <>
                <a href={ep.public_url} target="_blank" rel="noreferrer" className="inline-flex">
                  <Button variant="ghost" icon={ArrowSquareOut} tabIndex={-1}>
                    View page
                  </Button>
                </a>
                <Button variant="ghost" icon={ChartLine} onClick={() => navigate(`/admin/stats/episodes/${encodeURIComponent(ep.slug)}`)}>
                  Stats
                </Button>
              </>
            )}
            {!readOnly && (
              <Button variant="primary" icon={FloppyDisk} loading={saving && !('status' in patch)} disabled={!dirty} onClick={() => save()}>
                Save
              </Button>
            )}
          </>
        }
      />

      {readOnly && <Banner variant="secondary" className="mb-4" description="You can view this episode but not change it." />}
      {data.warnings.length > 0 && (
        <Banner variant="alert" className="mb-4" icon={<Warning weight="fill" />} description={data.warnings.join(' ')} />
      )}

      <div className="mb-5 overflow-x-auto">
        <Tabs variant="underline" value={step} onValueChange={go} tabs={STEPS.map((s, i) => ({ value: s.value, label: `${i + 1}. ${s.label}` }))} />
      </div>

      <div className="space-y-5">
        {step === 'basics' && (
          <>
            <Section title="Title">
              <Input label="Episode title" size="lg" value={form.title} disabled={readOnly} onChange={(e) => set('title', e.target.value)} />
              <Input
                label="Web address"
                value={form.slug}
                disabled={readOnly}
                onChange={(e) => set('slug', e.target.value)}
                description={
                  ep.is_live
                    ? `Live at ${ep.public_url}. Changing it breaks existing links to the episode page (the feed and audio are unaffected).`
                    : 'Follows the title until the episode is published.'
                }
              />
            </Section>
            <Section title="Artwork" description="Optional. Without it, podcast apps show the show artwork.">
              <ArtworkField<EpisodeResponse>
                imageUrl={ep.artwork_thumb_url}
                fallbackUrl={ep.artwork_url}
                uploadPath={`/api/episodes/${ep.id}/artwork`}
                removePath={`/api/episodes/${ep.id}/artwork`}
                onChange={mediaUpdated}
                disabled={readOnly}
                label="Episode artwork"
                extra={
                  !readOnly && (
                    <Suspense fallback={null}>
                      <VaultArtPicker
                        episodeId={ep.id}
                        query={form.title}
                        onPicked={async (key) => {
                          try {
                            mediaUpdated(await api.patch<EpisodeResponse>(`/api/episodes/${ep.id}`, { artwork_key: key }));
                            notify.success('Artwork updated');
                          } catch (err) {
                            notify.error(err);
                          }
                        }}
                      />
                    </Suspense>
                  )
                }
              />
            </Section>
          </>
        )}

        {step === 'audio' && (
          <Section title="Audio">
            <AudioSection episode={ep} audioJob={data.audio_job} onUpdated={mediaUpdated} reload={reload} readOnly={readOnly} />
          </Section>
        )}

        {step === 'notes' && (
          <>
            <Section title="Transcript">
              <Suspense fallback={<Loading />}>
                <TranscriptPanel episodeId={ep.id} onChange={reload} />
              </Suspense>
            </Section>
            <Section
              title="Show notes"
              description="The episode description in podcast apps and on the website."
              actions={
                !readOnly && (
                  <Suspense fallback={null}>
                    <GenerateDescriptionButton
                      episodeId={ep.id}
                      context={{ title: form.title, description: form.description }}
                      onGenerated={(html) => set('description', html)}
                    />
                  </Suspense>
                )
              }
            >
              <DescriptionEditor value={form.description} onChange={(v) => set('description', v)} footer={show.data?.podcast.description_footer} disabled={readOnly} />
            </Section>
          </>
        )}

        {step === 'details' && (
          <>
            <Section title="Episode details">
              <FieldGrid cols={3}>
                <Input label="Season" type="number" min={0} value={form.season_number} disabled={readOnly} onChange={(e) => set('season_number', e.target.value)} />
                <Input label="Episode number" type="number" min={0} value={form.episode_number} disabled={readOnly} onChange={(e) => set('episode_number', e.target.value)} />
                <div>
                  <FieldLabel htmlFor="ep-type">Type</FieldLabel>
                  <NativeSelect
                    id="ep-type"
                    label="Episode type"
                    className="w-full"
                    value={form.episode_type}
                    onChange={(v) => set('episode_type', v as EpisodeForm['episode_type'])}
                    options={[
                      { value: 'full', label: 'Full episode' },
                      { value: 'trailer', label: 'Trailer' },
                      { value: 'bonus', label: 'Bonus' },
                    ]}
                  />
                </div>
              </FieldGrid>
              <Checkbox label="Contains explicit content" checked={form.explicit} disabled={readOnly} onCheckedChange={(v: boolean) => set('explicit', v)} />
            </Section>
            <Section title="Guests" description="Podcasting 2.0 people tags. Show hosts are set in Show settings.">
              <PersonsEditor value={form.persons} onChange={(v) => set('persons', v)} addLabel="Add guest" defaultRole="guest" disabled={readOnly} />
            </Section>
            <Section title="Soundbites" description="Short highlights that apps can play as previews.">
              <SoundbitesEditor value={form.soundbites} onChange={(v) => set('soundbites', v)} disabled={readOnly} />
            </Section>
            <Section title="Location" description="Where the episode is about or was recorded (optional).">
              <FieldGrid cols={3}>
                <Input label="Place name" placeholder="Paris, France" value={form.location_name} disabled={readOnly} onChange={(e) => set('location_name', e.target.value)} />
                <Input label="Coordinates" placeholder="geo:48.8566,2.3522" value={form.location_geo} disabled={readOnly} onChange={(e) => set('location_geo', e.target.value)} />
                <Input label="OpenStreetMap ID" placeholder="R7444" value={form.location_osm} disabled={readOnly} onChange={(e) => set('location_osm', e.target.value)} />
              </FieldGrid>
            </Section>
          </>
        )}

        {step === 'publish' && (
          <>
            <Section title="Publishing">
              <PublishSection
                episode={ep}
                timezone={timezone}
                saving={saving}
                readOnly={readOnly}
                audioPending={!!data.audio_job}
                onApply={(p) => save(p)}
              />
              {dirty && !readOnly && <p className="text-sm text-kumo-subtle">Your unsaved changes are saved at the same time.</p>}
            </Section>
            <Section title="Share">
              <div className="flex flex-wrap gap-2">
                {can(session.user, 'editor') && (
                  <Button icon={ChatsCircle} onClick={() => navigate(`/admin/episodes/${ep.id}/social`)}>
                    Social media posts
                  </Button>
                )}
                {ep.is_live && (
                  <a href={ep.public_url} target="_blank" rel="noreferrer">
                    <Button icon={ArrowSquareOut} tabIndex={-1}>
                      Open the episode page
                    </Button>
                  </a>
                )}
              </div>
              {!ep.is_live && <p className="text-sm text-kumo-subtle">The public page appears once the episode is published.</p>}
              <p className="text-xs text-kumo-subtle">GUID: <code>{ep.guid}</code></p>
            </Section>
            {!readOnly && (
              <Section title="Delete">
                <p className="text-sm text-kumo-subtle">Archiving hides an episode but keeps everything. Deleting removes it and its files for good.</p>
                <Button variant="secondary-destructive" icon={Trash} onClick={remove}>
                  Delete episode
                </Button>
              </Section>
            )}
          </>
        )}
      </div>

      <div className="mt-6 flex items-center justify-between gap-2">
        <Button variant="ghost" icon={ArrowLeft} disabled={stepIndex <= 0} onClick={() => go(STEPS[stepIndex - 1].value)}>
          Back
        </Button>
        <div className="flex items-center gap-2">
          {dirty && <span className="text-sm text-kumo-subtle">Unsaved changes</span>}
          {stepIndex < STEPS.length - 1 && (
            <Button
              variant={dirty ? 'secondary' : 'primary'}
              onClick={async () => {
                if (dirty && !readOnly) await save();
                go(STEPS[stepIndex + 1].value);
              }}
            >
              {dirty && !readOnly ? 'Save and continue' : `Next: ${STEPS[stepIndex + 1].label}`}
            </Button>
          )}
        </div>
      </div>
    </>
  );
}
