/**
 * Episode editor. Five steps in the order an episode is made (title and artwork → audio →
 * transcript and notes → details → publish), shown as a list with progress so you can see what's
 * left and jump anywhere. A new episode is created as a draft as soon as it has a title, so uploads
 * and transcripts have something to attach to.
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Select } from '@cloudflare/kumo/components/select';
import { Switch } from '@cloudflare/kumo/components/switch';
import { AlertIcon, LinkExternalIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { Link, navigate, setSearchParams, useParams, useSearchParams } from '../../lib/router';
import { can, useSession } from '../../lib/session';
import { ArtworkField } from '../../components/ArtworkField';
import { useConfirm } from '../../components/ConfirmDialog';
import { DescriptionEditor, htmlToText } from '../../components/DescriptionEditor';
import { PersonsEditor } from '../../components/PersonsEditor';
import { StatusBadge } from '../../components/StatusBadge';
import { notify } from '../../components/toast';
import { formatDate, formatDateTime, formatDuration } from '../../components/format';
import { ErrorState, FieldGrid, Loading, PageHeader, Section } from '../../components/ui';
import { AudioSection } from './episode/AudioSection';
import { PageAddress, slugify, useSiteOrigin } from './episode/PageAddress';
import { PublishSection } from './episode/PublishSection';
import { SoundbitesEditor } from './episode/SoundbitesEditor';
import { StepNav, type Step } from './episode/StepNav';
import { formPatch, toForm, type AdminEpisode, type EpisodeForm, type EpisodeResponse } from './episode/types';

const TranscriptPanel = lazy(() => import('../transcript/TranscriptPanel'));
const GenerateDescriptionButton = lazy(() => import('../zen/GenerateDescriptionButton'));
const VaultArtPicker = lazy(() => import('../vault/VaultArtPicker'));

const STEP_LABELS: { value: string; label: string }[] = [
  { value: 'basics', label: 'Title and artwork' },
  { value: 'audio', label: 'Audio' },
  { value: 'notes', label: 'Transcript and notes' },
  { value: 'details', label: 'Details' },
  { value: 'publish', label: 'Publish' },
];

interface NextNumbers {
  season_number: number | null;
  episode_number: number;
  recent_titles: { title: string; season: number | null; episode: number | null }[];
}

const backLink = (
  <Link href="/admin/episodes" className="text-kumo-subtle hover:text-kumo-default hover:underline">
    ← Episodes
  </Link>
);

export default function EpisodeEditor() {
  const { id } = useParams<{ id?: string }>();
  return id && id !== 'new' ? <EditEpisode id={Number(id)} /> : <NewEpisode />;
}

// ---------------------------------------------------------------------------
// New episode
// ---------------------------------------------------------------------------

function NewEpisode() {
  const next = useApi<NextNumbers>('/api/episodes/next-numbers');
  const { host } = useSiteOrigin();
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const n = next.data;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      const r = await api.post<EpisodeResponse>('/api/episodes', {
        title,
        ...(n ? { episode_number: n.episode_number, season_number: n.season_number } : {}),
      });
      navigate(`/admin/episodes/${r.episode.id}`, { replace: true });
    } catch (err) {
      notify.error(err, 'Could not create the episode');
      setBusy(false);
    }
  };
  const slug = slugify(title);
  return (
    <div className="mx-auto flex max-w-3xl flex-col">
      <PageHeader title="New episode" back={backLink} description="Start with a title. The episode stays a private draft until you publish it." />
      <Section>
        <form onSubmit={submit} className="flex flex-col gap-5">
          <Input label="Title" size="lg" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. RIFF098 - Artist - Album" />
          <div className="flex flex-col gap-1 text-sm">
            <span className="font-medium text-kumo-default">Page address</span>
            <span className="truncate text-base">
              <span className="text-kumo-subtle">{host}/episode/</span>
              <span className="text-kumo-default">{slug || '…'}</span>
            </span>
            <span className="text-kumo-subtle">Made from the title. You can change it before you publish.</span>
          </div>
          {n && (
            <p className="text-sm text-kumo-subtle">
              Numbered as {n.season_number !== null ? `season ${n.season_number}, ` : ''}episode {n.episode_number}. You can change this under Details.
            </p>
          )}
          <div className="flex flex-col-reverse gap-3 border-t border-kumo-line pt-5 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm text-kumo-subtle">Next you’ll add artwork, audio, a transcript and show notes.</p>
            <Button type="submit" variant="primary" size="lg" loading={busy} disabled={!title.trim()}>
              Create draft
            </Button>
          </div>
        </form>
      </Section>
      {!!n?.recent_titles.length && (
        <section aria-labelledby="recent-titles" className="mt-8 flex flex-col gap-2">
          <h2 id="recent-titles" className="text-sm font-medium text-kumo-subtle">
            Recent titles, for reference
          </h2>
          <ul className="flex flex-col gap-1 text-sm text-kumo-default">
            {n.recent_titles.map((t, i) => (
              <li key={i} className="truncate">
                {t.title}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Edit episode
// ---------------------------------------------------------------------------

function stepsFor(ep: AdminEpisode, form: EpisodeForm, audioJob: EpisodeResponse['audio_job'], timezone: string): Step[] {
  const notes = htmlToText(form.description).length > 0;
  const transcript = !!ep.transcript_key;
  const hints: Record<string, { hint: string; done: boolean }> = {
    basics: { hint: ep.artwork_key ? 'Artwork added' : 'Uses the show artwork', done: !!form.title.trim() },
    audio: {
      hint: ep.audio_key
        ? `${formatDuration(ep.duration_seconds)} · ${ep.audio_mime_type === 'audio/x-m4a' ? 'M4A' : 'MP3'}`
        : audioJob
          ? 'Downloading…'
          : 'Not added yet',
      done: !!ep.audio_key,
    },
    notes: {
      hint: transcript && notes ? 'Transcript and show notes' : transcript ? 'No show notes yet' : notes ? 'Show notes, no transcript' : 'Not added yet',
      done: transcript && notes,
    },
    details: {
      hint:
        [form.season_number && `Season ${form.season_number}`, form.episode_number && `episode ${form.episode_number}`].filter(Boolean).join(', ') ||
        'Numbering, guests, soundbites',
      done: !!form.episode_number || form.episode_type !== 'full',
    },
    publish: {
      hint:
        ep.status === 'archived'
          ? 'Archived'
          : ep.is_live
            ? `Published ${formatDate(ep.published_at, timezone)}`
            : ep.status === 'scheduled'
              ? `Scheduled for ${formatDate(ep.published_at, timezone)}`
              : 'Draft',
      done: ep.is_live || ep.status === 'scheduled',
    },
  };
  return STEP_LABELS.map((s) => ({ ...s, ...hints[s.value] }));
}

/** A titled group inside a section, separated from the one above by a hairline. */
function Sub({ title, help, children }: { title: string; help?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-4 border-t border-kumo-line pt-5 first:border-t-0 first:pt-0">
      <div>
        <h3 className="text-base font-medium text-kumo-strong">{title}</h3>
        {help && <p className="text-sm text-kumo-subtle">{help}</p>}
      </div>
      {children}
    </div>
  );
}

