/** Per-episode social composer: AI drafts, preview, Post now / Schedule, and post history. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Meter } from '@cloudflare/kumo/components/meter';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { AlertIcon, LinkExternalIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { Link, navigate, useParams } from '../../lib/router';
import { can, useSession } from '../../lib/session';
import { ErrorState, Loading, PageHeader, Section } from '../../components/ui';
import { errorMessage, formatDateTime } from '../../components/format';
import { notify } from '../../components/toast';
import { useConfirm } from '../../components/ConfirmDialog';

interface Post {
  id: number;
  platform: string;
  text: string;
  comment_text: string;
  status: 'draft' | 'scheduled' | 'publishing' | 'posted' | 'failed' | 'cancelled';
  source: string;
  scheduled_at: string | null;
  posted_at: string | null;
  post_url: string;
  error: string;
  omnipost_post_id: string | null;
}
interface Platform {
  id: string;
  name: string;
  handle: string;
  limit: number;
}
interface ComposerData {
  episode: { id: number; title: string; slug: string; status: string; published_at: string | null; live: boolean; artwork_url: string | null };
  podcast: { title: string; artwork_url: string | null; timezone: string };
  configured: boolean;
  platforms: Platform[];
  platform_names: Record<string, string>;
  posts: Post[];
  prefill: Record<string, { text: string; comment_text: string }>;
  default_slot: { utc: string; local: string };
  episode_link: string;
  publish_batch_id: string;
}
interface Draft {
  text: string;
  warning?: string;
  comment?: string;
}
type GenerateResponse = { success: true; drafts: Record<string, Draft>; reused?: boolean } | { success: false; message: string; retryable?: boolean } | { success: true; job_id: string };
interface Progress {
  complete: boolean;
  completed: number;
  total: number;
  failed: number;
  warnings: number;
  posts: { id: number; platform: string; platform_name: string; status: string; detail: string; url: string; error: string }[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Length as the network counts it (X counts every link as 23 characters). */
function effectiveCount(platform: string, text: string): number {
  const t = platform === 'twitter' || platform === 'x' ? text.replace(/https?:\/\/\S+/g, 'x'.repeat(23)) : text;
  return [...t].length;
}

const STATUS_BADGE: Record<string, { label: string; variant: 'success' | 'warning' | 'error' | 'neutral' | 'info' }> = {
  posted: { label: 'Posted', variant: 'success' },
  scheduled: { label: 'Scheduled', variant: 'warning' },
  publishing: { label: 'Publishing', variant: 'info' },
  failed: { label: 'Failed', variant: 'error' },
  cancelled: { label: 'Cancelled', variant: 'neutral' },
  draft: { label: 'Draft', variant: 'neutral' },
};

/** Wait for a generation job and return its outcome. */
async function waitForJob(jobId: string): Promise<GenerateResponse> {
  for (let i = 0; i < 300; i++) {
    const j = await api.get<{ status: string; result: unknown; error: string | null }>(`/api/jobs/${jobId}`);
    if (j.status === 'done') return j.result as GenerateResponse;
    if (j.status === 'error' || j.status === 'cancelled') return { success: false, message: j.error || 'Draft generation failed' };
    await sleep(1500);
  }
  return { success: false, message: 'Draft generation is taking longer than expected. Try again shortly.' };
}

