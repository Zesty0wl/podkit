/** YouTube analytics: Google OAuth client, channel connection, sync and video-to-episode mapping. */
import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { Input } from '@cloudflare/kumo/components/input';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwise, YoutubeLogo } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { setSearchParams, useSearchParams } from '../../lib/router';
import { ErrorState, Loading, NativeSelect, PageHeader, Section } from '../../components/ui';
import { formatDate, formatDateTime, formatDuration, formatNumber } from '../../components/format';
import { notify } from '../../components/toast';
import { useConfirm } from '../../components/ConfirmDialog';
import { JobProgress } from '../../components/JobProgress';

interface Video {
  video_id: string;
  title: string;
  published_at: string | null;
  duration_seconds: number;
  episode_id: number | null;
  match_source: string;
  total_views: number;
}
interface Settings {
  enabled: boolean;
  client_id: string;
  has_secret: boolean;
  connected: boolean;
  channel_title: string;
  last_sync_at: string | null;
  last_sync_result: string;
  last_error: string;
  last_error_at: string | null;
  auth_lost_at: string | null;
}
interface YouTubeData {
  settings: Settings;
  redirect_uri: string;
  privacy_url: string;
  homepage_url: string;
  videos: Video[];
  episodes: { id: number; title: string }[];
  mapped_count: number;
  imported_views: number;
  running_job_id: string | null;
  rules: { sync_interval_hours: number; auth_check_hours: number; auth_lost_purge_days: number; resync_days: number; min_auto_match_seconds: number };
}

function VideoMapSelect({ video, options, onChanged }: { video: Video; options: { value: string; label: string }[]; onChanged: (v: Video) => void }) {
  const current = video.episode_id ? String(video.episode_id) : video.match_source === 'ignored' ? 'ignore' : 'none';
  const [busy, setBusy] = useState(false);
  return (
    <NativeSelect
      label={`Episode for ${video.title}`}
      value={current}
      className={`w-full min-w-56 max-w-sm ${busy ? 'opacity-60' : ''}`}
      options={options}
      onChange={async (v) => {
        setBusy(true);
        try {
          const r = await api.post<{ video: Video }>(`/api/youtube/videos/${encodeURIComponent(video.video_id)}/map`, { episode_id: v });
          onChanged(r.video);
        } catch (e) {
          notify.error(e, "Couldn't update the mapping");
        } finally {
          setBusy(false);
        }
      }}
    />
  );
}