/** A settings-style row: label and help on the left, control on the right on wide screens. */
function Row({ label, help, children }: { label: ReactNode; help?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <div className="min-w-0">
        <div className="text-base text-kumo-default">{label}</div>
        {help && <p className="text-sm text-kumo-subtle">{help}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function EditEpisode({ id }: { id: number }) {
  const { session } = useSession();
  const readOnly = !can(session.user, 'editor');
  const sp = useSearchParams();
  const step = STEP_LABELS.some((s) => s.value === sp.get('step')) ? sp.get('step')! : 'basics';
  const { data, error, loading, reload, setData } = useApi<EpisodeResponse>(`/api/episodes/${id}`);
  const show = useApi<{ podcast: { timezone: string; description_footer: string; title: string } }>('/api/podcast');
  const timezone = show.data?.podcast.timezone ?? 'Europe/London';
  const { origin } = useSiteOrigin();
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

  const save = async (extra: Record<string, unknown> = {}): Promise<boolean> => {
    if (!ep) return false;
    const body = { ...patch, ...extra };
    if (!Object.keys(body).length) return true;
    if (body.title !== undefined && !String(body.title).trim()) {
      notify.error('The episode needs a title.', 'Not saved');
      return false;
    }
    setSaving(true);
    try {
      const r = await api.patch<EpisodeResponse>(`/api/episodes/${ep.id}`, body);
      applyResponse(r);
      if (r.publish_deferred) notify.info('It will go live when the audio download finishes');
      else if (extra.status === 'published' && r.episode.is_live) notify.success('Episode published');
      else if (extra.status === 'scheduled') notify.success('Episode scheduled');
      else notify.success('Saved');
      return true;
    } catch (err) {
      notify.error(err, 'Not saved');
      return false;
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
  const steps = stepsFor(ep, form, data.audio_job, timezone);
  const stepIndex = steps.findIndex((s) => s.value === step);
  const go = (v: string) => {
    setSearchParams({ step: v === 'basics' ? null : v });
    document.getElementById('main')?.scrollTo({ top: 0 });
  };
  const nextStep = steps[stepIndex + 1];
  const prevStep = steps[stepIndex - 1];
  const pageUrl = `${origin}/episode/${encodeURIComponent(ep.slug)}`;
  const numbering = [ep.season_number !== null && `Season ${ep.season_number}`, ep.episode_number !== null && `Episode ${ep.episode_number}`]
    .filter(Boolean)
    .join(' · ');

  return (
    <>
      {confirmEl}
      <PageHeader
        back={backLink}
        title={ep.title || 'Untitled episode'}
        description={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <StatusBadge status={ep.status} isLive={ep.is_live} />
            {numbering && <span>{numbering}</span>}
            {ep.is_live && (
              <>
                <span aria-hidden>·</span>
                <Link href={`/admin/stats/episodes/${encodeURIComponent(ep.slug)}`} className="text-kumo-link hover:underline">
                  Stats
                </Link>
              </>
            )}
          </span>
        }
        actions={
          <>
            {ep.is_live && (
              <LinkButton href={pageUrl} external variant="secondary">
                View page <LinkExternalIcon size={16} />
              </LinkButton>
            )}
            {!readOnly && (
              <Button variant="primary" loading={saving && !('status' in patch)} disabled={!dirty} onClick={() => void save()}>
                Save
              </Button>
            )}
          </>
        }
      />

      {readOnly && <Banner variant="secondary" className="mb-6" description="You can view this episode but not change it." />}
      {data.warnings.length > 0 && (
        <Banner variant="alert" className="mb-6" icon={<AlertIcon size={16} />} description={data.warnings.join(' ')} />
      )}

      <div className="grid gap-6 lg:grid-cols-[14rem_minmax(0,1fr)] lg:gap-10">
        <StepNav steps={steps} current={step} onSelect={go} />

        <div className="flex min-w-0 flex-col gap-6">
          {step === 'basics' && (
            <>
              <Section>
                <Input label="Title" size="lg" value={form.title} disabled={readOnly} onChange={(e) => set('title', e.target.value)} />
                <PageAddress episode={ep} title={form.title} slug={form.slug} readOnly={readOnly} onChange={(v) => set('slug', v)} />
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
            <Section title="Audio" description="The file podcast apps download. MP3 or M4A.">
              <AudioSection episode={ep} audioJob={data.audio_job} onUpdated={mediaUpdated} reload={reload} readOnly={readOnly} />
            </Section>
          )}

          {step === 'notes' && (
            <>
              <Section title="Transcript" description="Shown in podcast apps that support transcripts, and used to write show notes and social posts.">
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
              <Section title="Numbering">
                <FieldGrid cols={3}>
                  <Input label="Season" type="number" min={0} value={form.season_number} disabled={readOnly} onChange={(e) => set('season_number', e.target.value)} />
                  <Input label="Episode" type="number" min={0} value={form.episode_number} disabled={readOnly} onChange={(e) => set('episode_number', e.target.value)} />
                  <Select
                    className="w-full"
                    label="Type"
                    value={form.episode_type}
                    disabled={readOnly}
                    onValueChange={(v) => v && set('episode_type', v as EpisodeForm['episode_type'])}
                    items={{ full: 'Full episode', trailer: 'Trailer', bonus: 'Bonus' }}
                  />
                </FieldGrid>
                <div className="border-t border-kumo-line pt-4">
                  <Row label="Explicit content" help="Podcast apps label the episode and may hide it from younger listeners.">
                    <Switch
                      aria-label="Explicit content"
                      checked={form.explicit}
                      disabled={readOnly}
                      onCheckedChange={(v: boolean) => set('explicit', v)}
                    />
                  </Row>
                </div>
              </Section>
              <Section title="Podcasting 2.0" description="Optional extras that some podcast apps show.">
                <Sub title="Guests" help="People who appear in this episode. Hosts are set in Show settings.">
                  <PersonsEditor value={form.persons} onChange={(v) => set('persons', v)} addLabel="Add guest" defaultRole="guest" disabled={readOnly} />
                </Sub>
                <Sub title="Soundbites" help="Short highlights that apps can play as previews.">
                  <SoundbitesEditor value={form.soundbites} onChange={(v) => set('soundbites', v)} disabled={readOnly} />
                </Sub>
                <Sub title="Location" help="Where the episode was recorded or what place it is about.">
                  <FieldGrid cols={3}>
                    <Input label="Place name" placeholder="Paris, France" value={form.location_name} disabled={readOnly} onChange={(e) => set('location_name', e.target.value)} />
                    <Input label="Coordinates" placeholder="geo:48.8566,2.3522" value={form.location_geo} disabled={readOnly} onChange={(e) => set('location_geo', e.target.value)} />
                    <Input label="OpenStreetMap ID" placeholder="R7444" value={form.location_osm} disabled={readOnly} onChange={(e) => set('location_osm', e.target.value)} />
                  </FieldGrid>
                </Sub>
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
                  unsaved={dirty && !readOnly}
                  onApply={(p) => void save(p)}
                />
              </Section>
              <Section title="Share">
                <div className="divide-y divide-kumo-line">
                  {can(session.user, 'editor') && (
                    <Row label="Social media posts" help="Write, schedule and track posts about this episode.">
                      <Button variant="secondary" onClick={() => navigate(`/admin/episodes/${ep.id}/social`)}>
                        Open social posts
                      </Button>
                    </Row>
                  )}
                  <Row
                    label="Episode page"
                    help={ep.is_live ? <span className="break-all">{pageUrl.replace(/^https?:\/\//, '')}</span> : 'The public page appears once the episode is published.'}
                  >
                    {ep.is_live && (
                      <LinkButton href={pageUrl} external variant="secondary">
                        Open page <LinkExternalIcon size={16} />
                      </LinkButton>
                    )}
                  </Row>
                </div>
                <p className="text-xs break-all text-kumo-subtle">
                  GUID <code className="font-mono">{ep.guid}</code>
                  {ep.created_at && <> · created {formatDateTime(ep.created_at, timezone)}</>}
                </p>
              </Section>
              {!readOnly && (
                <div className="flex flex-col gap-3 px-1 sm:flex-row sm:items-center sm:justify-between">
                  <p className="text-sm text-kumo-subtle">
                    Archiving hides an episode but keeps everything. Deleting removes it and its files for good.
                  </p>
                  <Button variant="secondary-destructive" onClick={remove} className="shrink-0">
                    Delete episode
                  </Button>
                </div>
              )}
            </>
          )}

          <div className="sticky bottom-0 z-10 -mx-1 mt-2 flex items-center justify-between gap-3 border-t border-kumo-line bg-kumo-recessed/90 px-1 py-3 backdrop-blur">
            <div>
              {prevStep && (
                <Button variant="ghost" onClick={() => go(prevStep.value)}>
                  ← {prevStep.label}
                </Button>
              )}
            </div>
            <div className="flex items-center gap-3">
              {dirty && !readOnly && <span className="hidden text-sm text-kumo-subtle sm:inline">Unsaved changes</span>}
              {nextStep ? (
                <Button
                  variant="primary"
                  loading={saving}
                  onClick={async () => {
                    if (dirty && !readOnly && !(await save())) return;
                    go(nextStep.value);
                  }}
                >
                  {dirty && !readOnly ? 'Save and continue' : `Continue to ${nextStep.label.toLowerCase()}`}
                </Button>
              ) : (
                dirty &&
                !readOnly && (
                  <Button variant="primary" loading={saving} onClick={() => void save()}>
                    Save changes
                  </Button>
                )
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
