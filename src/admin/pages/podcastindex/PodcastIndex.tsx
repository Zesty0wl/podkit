/** Podcast Index: API credentials, feed submission, re-crawl pings and crawl status. */
import { useEffect, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { ClipboardText } from '@cloudflare/kumo/components/clipboard-text';
import { Input } from '@cloudflare/kumo/components/input';
import { Loader } from '@cloudflare/kumo/components/loader';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowSquareOut, BellRinging, PaperPlaneTilt } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { ErrorState, Loading, PageHeader, Section } from '../../components/ui';
import { formatDateTime } from '../../components/format';
import { notify } from '../../components/toast';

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
function fromUnix(v: unknown): string {
  const n = Number(v);
  return n > 0 ? formatDateTime(new Date(n * 1000).toISOString()) : 'n/a';
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-3 py-1 text-sm">
      <dt className="text-kumo-subtle">{label}</dt>
      <dd className="text-right font-medium text-kumo-default">{children}</dd>
    </div>
  );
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
  const ping0 = data.last_ping;

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="Podcast Index"
        description="Keep the open Podcast Index (and the apps that use it) in sync with your feed."
        actions={
          data.podcastindex_url && (
            <a href={data.podcastindex_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm text-kumo-link underline">
              View on podcastindex.org <ArrowSquareOut size={14} />
            </a>
          )
        }
      />
      {data.feed_url ? (
        <div className="mb-6 space-y-1.5">
          <span className="text-sm font-medium">Public feed URL</span>
          <ClipboardText text={data.feed_url} />
        </div>
      ) : (
        <div className="mb-6">
          <Banner variant="alert" title="No public feed URL yet" description="Set the public base URL in Show settings before submitting to directories." />
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <Section title="API credentials" description="Read-only keys show crawl status; a write-enabled key is needed to submit the feed.">
          <SensitiveInput
            label="API key"
            value={key}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKey(e.target.value)}
            placeholder={s.api_key.set ? `Saved (${s.api_key.hint}). Leave blank to keep it.` : 'Not set'}
            autoComplete="off"
          />
          <SensitiveInput
            label="API secret"
            value={secret}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSecret(e.target.value)}
            placeholder={s.api_secret.set ? 'Saved. Leave blank to keep it.' : 'Not set'}
            autoComplete="off"
          />
          <p className="text-xs text-kumo-subtle">
            Get a key and secret at{' '}
            <a href="https://api.podcastindex.org/signup" target="_blank" rel="noreferrer" className="text-kumo-link underline">
              api.podcastindex.org
            </a>
            . They are stored encrypted.
          </p>
          <Input label="Feed ID" value={feedId} onChange={(e) => setFeedId(e.target.value)} placeholder="Filled in automatically once the index lists your feed" inputMode="numeric" />
          <Switch label="Notify Podcast Index automatically" checked={autoPing} onCheckedChange={(v: boolean) => setAutoPing(v)} />
          <p className="text-xs text-kumo-subtle">When an episode goes live (including scheduled ones) or the show or a live episode changes, PodKit asks the index to re-crawl within five minutes.</p>
          <Button variant="primary" loading={busy === 'save'} onClick={() => void save()}>
            Save
          </Button>
        </Section>

        <div className="space-y-6 lg:col-span-2">
          <Section title="Submit feed">
            <Input label="Apple Podcasts ID (optional)" value={itunesId} onChange={(e) => setItunesId(e.target.value)} placeholder="123456789" description="Only needed if Podcast Index can't find the Apple listing." />
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="primary" icon={PaperPlaneTilt} loading={busy === 'submit'} disabled={!data.feed_url || !hasCreds} onClick={() => void submit()}>
                Submit feed
              </Button>
              <span className="text-sm text-kumo-subtle">{s.last_submission_at ? `Last submission ${formatDateTime(s.last_submission_at)}: ${s.last_submission_status}` : 'No submission on record.'}</span>
            </div>
          </Section>

          <Section title="Request a re-crawl" description="Let Podcast Index know the feed changed (handy after artwork or metadata fixes).">
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="secondary" icon={BellRinging} loading={busy === 'ping'} disabled={!data.feed_url} onClick={() => void ping()}>
                Ping now
              </Button>
              {ping0 && (ping0.at || ping0.last_attempt_at) && (
                <span className="text-sm text-kumo-subtle">
                  {ping0.ok === false ? (
                    <span className="text-kumo-danger">Last attempt {formatDateTime(ping0.last_attempt_at)} failed: {ping0.error}</span>
                  ) : (
                    <>
                      Last ping {formatDateTime(ping0.at)}
                      {ping0.reason ? ` (${ping0.reason})` : ''}: {ping0.description || ping0.status}
                    </>
                  )}
                </span>
              )}
            </div>
          </Section>

          <Section
            title="Crawl status"
            actions={
              <Button size="sm" variant="ghost" onClick={() => void status.reload()} disabled={status.loading}>
                Refresh
              </Button>
            }
          >
            {status.loading && !status.data ? (
              <div className="flex items-center gap-2 text-sm text-kumo-subtle">
                <Loader size="sm" /> Asking Podcast Index…
              </div>
            ) : !status.data?.configured ? (
              <p className="text-sm text-kumo-subtle">Add your Podcast Index API key and secret to see live crawl data.</p>
            ) : (
              <>
                {status.data.error && <Banner variant={feed ? 'alert' : 'error'} description={status.data.error} />}
                {feed && (
                  <div className="grid gap-6 sm:grid-cols-3">
                    <dl>
                      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-kumo-subtle">Crawl health</h3>
                      <Fact label="Feed ID">{String(feed.id ?? s.feed_id ?? '–')}</Fact>
                      <Fact label="Last HTTP status">{String(feed.lastHttpStatus ?? 'n/a')}</Fact>
                      <Fact label="Last good pull">{fromUnix(feed.lastGoodHttpStatusTime)}</Fact>
                      <Fact label="Last crawl">{fromUnix(feed.lastCrawlTime)}</Fact>
                      <Fact label="Last parse">{fromUnix(feed.lastParseTime)}</Fact>
                    </dl>
                    <dl>
                      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-kumo-subtle">Publication</h3>
                      <Fact label="Newest episode">{fromUnix(feed.newestItemPubdate ?? latest?.datePublished)}</Fact>
                      {latest?.title && <Fact label="Latest title">{latest.title}</Fact>}
                      <Fact label="Episodes">{String(feed.episodeCount ?? 'n/a')}</Fact>
                      <Fact label="Language">{String(feed.language ?? 'n/a')}</Fact>
                      <Fact label="Explicit">{feed.explicit ? 'Yes' : 'No'}</Fact>
                    </dl>
                    <dl>
                      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-kumo-subtle">Flags</h3>
                      <Fact label="Locked">{feed.locked ? <Badge variant="warning">Yes</Badge> : 'No'}</Fact>
                      <Fact label="Dead">{feed.dead ? <Badge variant="error">Yes</Badge> : 'No'}</Fact>
                      <Fact label="Medium">{String(feed.medium ?? 'podcast')}</Fact>
                      <Fact label="Content type">{String(feed.contentType ?? 'n/a')}</Fact>
                    </dl>
                  </div>
                )}
              </>
            )}
          </Section>

          {s.last_submission_response != null && (
            <Section title="Latest submission response">
              <pre className="overflow-x-auto rounded-lg bg-kumo-tint p-3 text-xs">{JSON.stringify(s.last_submission_response, null, 2)}</pre>
            </Section>
          )}
        </div>
      </div>
    </div>
  );
}