function PostPreview({ platform, name, handle, avatar, artwork, text, reply, showArtwork }: {
  platform: Platform;
  name: string;
  handle: string;
  avatar: string | null;
  artwork: string | null;
  text: string;
  reply?: string;
  showArtwork: boolean;
}) {
  const shown = text.trim();
  return (
    <div className="rounded-lg bg-kumo-recessed p-4 text-sm" aria-label={`${platform.name} preview`}>
      <div className="flex gap-3">
        <div className="size-10 shrink-0 overflow-hidden rounded-full bg-kumo-tint">{avatar && <img src={avatar} alt="" className="size-full object-cover" />}</div>
        <div className="min-w-0 flex-1">
          <div className="truncate">
            <span className="font-semibold text-kumo-strong">{name}</span>
            {handle && <span className="ml-1 text-kumo-subtle">{handle.startsWith('@') ? handle : `@${handle}`}</span>}
            <span className="text-kumo-subtle"> · now</span>
          </div>
          <p className="mt-0.5 break-words whitespace-pre-wrap text-kumo-default">{shown || <span className="text-kumo-subtle">Your post appears here.</span>}</p>
          {showArtwork && artwork && <img src={artwork} alt="" className="mt-3 aspect-square w-full max-w-64 rounded-lg object-cover ring ring-kumo-line" />}
          {reply !== undefined && (
            <div className="mt-3 flex gap-2 border-t border-kumo-line pt-3">
              <div className="size-6 shrink-0 overflow-hidden rounded-full bg-kumo-tint">{avatar && <img src={avatar} alt="" className="size-full object-cover" />}</div>
              <p className="min-w-0 break-words whitespace-pre-wrap text-kumo-default">{reply.trim() || <span className="text-kumo-subtle">First reply</span>}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function EpisodeSocial() {
  const { id } = useParams<{ id: string }>();
  const { session } = useSession();
  const { data, error, loading, reload } = useApi<ComposerData>(`/api/social/episodes/${id}`);
  const [confirmEl, ask] = useConfirm();
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [warnings, setWarnings] = useState<Record<string, { text: string; tone: 'warn' | 'error' }>>({});
  const [generating, setGenerating] = useState<Record<string, boolean>>({});
  const [comment, setComment] = useState('');
  const [mode, setMode] = useState<'now' | 'schedule'>('now');
  const [when, setWhen] = useState('');
  const [artwork, setArtwork] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [progressNote, setProgressNote] = useState('');
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const initialised = useRef<string | null>(null);

  // Fill the composer once per load (never overwrite what the user is editing on a reload).
  useEffect(() => {
    if (!data || initialised.current === data.publish_batch_id) return;
    const first = initialised.current === null;
    initialised.current = data.publish_batch_id;
    if (!first) return;
    const t: Record<string, string> = {};
    const sel: Record<string, boolean> = {};
    for (const p of data.platforms) {
      t[p.id] = data.prefill[p.id]?.text ?? '';
      sel[p.id] = true;
    }
    setTexts(t);
    setSelected(sel);
    setComment(data.prefill.bluesky?.comment_text || `Listen to the full episode: ${data.episode_link}`);
    setWhen(data.default_slot.local);
  }, [data]);

  const generate = useCallback(
    (platforms: string[], reuseExisting: boolean) => {
      const runIt = async () => {
        if (!platforms.length) return;
        setGenerating((g) => ({ ...g, ...Object.fromEntries(platforms.map((p) => [p, true])) }));
        try {
          let r = await api.post<GenerateResponse>(`/api/social/episodes/${id}/generate`, { platforms, reuse_existing: reuseExisting });
          if ('job_id' in r) r = await waitForJob(r.job_id);
          if (r.success && 'drafts' in r) {
            const drafts = r.drafts;
            setTexts((t) => ({ ...t, ...Object.fromEntries(platforms.filter((p) => drafts[p]?.text).map((p) => [p, drafts[p].text])) }));
            setWarnings((w) => ({ ...w, ...Object.fromEntries(platforms.map((p) => [p, { text: drafts[p]?.warning ?? '', tone: 'warn' as const }])) }));
            if (drafts.bluesky?.comment) setComment((c) => c.trim() || drafts.bluesky.comment!);
          } else if (!r.success) {
            const message = r.message;
            setWarnings((w) => ({ ...w, ...Object.fromEntries(platforms.map((p) => [p, { text: message, tone: 'error' as const }])) }));
          }
        } catch (e) {
          const message = `Draft generation failed: ${errorMessage(e)}`;
          setWarnings((w) => ({ ...w, ...Object.fromEntries(platforms.map((p) => [p, { text: message, tone: 'error' as const }])) }));
        } finally {
          setGenerating((g) => ({ ...g, ...Object.fromEntries(platforms.map((p) => [p, false])) }));
        }
      };
      queue.current = queue.current.then(runIt, runIt);
      return queue.current;
    },
    [id],
  );

  // Draft any platform that has no saved text yet (reusing a saved draft before calling the AI).
  const autoDrafted = useRef(false);
  useEffect(() => {
    if (!data || autoDrafted.current || !Object.keys(texts).length) return;
    autoDrafted.current = true;
    const missing = data.platforms.map((p) => p.id).filter((p) => !texts[p]?.trim());
    if (missing.length) void generate(missing, true);
  }, [data, texts, generate]);

  const instagramOn = !!selected.instagram;
  const includeArtwork = artwork || instagramOn;

  const pollProgress = async (ids: number[]) => {
    for (let attempt = 0, failures = 0; attempt < 900; attempt++) {
      try {
        const p = await api.post<Progress & { success: boolean }>('/api/social/publish-status', { post_ids: ids });
        setProgress(p);
        setProgressNote('');
        failures = 0;
        if (p.complete) return p;
        await sleep(1000);
      } catch {
        setProgressNote('Reconnecting to publishing progress…');
        failures++;
        await sleep(Math.min(1000 * 2 ** Math.min(failures, 3), 10_000));
      }
    }
    setProgressNote('Publishing continues in the background.');
    return null;
  };

  const submit = async () => {
    if (!data) return;
    const chosen = data.platforms.filter((p) => selected[p.id]);
    if (!chosen.length) {
      notify.warning('Select at least one platform.');
      return;
    }
    setSubmitting(true);
    setProgress(null);
    const body = {
      mode,
      publish_batch_id: data.publish_batch_id,
      include_artwork: includeArtwork,
      scheduled_at: mode === 'schedule' ? when : undefined,
      posts: chosen.map((p) => ({ platform: p.id, text: texts[p.id] ?? '', comment: p.id === 'bluesky' ? comment : undefined })),
    };
    try {
      // Post now is safe to resend: the batch ID makes the server replay instead of posting twice.
      let res: { post_ids: number[]; scheduled_at?: string } | null = null;
      let lastErr: unknown = null;
      for (let i = 0; i < 3 && !res; i++) {
        try {
          res = await api.post<{ post_ids: number[]; scheduled_at?: string }>(`/api/social/episodes/${id}/posts`, body);
        } catch (e) {
          lastErr = e;
          const status = (e as { status?: number }).status ?? 0;
          if (mode === 'schedule' || (status >= 400 && status < 500)) break;
          await sleep(1000 * (i + 1));
        }
      }
      if (!res) throw lastErr;
      if (mode === 'schedule') {
        notify.success('Post scheduled', `${formatDateTime(res.scheduled_at, data.podcast.timezone)} on ${chosen.map((p) => p.name).join(', ')}`);
      } else {
        const done = await pollProgress(res.post_ids);
        if (done?.failed) notify.warning('Publishing finished with errors');
        else if (done?.warnings) notify.warning('Publishing complete with warnings');
        else if (done) notify.success('Publishing complete');
      }
      await reload();
    } catch (e) {
      notify.error(e, mode === 'now' ? 'Publishing could not start' : "Couldn't schedule the post");
    } finally {
      setSubmitting(false);
    }
  };

  const action = async (post: Post, verb: 'cancel' | 'retry' | 'delete' | 'refresh') => {
    if (verb === 'cancel' && !(await ask({ title: 'Cancel this scheduled post?', confirmLabel: 'Cancel post', destructive: true }))) return;
    if (verb === 'delete' && !(await ask({ title: 'Remove this post record?', confirmLabel: 'Remove', destructive: true }))) return;
    try {
      if (verb === 'delete') await api.del(`/api/social/posts/${post.id}`);
      else {
        const r = await api.post<{ post_ids?: number[]; success?: boolean; message?: string }>(`/api/social/posts/${post.id}/${verb}`);
        if (verb === 'retry' && r.post_ids) await pollProgress(r.post_ids);
        if (verb === 'refresh' && r.success === false) notify.error(r.message ?? 'Refresh failed');
      }
      await reload();
    } catch (e) {
      notify.error(e);
    }
  };

  if (loading && !data) return <Loading />;
  if (error || !data) return <ErrorState error={error} retry={reload} />;
  const ep = data.episode;
  const tz = data.podcast.timezone;
  const backLink = (
    <Link href={`/admin/episodes/${ep.id}?step=publish`} className="text-kumo-subtle hover:text-kumo-default hover:underline">
      ← {ep.title}
    </Link>
  );
  const chosen = data.platforms.filter((p) => selected[p.id]);
  const anyOver = chosen.some((p) => effectiveCount(p.id, texts[p.id] ?? '') > p.limit);
  const anyGenerating = Object.values(generating).some(Boolean);
  const statusWord = ep.live ? 'Published' : ep.status === 'scheduled' ? 'Scheduled' : ep.status[0].toUpperCase() + ep.status.slice(1);

  return (
    <div className="flex flex-col gap-8 [&>header]:mb-0">
      {confirmEl}
      <PageHeader
        title="Social posts"
        back={backLink}
        description={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Badge variant={ep.live ? 'success' : ep.status === 'scheduled' ? 'info' : 'neutral'}>{statusWord}</Badge>
            <a href={data.episode_link} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 text-kumo-link hover:underline">
              <span className="truncate">{data.episode_link.replace(/^https?:\/\//, '')}</span>
              <LinkExternalIcon size={14} className="shrink-0" />
            </a>
          </span>
        }
        actions={
          data.platforms.length > 0 && (
            <Button
              variant="secondary"
              disabled={anyGenerating}
              onClick={async () => {
                if (await ask({ title: 'Regenerate every draft?', description: 'Each platform draft is replaced by one newly generated, fact-checked shared draft.', confirmLabel: 'Regenerate all' })) {
                  void generate(data.platforms.map((p) => p.id), false);
                }
              }}
            >
              Regenerate all
            </Button>
          )
        }
      />

      {!data.platforms.length ? (
        <Section>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-base font-medium text-kumo-strong">{data.configured ? 'No social accounts are switched on' : 'Social posting isn’t set up yet'}</p>
              <p className="text-sm text-kumo-subtle">
                {can(session.user, 'admin')
                  ? 'Connect Omnipost and choose accounts, and drafts for each one will appear here.'
                  : 'Ask an admin to connect Omnipost in Social media settings.'}
              </p>
            </div>
            {can(session.user, 'admin') && (
              <Button variant="secondary" className="shrink-0" onClick={() => navigate('/admin/social')}>
                Open social media settings
              </Button>
            )}
          </div>
        </Section>
      ) : (
        <>
          {!ep.live && (
            <Banner
              variant="alert"
              icon={<AlertIcon size={16} />}
              title={ep.status === 'scheduled' ? 'This episode isn’t live yet' : `This episode is ${ep.status === 'archived' ? 'archived' : 'a draft'}`}
              description="Scheduled posts wait until the episode is live. Posting now would share a link that doesn’t work yet."
            />
          )}

          <Section
            title="Posts"
            description="One fact-checked AI draft is adapted for each network. Regenerate refreshes just that one; Bluesky carries the link in the first reply."
          >
            <ul className="flex flex-col divide-y divide-kumo-line">
              {data.platforms.map((p) => {
                const text = texts[p.id] ?? '';
                const count = effectiveCount(p.id, text);
                const over = count > p.limit;
                const w = warnings[p.id];
                const on = !!selected[p.id];
                return (
                  <li key={p.id} className="flex flex-col gap-4 py-6 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <Switch
                        label={<span className="text-base font-medium text-kumo-strong">{p.name}</span>}
                        checked={on}
                        onCheckedChange={(v: boolean) => setSelected({ ...selected, [p.id]: !!v })}
                      />
                      <Button variant="ghost" loading={!!generating[p.id]} onClick={() => void generate([p.id], false)}>
                        Regenerate
                      </Button>
                    </div>
                    <div className={`grid gap-4 lg:grid-cols-2 ${on ? '' : 'opacity-50'}`}>
                      <div className="flex flex-col gap-2">
                        <InputArea
                          aria-label={`${p.name} post`}
                          value={text}
                          rows={6}
                          onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setTexts({ ...texts, [p.id]: e.target.value })}
                          placeholder={generating[p.id] ? 'Writing a draft…' : 'Write your post, or regenerate a draft'}
                          variant={over ? 'error' : 'default'}
                        />
                        <div className="flex justify-between gap-3 text-sm" aria-live="polite">
                          <span className={over || w?.tone === 'error' ? 'text-kumo-danger' : 'text-kumo-warning'}>
                            {over ? `Over the ${p.limit.toLocaleString('en-GB')} character limit` : w?.text}
                          </span>
                          <span className={`shrink-0 tabular-nums ${over ? 'text-kumo-danger' : 'text-kumo-subtle'}`}>
                            {count.toLocaleString('en-GB')} / {p.limit.toLocaleString('en-GB')}
                          </span>
                        </div>
                        {p.id === 'bluesky' && (
                          <InputArea
                            label="First reply (carries the episode link)"
                            value={comment}
                            rows={2}
                            maxLength={300}
                            onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setComment(e.target.value)}
                          />
                        )}
                      </div>
                      <PostPreview
                        platform={p}
                        name={data.podcast.title}
                        handle={p.handle}
                        avatar={data.podcast.artwork_url}
                        artwork={ep.artwork_url}
                        text={text}
                        reply={p.id === 'bluesky' ? comment : undefined}
                        showArtwork={includeArtwork}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          </Section>

          <Section title="Send">
            <div className="flex flex-col gap-4">
              <div className="flex">
                <Tabs
                  variant="segmented"
                  value={mode}
                  onValueChange={(v) => setMode(v === 'schedule' ? 'schedule' : 'now')}
                  tabs={[
                    { value: 'now', label: 'Post now' },
                    { value: 'schedule', label: 'Schedule' },
                  ]}
                />
              </div>
              {mode === 'schedule' && (
                <div className="max-w-xs">
                  <Input
                    label={`Post at (${tz})`}
                    type="datetime-local"
                    value={when}
                    onChange={(e) => setWhen(e.target.value)}
                    description={`Suggested slot: ${formatDateTime(data.default_slot.utc, tz)}`}
                  />
                </div>
              )}
              <div className="flex flex-col gap-3 border-t border-kumo-line pt-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                <div className="min-w-0">
                  <p className="text-base text-kumo-default">Attach the episode artwork</p>
                  <p className="text-sm text-kumo-subtle">{instagramOn ? 'Always on while Instagram is selected: it needs an image.' : 'Shown under the post on every network.'}</p>
                </div>
                <Switch aria-label="Attach the episode artwork" checked={includeArtwork} disabled={instagramOn} onCheckedChange={(v: boolean) => setArtwork(!!v)} />
              </div>
              <div className="flex flex-col gap-2 border-t border-kumo-line pt-4 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-sm text-kumo-subtle">
                  {chosen.length ? `To ${chosen.map((p) => p.name).join(', ')}` : 'Switch on at least one network above.'}
                  {mode === 'schedule' ? '. Scheduled posts never go out before the episode is live.' : ''}
                </p>
                <Button variant="primary" size="lg" loading={submitting} disabled={!chosen.length || anyOver} onClick={() => void submit()}>
                  {mode === 'schedule' ? 'Schedule posts' : 'Post now'}
                </Button>
              </div>
              {progress && (
                <div className="flex flex-col gap-3 rounded-lg bg-kumo-recessed p-4" role="status" aria-live="polite">
                  <Meter
                    label={
                      progress.complete
                        ? progress.failed
                          ? 'Publishing finished with errors'
                          : progress.warnings
                            ? 'Publishing complete with warnings'
                            : 'Publishing complete'
                        : progressNote || 'Publishing social posts…'
                    }
                    value={progress.total ? Math.round((progress.completed / progress.total) * 100) : 0}
                    customValue={`${progress.completed} / ${progress.total}`}
                  />
                  <ul className="flex flex-col gap-1.5 text-sm">
                    {progress.posts.map((p) => (
                      <li key={p.id} className="flex items-start justify-between gap-3">
                        <span className="font-medium text-kumo-default">{p.platform_name}</span>
                        <span className={`text-right ${p.status === 'failed' ? 'text-kumo-danger' : p.status === 'posted' ? (p.error ? 'text-kumo-warning' : 'text-kumo-success') : 'text-kumo-subtle'}`}>
                          {p.detail}
                          {p.status === 'posted' && p.url && (
                            <a className="ml-2 text-kumo-link hover:underline" href={p.url} target="_blank" rel="noreferrer">
                              View post
                            </a>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </Section>
        </>
      )}

      <section aria-labelledby="post-history" className="flex flex-col gap-3">
        <h2 id="post-history" className="text-lg font-semibold text-kumo-strong">
          History {data.posts.length > 0 && <span className="font-normal text-kumo-subtle">({data.posts.length})</span>}
        </h2>
        {data.posts.length === 0 ? (
          <p className="text-sm text-kumo-subtle">Posts about this episode will be listed here once they are sent or scheduled.</p>
        ) : (
          <ul className="divide-y divide-kumo-line overflow-hidden rounded-xl bg-kumo-base ring ring-kumo-line">
            {data.posts.map((post) => {
              const b = STATUS_BADGE[post.status] ?? STATUS_BADGE.draft;
              const at = post.status === 'posted' && post.posted_at ? post.posted_at : post.scheduled_at;
              return (
                <li key={post.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:gap-6 sm:p-5">
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-kumo-strong">{data.platform_names[post.platform] ?? post.platform}</span>
                      <Badge variant={b.variant}>{b.label}</Badge>
                      {post.source === 'backfill' && <span className="text-xs text-kumo-subtle">Automatic</span>}
                      <span className="text-sm text-kumo-subtle">{formatDateTime(at, tz)}</span>
                    </div>
                    <p className="line-clamp-2 text-sm whitespace-pre-wrap text-kumo-default" title={post.text}>
                      {post.text}
                    </p>
                    {post.comment_text && <p className="truncate text-xs text-kumo-subtle">Reply: {post.comment_text}</p>}
                    {post.error && <p className={`text-sm ${post.status === 'failed' ? 'text-kumo-danger' : 'text-kumo-warning'}`}>{post.error.slice(0, 200)}</p>}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {post.status === 'posted' && post.post_url && (
                      <a href={post.post_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm text-kumo-link hover:underline">
                        View post <LinkExternalIcon size={14} />
                      </a>
                    )}
                    {post.omnipost_post_id && post.status !== 'posted' && (
                      <Button size="sm" variant="ghost" onClick={() => void action(post, 'refresh')}>
                        Check status
                      </Button>
                    )}
                    {post.status === 'scheduled' && (
                      <Button size="sm" variant="secondary" onClick={() => void action(post, 'cancel')}>
                        Cancel
                      </Button>
                    )}
                    {post.status === 'failed' && (
                      <Button size="sm" variant="secondary" onClick={() => void action(post, 'retry')}>
                        Retry
                      </Button>
                    )}
                    {(post.status === 'draft' || post.status === 'cancelled' || post.status === 'failed') && (
                      <Button size="sm" variant="secondary-destructive" onClick={() => void action(post, 'delete')}>
                        Remove
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
