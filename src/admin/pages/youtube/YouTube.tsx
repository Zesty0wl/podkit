/** YouTube analytics: channel status, video-to-episode mapping, Google OAuth client and data rules. */
import { useEffect, useMemo, useState } from 'react';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { Empty } from '@cloudflare/kumo/components/empty';
import { Input } from '@cloudflare/kumo/components/input';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { SearchIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { setSearchParams, useSearchParams } from '../../lib/router';
import { ErrorState, Loading, NativeSelect, PageHeader } from '../../components/ui';
import { formatDate, formatDuration, formatNumber } from '../../components/format';
import { notify } from '../../components/toast';
import { useConfirm } from '../../components/ConfirmDialog';
import { JobProgress } from '../../components/JobProgress';
import { Disclosure, GroupActions, SettingsGroup, SettingsPage, SettingsRow, StatusPanel, When, type Tone } from '../integrations/settings-ui';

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

type Filter = 'all' | 'mapped' | 'unmapped';

const MATCH_LABEL: Record<string, string> = { auto: 'Matched automatically', manual: 'Chosen by hand', ignored: 'Ignored' };

function VideoMapSelect({ video, options, onChanged }: { video: Video; options: { value: string; label: string }[]; onChanged: (v: Video) => void }) {
  const current = video.episode_id ? String(video.episode_id) : video.match_source === 'ignored' ? 'ignore' : 'none';
  const [busy, setBusy] = useState(false);
  return (
    <NativeSelect
      label={`Episode for ${video.title}`}
      value={current}
      className={`w-full min-w-48 ${busy ? 'opacity-60' : ''} ${current === 'none' || current === 'ignore' ? 'text-kumo-subtle' : ''}`}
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

function Videos({ data, setData, jobRunning, reload }: { data: YouTubeData; setData: (d: YouTubeData) => void; jobRunning: boolean; reload: () => void }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const episodeOptions = useMemo(
    () => [
      { value: 'none', label: 'Not counted' },
      { value: 'ignore', label: 'Ignore (never auto-match)' },
      ...data.episodes.map((e) => ({ value: String(e.id), label: e.title })),
    ],
    [data.episodes],
  );
  const q = query.trim().toLowerCase();
  const videos = data.videos.filter(
    (v) => (filter === 'mapped' ? v.episode_id : filter === 'unmapped' ? !v.episode_id : true) && (!q || v.title.toLowerCase().includes(q)),
  );
  const unmapped = data.videos.length - data.mapped_count;
  const PAGE = 25;
  const shown = showAll || q ? videos : videos.slice(0, PAGE);

  return (
    <section aria-labelledby="yt-videos" className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id="yt-videos" className="text-lg font-semibold text-kumo-strong">
          Videos and episodes
        </h2>
        <p className="max-w-2xl text-sm text-kumo-subtle">
          Only views of videos linked to an episode are counted. Changing a link moves that video’s imported views to the new episode, or removes
          them.
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          variant="segmented"
          value={filter}
          onValueChange={(v) => setFilter(v as Filter)}
          tabs={[
            { value: 'all', label: `All ${data.videos.length}` },
            { value: 'mapped', label: `Counted ${data.mapped_count}` },
            { value: 'unmapped', label: `Not counted ${unmapped}` },
          ]}
        />
        <div className="relative w-full sm:w-64">
          <SearchIcon size={16} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-kumo-subtle" />
          <Input aria-label="Search videos" placeholder="Search videos" value={query} onChange={(e) => setQuery(e.target.value)} className="w-full pl-8" />
        </div>
      </div>
      {videos.length === 0 ? (
        <Empty title="No videos match" description={q ? 'Try a different search.' : 'Nothing in this view yet.'} />
      ) : (
        <div className="overflow-x-auto rounded-xl bg-kumo-base ring ring-kumo-line">
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>Video</Table.Head>
                <Table.Head className="text-right">Views</Table.Head>
                <Table.Head>Counts towards</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {shown.map((v) => (
                <Table.Row key={v.video_id}>
                  <Table.Cell className="max-w-md min-w-56 py-3">
                    <a
                      href={`https://www.youtube.com/watch?v=${encodeURIComponent(v.video_id)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="line-clamp-2 font-medium text-kumo-strong hover:underline"
                      title={v.title}
                    >
                      {v.title}
                    </a>
                    <span className="mt-0.5 block text-xs text-kumo-subtle tabular-nums">
                      {formatDate(v.published_at)} · {formatDuration(v.duration_seconds)}
                      {v.episode_id && MATCH_LABEL[v.match_source] ? ` · ${MATCH_LABEL[v.match_source]}` : ''}
                      {!v.episode_id && v.match_source === 'ignored' ? ' · Ignored' : ''}
                    </span>
                  </Table.Cell>
                  <Table.Cell className={`text-right tabular-nums ${v.total_views ? '' : 'text-kumo-subtle'}`}>{formatNumber(v.total_views)}</Table.Cell>
                  <Table.Cell className="w-[22rem] max-w-sm">
                    <VideoMapSelect
                      video={v}
                      options={episodeOptions}
                      onChanged={(nv) => {
                        setData({ ...data, videos: data.videos.map((x) => (x.video_id === nv.video_id ? nv : x)) });
                        if (nv.episode_id && !jobRunning) reload();
                      }}
                    />
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
          {shown.length < videos.length && (
            <div className="flex items-center justify-between gap-3 border-t border-kumo-line px-4 py-3">
              <span className="text-sm text-kumo-subtle">
                Showing {shown.length} of {videos.length}
              </span>
              <Button variant="secondary" onClick={() => setShowAll(true)}>
                Show all
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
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

  if (loading && !data) return <Loading />;
  if (error || !data) return <ErrorState error={error} retry={reload} />;
  const s = data.settings;
  const rules = data.rules;
  const dirty = clientId !== s.client_id || secret.trim() !== '' || enabled !== s.enabled;
  const hasClient = !!s.client_id && s.has_secret;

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

  const fullReimport = async () => {
    const ok = await ask({
      title: 'Re-import every video’s full history?',
      description: 'This replaces the imported views of every counted video with a fresh copy from YouTube. It can take a few minutes.',
      confirmLabel: 'Re-import',
    });
    if (ok) void sync(true);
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

  // ---- Status summary --------------------------------------------------------------------------
  let tone: Tone;
  let title: string;
  let detail: React.ReactNode;
  let actions: React.ReactNode = null;
  if (s.connected && s.auth_lost_at) {
    tone = 'error';
    title = 'Access lost';
    detail = `Google no longer accepts PodKit’s access. Reconnect within ${rules.auth_lost_purge_days} days of losing access or the imported views are deleted.`;
    actions = (
      <Button variant="primary" onClick={() => void connect()}>
        Reconnect
      </Button>
    );
  } else if (s.connected) {
    tone = s.last_error ? 'error' : s.enabled ? 'on' : 'paused';
    title = s.channel_title || 'Connected';
    detail = s.enabled
      ? `Views are imported every ${rules.sync_interval_hours} hours and counted as downloads from a “YouTube” client.`
      : 'Connected, but automatic importing is off. Turn it on in Settings below, or sync by hand.';
    actions = (
      <>
        <Button variant="secondary" disabled={!!jobId} onClick={() => void fullReimport()}>
          Full re-import
        </Button>
        <Button variant="primary" disabled={!!jobId} onClick={() => void sync(false)}>
          Sync now
        </Button>
      </>
    );
  } else if (hasClient) {
    tone = 'off';
    title = 'Not connected';
    detail = 'Sign in with the Google account that owns the channel. PodKit only asks for read-only access.';
    actions = (
      <Button variant="primary" onClick={() => void connect()}>
        Connect YouTube channel
      </Button>
    );
  } else {
    tone = 'off';
    title = 'Not set up';
    detail = 'Create a Google OAuth client, add its ID and secret below, then connect your channel.';
  }

  const setup = (
    <ol className="list-decimal space-y-1.5 pl-5">
      <li>
        In{' '}
        <a href="https://console.cloud.google.com/apis/library" target="_blank" rel="noreferrer" className="text-kumo-link hover:underline">
          Google Cloud Console
        </a>
        , enable the YouTube Data API v3 and the YouTube Analytics API.
      </li>
      <li>Configure the OAuth consent screen and add yourself as a test user, or publish the app so tokens don’t expire after 7 days.</li>
      <li>Create an OAuth client ID of type Web application, with the redirect URI shown in Settings.</li>
      <li>Paste the client ID and secret into Settings, save, then connect.</li>
    </ol>
  );

  return (
    <SettingsPage
      wide
      header={<PageHeader title="YouTube" description="Import YouTube views into your stats, counted as downloads from a “YouTube” client." />}
    >
      {confirmEl}
      <StatusPanel
        tone={tone}
        title={title}
        detail={detail}
        actions={actions}
        facts={
          s.connected
            ? [
                { label: 'Last sync', value: s.last_sync_at ? <When iso={s.last_sync_at} /> : 'Never' },
                { label: 'Videos counted', value: `${formatNumber(data.mapped_count)} of ${formatNumber(data.videos.length)}` },
                { label: 'Views imported', value: formatNumber(data.imported_views) },
                { label: 'Automatic import', value: s.enabled ? `Every ${rules.sync_interval_hours} hours` : 'Off' },
              ]
            : undefined
        }
      >
        {jobId ? (
          <JobProgress
            jobId={jobId}
            label="Syncing with YouTube"
            onDone={(j) => {
              setJobId(null);
              if (j.status === 'done') notify.success('YouTube sync finished');
              void reload();
            }}
          />
        ) : s.connected && s.last_sync_result && !s.last_error ? (
          <p className="text-sm text-kumo-subtle">{s.last_sync_result}</p>
        ) : null}
      </StatusPanel>

      {s.last_error && (
        <Banner
          variant="error"
          title="The last sync failed"
          description={
            <>
              {s.last_error}
              {s.last_error_at && (
                <>
                  {' '}
                  (<When iso={s.last_error_at} />)
                </>
              )}
            </>
          }
        />
      )}

      {!s.connected && (
        <Disclosure summary="How to set up YouTube" defaultOpen={!hasClient}>
          {setup}
        </Disclosure>
      )}

      {data.videos.length > 0 && <Videos data={data} setData={setData} jobRunning={!!jobId} reload={() => void reload()} />}

      <div className="flex w-full max-w-3xl flex-col gap-8">
        <SettingsGroup title="Settings">
          <SettingsRow
            label="Import views automatically"
            htmlFor="yt-enabled"
            help={`Every ${rules.sync_interval_hours} hours. With this off, PodKit still checks access and refreshes video details every ${rules.auth_check_hours} hours.`}
          >
            <Switch id="yt-enabled" checked={enabled} onCheckedChange={(v: boolean) => setEnabled(v)} />
          </SettingsRow>
          <SettingsRow label="OAuth client ID" htmlFor="yt-client" field help="From your Google Cloud project.">
            <Input
              id="yt-client"
              aria-label="Google OAuth client ID"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder="1234-abc.apps.googleusercontent.com"
              autoComplete="off"
            />
          </SettingsRow>
          <SettingsRow label="OAuth client secret" htmlFor="yt-secret" field help={s.has_secret ? 'Saved. Leave blank to keep it.' : 'Stored encrypted.'}>
            <SensitiveInput
              id="yt-secret"
              aria-label="Google OAuth client secret"
              value={secret}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSecret(e.target.value)}
              placeholder={s.has_secret ? 'Saved' : 'GOCSPX-…'}
              autoComplete="new-password"
            />
          </SettingsRow>
          <SettingsRow label="Authorised redirect URI" help="Add this exact URI to the OAuth client in Google Cloud Console." stacked>
            <ClipboardText text={data.redirect_uri} />
          </SettingsRow>
          <GroupActions dirty={dirty}>
            <Button variant="primary" loading={saving} disabled={!dirty} onClick={() => void save()}>
              Save changes
            </Button>
          </GroupActions>
        </SettingsGroup>

        {s.client_id && (
          <SettingsGroup
            title="Consent screen"
            description="Google asks for these links on the OAuth consent screen. Add the domain to its authorised domains and verify it in Google Search Console."
          >
            <SettingsRow label="Application home page" stacked>
              <ClipboardText text={data.homepage_url} />
            </SettingsRow>
            <SettingsRow
              label="Privacy policy"
              help={
                <>
                  Link to it from your website, as Google requires.{' '}
                  <a href={data.privacy_url} target="_blank" rel="noreferrer" className="text-kumo-link hover:underline">
                    View the policy
                  </a>
                </>
              }
              stacked
            >
              <ClipboardText text={data.privacy_url} />
            </SettingsRow>
          </SettingsGroup>
        )}

        <div className="flex flex-col gap-3">
          {s.connected && <Disclosure summary="How to set up YouTube">{setup}</Disclosure>}
          <Disclosure summary="How views are counted">
            <ul className="list-disc space-y-1.5 pl-5">
              <li>Each view of a video linked to an episode counts as one download from the YouTube client, in totals, episode tables and platform charts.</li>
              <li>YouTube reports views per day, split by device. Within a day the views are spread evenly across the hours, so hour-of-day charts show YouTube as flat.</li>
              <li>Countries are shared across each day’s views in proportion to the video’s country breakdown for the synced period. Cities aren’t available.</li>
              <li>Yesterday is the newest day imported. Each sync re-imports the last {rules.resync_days} days, because YouTube revises recent figures.</li>
              <li>
                Videos under {Math.round(rules.min_auto_match_seconds / 60)} minutes (Shorts, clips) are never matched automatically. Link them by hand if
                you want them counted.
              </li>
            </ul>
          </Disclosure>
          <Disclosure summary="YouTube data rules">
            <ul className="list-disc space-y-1.5 pl-5">
              <li>Disconnecting deletes all stored YouTube data straight away.</li>
              <li>If access is revoked from the Google account, the stored data is deleted {rules.auth_lost_purge_days} days later unless you reconnect.</li>
            </ul>
          </Disclosure>
        </div>

        {s.connected && (
          <SettingsGroup>
            <SettingsRow label="Reconnect" help="Sign in with Google again, for example after changing the OAuth client.">
              <Button variant="secondary" onClick={() => void connect()}>
                Reconnect
              </Button>
            </SettingsRow>
            <SettingsRow label="Disconnect" help="Revokes Google access and deletes every imported YouTube view.">
              <Button variant="secondary-destructive" onClick={() => void disconnect()}>
                Disconnect
              </Button>
            </SettingsRow>
          </SettingsGroup>
        )}
      </div>
    </SettingsPage>
  );
}
