/** Podcast Index: listing status, re-crawl pings, API credentials and feed submission. */
import { useEffect, useState } from 'react';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { Input } from '@cloudflare/kumo/components/input';
import { Loader } from '@cloudflare/kumo/components/loader';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { LinkExternalIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { Link } from '../../lib/router';
import { ErrorState, Loading, PageHeader } from '../../components/ui';
import { notify } from '../../components/toast';
import {
  Disclosure,
  GroupActions,
  RowValue,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  StatusPanel,
  When,
  ago,
  fullDate,
  type Tone,
} from '../integrations/settings-ui';

interface Secret {
  set: boolean;
  hint: string;
}
interface PiView {
  settings: {
    api_key: Secret;
    api_secret: Secret;
    feed_id: string;
    auto_ping: boolean;
    auto_ping_setting: boolean;
    last_submission_at: string | null;
    last_submission_status: string;
    last_submission_response: unknown;
  };
  feed_url: string | null;
  podcastindex_url: string | null;
  itunes_id: string;
  last_ping: { status?: string; description?: string; at?: string; reason?: string; ok?: boolean; error?: string; last_attempt_at?: string } | null;
}
interface StatusView {
  configured: boolean;
  feed: Record<string, unknown> | null;
  latest_episode: { title?: string; datePublished?: number } | null;
  error: string | null;
}

/** Podcast Index timestamps are Unix seconds. */
function unixIso(v: unknown): string | null {
  const n = Number(v);
  return n > 0 ? new Date(n * 1000).toISOString() : null;
}

function UnixWhen({ v }: { v: unknown }) {
  const iso = unixIso(v);
  return iso ? <When iso={iso} /> : <span className="text-kumo-subtle">Not yet</span>;
}

export default function PodcastIndex() {
  const { data, error, loading, reload, setData } = useApi<PiView>('/api/podcastindex');
  const status = useApi<StatusView>('/api/podcastindex/status');
  const [key, setKey] = useState('');
  const [secret, setSecret] = useState('');
  const [feedId, setFeedId] = useState('');
  const [autoPing, setAutoPing] = useState(true);
  const [itunesId, setItunesId] = useState('');
  const [busy, setBusy] = useState<'save' | 'submit' | 'ping' | null>(null);

  useEffect(() => {
    if (!data) return;
    setFeedId(data.settings.feed_id);
    setAutoPing(data.settings.auto_ping_setting);
    setItunesId((v) => v || data.itunes_id);
  }, [data]);

  if (loading && !data) return <Loading />;
  if (error || !data) return <ErrorState error={error} retry={reload} />;
  const s = data.settings;
  const hasCreds = s.api_key.set && s.api_secret.set;
  const dirty = key.trim() !== '' || secret.trim() !== '' || feedId !== s.feed_id || autoPing !== s.auto_ping_setting;

  const save = async () => {
    setBusy('save');
    try {
      const r = await api.put<PiView>('/api/podcastindex/settings', { api_key: key || undefined, api_secret: secret || undefined, feed_id: feedId, auto_ping: autoPing });
      setKey('');
      setSecret('');
      setData(r);
      notify.success('Podcast Index settings saved');
      void status.reload();
    } catch (e) {
      notify.error(e, "Couldn't save");
    } finally {
      setBusy(null);
    }
  };

  const submit = async () => {
    setBusy('submit');
    try {
      const r = await api.post<PiView & { message: string }>('/api/podcastindex/submit', { itunes_id: itunesId.trim() || undefined });
      setData(r);
      notify.success('Feed submitted', r.message);
      void status.reload();
    } catch (e) {
      notify.error(e, 'Submission failed');
      void reload();
    } finally {
      setBusy(null);
    }
  };

  const ping = async () => {
    setBusy('ping');
    try {
      const r = await api.post<{ message: string }>('/api/podcastindex/ping');
      notify.success('Podcast Index notified', r.message);
      void reload();
    } catch (e) {
      notify.error(e, 'Ping failed');
      void reload();
    } finally {
      setBusy(null);
    }
  };

  const feed = status.data?.feed ?? null;
  const latest = status.data?.latest_episode ?? null;
  const lastPing = data.last_ping;
  const pingFailed = lastPing?.ok === false;
  const pingAt = pingFailed ? lastPing?.last_attempt_at : lastPing?.at;
  const listed = !!(s.feed_id || feed);
  const dead = !!feed?.dead;

  let tone: Tone;
  let title: string;
  let detail: string;
  if (!data.feed_url) {
    tone = 'off';
    title = 'No public feed yet';
    detail = 'Set the public base URL in Show settings before submitting to directories.';
  } else if (dead) {
    tone = 'error';
    title = 'Marked as dead';
    detail = 'Podcast Index has stopped crawling this feed. Check the feed loads, then submit it again.';
  } else if (pingFailed) {
    tone = 'error';
    title = 'Last notification failed';
    detail = lastPing?.error || 'Podcast Index didn’t accept the last re-crawl request.';
  } else if (listed) {
    tone = s.auto_ping ? 'on' : 'paused';
    title = 'Listed on Podcast Index';
    detail = s.auto_ping ? 'PodKit asks the index to re-crawl whenever an episode goes live or the show changes.' : 'Automatic notifications are off, so changes wait for the next scheduled crawl.';
  } else {
    tone = 'off';
    title = 'Not listed yet';
    detail = hasCreds ? 'Submit your feed below to add it to the index.' : 'Add a write-enabled API key and secret below, then submit your feed.';
  }

  return (
    <SettingsPage
      header={<PageHeader title="Podcast Index" description="Keep the open Podcast Index, and the apps that use it, in step with your feed." />}
    >
      <StatusPanel
        tone={tone}
        title={title}
        detail={detail}
        actions={
          <>
            {data.podcastindex_url && (
              <a
                href={data.podcastindex_url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm text-kumo-link hover:underline"
              >
                View listing <LinkExternalIcon size={14} />
              </a>
            )}
            {listed && data.feed_url && (
              <Button variant="secondary" loading={busy === 'ping'} onClick={() => void ping()}>
                Request a re-crawl
              </Button>
            )}
          </>
        }
        facts={
          data.feed_url
            ? [
                { label: 'Feed ID', value: s.feed_id || '–' },
                {
                  label: pingFailed ? 'Last attempt' : 'Last notified',
                  value: pingAt ? (
                    <span title={[fullDate(pingAt), lastPing?.reason, lastPing?.description].filter(Boolean).join(' · ')}>{ago(pingAt)}</span>
                  ) : lastPing ? (
                    <span title={lastPing.description}>{pingFailed ? 'Failed' : 'Accepted'}</span>
                  ) : (
                    'Never'
                  ),
                },
                ...(feed ? [{ label: 'Last crawl', value: <UnixWhen v={feed.lastCrawlTime} /> }] : []),
                { label: 'Automatic notifications', value: s.auto_ping ? 'On' : 'Off' },
              ]
            : undefined
        }
      >
        {!data.feed_url && (
          <Link href="/admin/show" className="text-sm text-kumo-link hover:underline">
            Open Show settings
          </Link>
        )}
      </StatusPanel>

      {/* Live crawl data, only with credentials */}
      {status.loading && !status.data ? (
        <div className="flex items-center gap-2 px-1 text-sm text-kumo-subtle" role="status">
          <Loader size="sm" /> Asking Podcast Index…
        </div>
      ) : status.data?.configured ? (
        <SettingsGroup
          title="Crawl status"
          actions={
            <Button variant="ghost" onClick={() => void status.reload()} disabled={status.loading}>
              Refresh
            </Button>
          }
        >
          {status.data.error && (
            <div className="px-5 py-4 sm:px-6">
              <Banner variant={feed ? 'alert' : 'error'} description={status.data.error} />
            </div>
          )}
          {feed && (
            <>
              <SettingsRow label="Last successful fetch">
                <RowValue>
                  <UnixWhen v={feed.lastGoodHttpStatusTime} />
                  {feed.lastHttpStatus != null && <span className="text-kumo-subtle"> · HTTP {String(feed.lastHttpStatus)}</span>}
                </RowValue>
              </SettingsRow>
              <SettingsRow label="Last parsed">
                <RowValue>
                  <UnixWhen v={feed.lastParseTime} />
                </RowValue>
              </SettingsRow>
              <SettingsRow label="Newest episode" help={latest?.title}>
                <RowValue>
                  <UnixWhen v={feed.newestItemPubdate ?? latest?.datePublished} />
                </RowValue>
              </SettingsRow>
              <SettingsRow label="Episodes indexed">
                <RowValue>{String(feed.episodeCount ?? '–')}</RowValue>
              </SettingsRow>
              <SettingsRow label="Feed flags" help="Locked feeds can’t be changed by other hosts; dead feeds are no longer crawled.">
                <RowValue>
                  <span className={feed.locked ? 'text-kumo-warning' : ''}>{feed.locked ? 'Locked' : 'Not locked'}</span>
                  {' · '}
                  <span className={dead ? 'text-kumo-danger' : ''}>{dead ? 'Dead' : 'Active'}</span>
                </RowValue>
              </SettingsRow>
              <SettingsRow label="Language and type">
                <RowValue>
                  {[feed.language, feed.medium ?? 'podcast', feed.explicit ? 'explicit' : null].filter(Boolean).map(String).join(' · ')}
                </RowValue>
              </SettingsRow>
            </>
          )}
        </SettingsGroup>
      ) : null}

      <SettingsGroup title="Settings">
        {data.feed_url && (
          <SettingsRow label="Public feed URL" stacked>
            <ClipboardText text={data.feed_url} />
          </SettingsRow>
        )}
        <SettingsRow
          label="Notify automatically"
          htmlFor="pi-autoping"
          help="Ask for a re-crawl within five minutes when an episode goes live (scheduled ones too) or the show changes."
        >
          <Switch id="pi-autoping" checked={autoPing} onCheckedChange={(v: boolean) => setAutoPing(v)} />
        </SettingsRow>
        <SettingsRow
          label="API key"
          htmlFor="pi-key"
          field
          help={
            s.api_key.set ? (
              `Saved (${s.api_key.hint}). A write-enabled key is needed to submit the feed.`
            ) : (
              <>
                A read-only key shows crawl status; submitting needs a write-enabled one. Get one at{' '}
                <a href="https://api.podcastindex.org/signup" target="_blank" rel="noreferrer" className="text-kumo-link hover:underline">
                  api.podcastindex.org
                </a>
                .
              </>
            )
          }
        >
          <SensitiveInput
            id="pi-key"
            aria-label="API key"
            value={key}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKey(e.target.value)}
            placeholder={s.api_key.set ? 'Saved' : 'Not set'}
            autoComplete="off"
          />
        </SettingsRow>
        <SettingsRow label="API secret" htmlFor="pi-secret" field help={s.api_secret.set ? 'Saved. Stored encrypted.' : 'Stored encrypted.'}>
          <SensitiveInput
            id="pi-secret"
            aria-label="API secret"
            value={secret}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSecret(e.target.value)}
            placeholder={s.api_secret.set ? 'Saved' : 'Not set'}
            autoComplete="off"
          />
        </SettingsRow>
        <SettingsRow label="Feed ID" htmlFor="pi-feedid" field help="Filled in automatically once the index lists your feed.">
          <Input id="pi-feedid" aria-label="Feed ID" value={feedId} onChange={(e) => setFeedId(e.target.value)} placeholder="1234567" inputMode="numeric" />
        </SettingsRow>
        <GroupActions dirty={dirty}>
          <Button variant="primary" loading={busy === 'save'} disabled={!dirty} onClick={() => void save()}>
            Save changes
          </Button>
        </GroupActions>
      </SettingsGroup>

      <SettingsGroup
        title={listed ? 'Submit again' : 'Submit your feed'}
        description={listed ? 'Only needed if the listing is wrong or the feed has moved.' : undefined}
        footer={
          s.last_submission_at ? (
            <span>
              Last submitted <When iso={s.last_submission_at} />
              {s.last_submission_status ? `: ${s.last_submission_status}` : ''}
            </span>
          ) : undefined
        }
      >
        <SettingsRow label="Apple Podcasts ID" htmlFor="pi-itunes" field help="Optional. Only needed if Podcast Index can’t find the Apple listing.">
          <Input id="pi-itunes" aria-label="Apple Podcasts ID" value={itunesId} onChange={(e) => setItunesId(e.target.value)} placeholder="123456789" />
        </SettingsRow>
        <GroupActions note={!hasCreds ? 'Save an API key and secret first.' : !data.feed_url ? 'Needs a public feed URL.' : undefined}>
          <Button
            variant={listed ? 'secondary' : 'primary'}
            loading={busy === 'submit'}
            disabled={!data.feed_url || !hasCreds}
            onClick={() => void submit()}
          >
            Submit feed
          </Button>
        </GroupActions>
      </SettingsGroup>

      {s.last_submission_response != null && (
        <Disclosure summary="Latest submission response">
          <pre className="overflow-x-auto rounded-lg bg-kumo-recessed p-3 text-xs">{JSON.stringify(s.last_submission_response, null, 2)}</pre>
        </Disclosure>
      )}
    </SettingsPage>
  );
}