export default function YouTube() {
  const { data, error, loading, reload, setData } = useApi<YouTubeData>('/api/youtube');
  const params = useSearchParams();
  const [confirmEl, ask] = useConfirm();
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [saving, setSaving] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'mapped' | 'unmapped'>('all');

  useEffect(() => {
    if (!data) return;
    setClientId(data.settings.client_id);
    setEnabled(data.settings.enabled);
    if (data.running_job_id) setJobId((j) => j ?? data.running_job_id);
  }, [data]);

  // Messages from the OAuth callback redirect.
  useEffect(() => {
    const connected = params.get('connected');
    const err = params.get('error');
    if (connected) notify.success(`Connected to ${connected}`, 'Finding videos and importing views in the background.');
    if (err) notify.error(err, 'YouTube');
    if (connected || err) setSearchParams({ connected: null, error: null });
  }, [params]);

  const episodeOptions = useMemo(
    () => [
      { value: 'none', label: 'Not counted' },
      { value: 'ignore', label: 'Ignore (never auto-match)' },
      ...(data?.episodes ?? []).map((e) => ({ value: String(e.id), label: e.title })),
    ],
    [data?.episodes],
  );

  if (loading && !data) return <Loading />;
  if (error || !data) return <ErrorState error={error} retry={reload} />;
  const s = data.settings;
  const rules = data.rules;

  const save = async () => {
    setSaving(true);
    try {
      const r = await api.put<{ settings: Settings; warning: string }>('/api/youtube/settings', { client_id: clientId, client_secret: secret || undefined, enabled });
      setSecret('');
      setData({ ...data, settings: r.settings });
      if (r.warning) notify.warning(r.warning);
      else notify.success('YouTube settings saved');
    } catch (e) {
      notify.error(e, "Couldn't save");
    } finally {
      setSaving(false);
    }
  };

  const connect = async () => {
    try {
      const r = await api.post<{ url: string }>('/api/youtube/connect');
      window.location.href = r.url;
    } catch (e) {
      notify.error(e, "Couldn't start the Google sign-in");
    }
  };

  const sync = async (full: boolean) => {
    try {
      const r = await api.post<{ job_id: string }>('/api/youtube/sync', { full });
      setJobId(r.job_id);
    } catch (e) {
      notify.error(e, "Couldn't start the sync");
    }
  };

  const disconnect = async () => {
    const ok = await ask({
      title: 'Disconnect YouTube?',
      description: "Google access is revoked and every imported YouTube view is deleted from your stats, as YouTube's API policy requires.",
      confirmLabel: 'Disconnect and delete',
      destructive: true,
    });
    if (!ok) return;
    try {
      const r = await api.post<{ message: string }>('/api/youtube/disconnect');
      notify.success(r.message);
      await reload();
    } catch (e) {
      notify.error(e, "Couldn't disconnect");
    }
  };

  const videos = data.videos.filter((v) => (filter === 'mapped' ? v.episode_id : filter === 'unmapped' ? !v.episode_id : true));

  return (
    <div className="mx-auto max-w-6xl">
      {confirmEl}
      <PageHeader
        title="YouTube"
        description='Import YouTube views into your stats, counted as downloads from a "YouTube" client.'
        actions={
          s.connected && (
            <>
              <Button variant="primary" icon={ArrowsClockwise} disabled={!!jobId} onClick={() => void sync(false)}>
                Sync now
              </Button>
              <Button variant="secondary" disabled={!!jobId} title="Re-import every mapped video's full history" onClick={() => void sync(true)}>
                Full re-import
              </Button>
            </>
          )
        }
      />
      <div className="space-y-4">
        {jobId && (
          <Section>
            <JobProgress
              jobId={jobId}
              label="YouTube sync"
              onDone={(j) => {
                setJobId(null);
                if (j.status === 'done') notify.success('YouTube sync finished');
                void reload();
              }}
            />
          </Section>
        )}
        {s.last_error && (
          <Banner
            variant="error"
            title={`Last sync failed${s.last_error_at ? ` (${formatDateTime(s.last_error_at)})` : ''}`}
            description={s.auth_lost_at ? `${s.last_error} Stored YouTube data is deleted ${rules.auth_lost_purge_days} days after access was lost unless you reconnect.` : s.last_error}
          />
        )}
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-5">
        <div className="space-y-6 lg:col-span-3">
          <Section title={<span className="flex items-center gap-2"><YoutubeLogo size={20} weight="fill" /> YouTube Analytics</span>}>
            <Switch label={`Import YouTube views every ${rules.sync_interval_hours} hours`} checked={enabled} onCheckedChange={(v: boolean) => setEnabled(v)} />
            <Input label="Google OAuth client ID" value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="1234-abc.apps.googleusercontent.com" autoComplete="off" />
            <SensitiveInput
              label="Google OAuth client secret"
              value={secret}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSecret(e.target.value)}
              placeholder={s.has_secret ? 'Saved. Leave blank to keep it.' : 'GOCSPX-…'}
              autoComplete="new-password"
            />
            <div className="space-y-1.5">
              <span className="text-sm font-medium">Authorised redirect URI</span>
              <ClipboardText text={data.redirect_uri} />
              <p className="text-xs text-kumo-subtle">Add this exact URI to the OAuth client in Google Cloud Console.</p>
            </div>
            {s.client_id && (
              <div className="space-y-1.5">
                <span className="text-sm font-medium">Consent screen links</span>
                <p className="text-xs text-kumo-subtle">Application home page</p>
                <ClipboardText text={data.homepage_url} />
                <p className="text-xs text-kumo-subtle">
                  Privacy policy (
                  <a href={data.privacy_url} target="_blank" rel="noreferrer" className="text-kumo-link underline">
                    view
                  </a>
                  )
                </p>
                <ClipboardText text={data.privacy_url} />
                <p className="text-xs text-kumo-subtle">
                  Link to the privacy policy from your website, as Google requires. Add the domain to the consent screen's authorised domains and verify it in Google Search Console.
                </p>
              </div>
            )}
            <div>
              <Button variant="primary" loading={saving} onClick={() => void save()}>
                Save
              </Button>
            </div>
          </Section>

          <Section title="Channel">
            {s.connected ? (
              <>
                <p className="text-sm">
                  Connected to <strong>{s.channel_title || 'your channel'}</strong>.
                </p>
                <p className="text-sm text-kumo-subtle">
                  {s.last_sync_at ? `Last sync ${formatDateTime(s.last_sync_at)}: ${s.last_sync_result}` : 'Not synced yet.'}
                  <br />
                  {data.mapped_count} video(s) counted towards episodes, {formatNumber(data.imported_views)} view(s) imported.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" onClick={() => void connect()}>
                    Reconnect
                  </Button>
                  <Button variant="secondary-destructive" onClick={() => void disconnect()}>
                    Disconnect and delete YouTube data
                  </Button>
                </div>
              </>
            ) : s.client_id && s.has_secret ? (
              <>
                <p className="text-sm text-kumo-subtle">Sign in with the Google account that owns the channel. PodKit only asks for read-only access.</p>
                <div>
                  <Button variant="primary" icon={YoutubeLogo} onClick={() => void connect()}>
                    Connect YouTube channel
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-sm text-kumo-subtle">Save your OAuth client ID and secret first, then connect the channel here.</p>
            )}
          </Section>
        </div>

        <aside className="space-y-6 lg:col-span-2">
          <Section title="Setup">
            <ol className="list-decimal space-y-1.5 pl-5 text-sm text-kumo-subtle">
              <li>
                In{' '}
                <a href="https://console.cloud.google.com/apis/library" target="_blank" rel="noreferrer" className="text-kumo-link underline">
                  Google Cloud Console
                </a>
                , enable the YouTube Data API v3 and the YouTube Analytics API.
              </li>
              <li>Configure the OAuth consent screen and add yourself as a test user (or publish the app so tokens don't expire after 7 days).</li>
              <li>Create an OAuth client ID of type Web application, with the redirect URI shown here.</li>
              <li>Paste the client ID and secret here, save, then connect.</li>
            </ol>
          </Section>
          <Section title="How views are counted">
            <ul className="list-disc space-y-1.5 pl-5 text-sm text-kumo-subtle">
              <li>Each view of a video mapped to an episode counts as one download from the YouTube client, in totals, episode tables and platform charts.</li>
              <li>YouTube reports views per day, split by device. Within a day the views are spread evenly across the hours, so hour-of-day charts show YouTube as flat.</li>
              <li>Countries are shared across each day's views in proportion to the video's country breakdown for the synced period. Cities aren't available.</li>
              <li>Yesterday is the newest day imported. Each sync re-imports the last {rules.resync_days} days, because YouTube revises recent figures.</li>
              <li>Videos under {Math.round(rules.min_auto_match_seconds / 60)} minutes (Shorts, clips) are never auto-matched. Map them by hand if you want them counted.</li>
            </ul>
          </Section>
          <Section title="YouTube data rules">
            <ul className="list-disc space-y-1.5 pl-5 text-sm text-kumo-subtle">
              <li>Disconnecting deletes all stored YouTube data straight away.</li>
              <li>If access is revoked from the Google account, the stored data is deleted {rules.auth_lost_purge_days} days later unless you reconnect.</li>
              <li>With importing switched off, PodKit still re-checks access and refreshes video details every {rules.auth_check_hours} hours.</li>
            </ul>
          </Section>
        </aside>
      </div>

      {data.videos.length > 0 && (
        <div className="mt-6">
          <Section
            title="Videos and episodes"
            description="Only views of videos mapped to an episode are counted. Changing a mapping moves that video's imported views to the new episode, or removes them."
            actions={
              <NativeSelect
                label="Show"
                value={filter}
                onChange={(v) => setFilter(v as typeof filter)}
                options={[
                  { value: 'all', label: `All (${data.videos.length})` },
                  { value: 'mapped', label: `Counted (${data.mapped_count})` },
                  { value: 'unmapped', label: 'Not counted' },
                ]}
              />
            }
          >
            <div className="-mx-5 overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>Video</Table.Head>
                    <Table.Head>Published</Table.Head>
                    <Table.Head>Length</Table.Head>
                    <Table.Head className="text-right">Views imported</Table.Head>
                    <Table.Head>Counts towards</Table.Head>
                    <Table.Head>Match</Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {videos.map((v) => (
                    <Table.Row key={v.video_id}>
                      <Table.Cell className="max-w-xs">
                        <a href={`https://www.youtube.com/watch?v=${encodeURIComponent(v.video_id)}`} target="_blank" rel="noreferrer" className="block truncate text-kumo-link hover:underline" title={v.title}>
                          {v.title}
                        </a>
                      </Table.Cell>
                      <Table.Cell className="whitespace-nowrap">{formatDate(v.published_at)}</Table.Cell>
                      <Table.Cell className="whitespace-nowrap tabular-nums">{formatDuration(v.duration_seconds)}</Table.Cell>
                      <Table.Cell className="text-right tabular-nums">{formatNumber(v.total_views)}</Table.Cell>
                      <Table.Cell>
                        <VideoMapSelect
                          video={v}
                          options={episodeOptions}
                          onChanged={(nv) => {
                            setData({ ...data, videos: data.videos.map((x) => (x.video_id === nv.video_id ? nv : x)) });
                            if (nv.episode_id && !jobId) void reload();
                          }}
                        />
                      </Table.Cell>
                      <Table.Cell>{v.episode_id ? <Badge variant={v.match_source === 'manual' ? 'blue' : 'neutral'}>{v.match_source}</Badge> : null}</Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </div>
          </Section>
        </div>
      )}
    </div>
  );
}
