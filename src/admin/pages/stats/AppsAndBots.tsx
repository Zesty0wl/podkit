/**
 * Apps and bots: the lists PodKit uses to recognise podcast apps and leave bots out of the counts
 * (OPAWG's shared lists and PodKit's additions, both checked daily), re-checking past downloads
 * when the lists change, and the user agents still counted as "Other".
 */
import { useCallback, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { LinkExternalIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi, type JobStatus } from '../../lib/hooks';
import { useConfirm } from '../../components/ConfirmDialog';
import { JobProgress } from '../../components/JobProgress';
import { formatDate, formatNumber } from '../../components/format';
import { notify } from '../../components/toast';
import { ErrorState, Loading, PageHeader } from '../../components/ui';
import { Link } from '../../lib/router';
import { can, useSession } from '../../lib/session';
import { RowValue, SettingsGroup, SettingsPage, SettingsRow, StatusPanel, When, ago, fullDate, type Tone } from '../integrations/settings-ui';

interface ListStatus {
  source: 'opawg' | 'podkit';
  label: string;
  page: string;
  in_use: 'downloaded' | 'built-in';
  version: string | null;
  counts: Record<string, number>;
  changes: Record<string, { added: string[]; removed: string[] }> | null;
  upstream_sha: string | null;
  upstream_date: string | null;
  updated_at: string | null;
  checked_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  next_check_at: string;
  builtin: { date: string | null; counts: Record<string, number> };
}

interface DetectionView {
  lists: ListStatus[];
  version: string;
  reclassified: { version: string; at: string; rows_changed: number; user_agents_changed: number } | null;
  needs_reclassify: boolean;
  job: JobStatus | null;
  unrecognised: { since: string; downloads: number; counted: number; top: { user_agent: string; downloads: number }[] };
}

interface Preview {
  version: string;
  counted_downloads: number;
  rows_changed: number;
  user_agents_changed: number;
  new_bots: { downloads: number; top: { name: string; downloads: number }[] };
  no_longer_bots: { rows: number; top: { user_agent: string; rows: number }[] };
  platform_moves: { from: string; to: string; downloads: number }[];
}

const ABOUT: Record<ListStatus['source'], string> = {
  opawg:
    "The podcast industry's shared lists of podcast apps, bots, HTTP libraries and devices, maintained on GitHub by the Open Podcast Analytics Working Group.",
  podkit:
    "PodKit's own additions: bots OPAWG doesn't list yet, scraper networks, and how OPAWG's app names map onto the platform names in your stats. Every PodKit show reads the same file.",
};

/** Order and wording for the entry counts. */
const COUNT_LABELS: [string, string, string][] = [
  ['apps', 'app', 'apps'],
  ['bots', 'bot', 'bots'],
  ['libraries', 'library', 'libraries'],
  ['devices', 'device', 'devices'],
  ['platforms', 'app mapping', 'app mappings'],
  ['keywords', 'bot keyword', 'bot keywords'],
  ['networks', 'network', 'networks'],
];

function countsText(counts: Record<string, number>): string {
  return COUNT_LABELS.filter(([k]) => counts[k] !== undefined)
    .map(([k, one, many]) => `${formatNumber(counts[k])} ${counts[k] === 1 ? one : many}`)
    .join(' · ');
}

/** "in 23 hours"; checks run on the hourly cron, so anything sooner is "within the hour". */
const next = (iso: string) => (Date.parse(iso) - Date.now() < 3600_000 ? 'within the hour' : ago(iso).toLowerCase());

const pct = (part: number, whole: number) => (whole ? `${((part / whole) * 100).toFixed(part / whole < 0.01 ? 1 : 0)}%` : '0%');
const plural = (n: number, one: string, many = `${one}s`) => `${formatNumber(n)} ${n === 1 ? one : many}`;

function ChangeSummary({ changes }: { changes: NonNullable<ListStatus['changes']> }) {
  const parts = Object.entries(changes).flatMap(([list, c]) => [
    ...(c.added.length ? [`Added ${plural(c.added.length, list.replace(/s$/, ''), list)}: ${c.added.join(', ')}`] : []),
    ...(c.removed.length ? [`Removed ${plural(c.removed.length, list.replace(/s$/, ''), list)}: ${c.removed.join(', ')}`] : []),
  ]);
  if (!parts.length) return <span className="text-kumo-subtle">No entries added or removed</span>;
  return (
    <ul className="flex flex-col gap-1 text-sm text-kumo-default">
      {parts.map((p) => (
        <li key={p} className="break-words">
          {p}
        </li>
      ))}
    </ul>
  );
}

function ListGroup({ s }: { s: ListStatus }) {
  const failing = !!s.last_error_at && (!s.checked_at || Date.parse(s.last_error_at) > Date.parse(s.checked_at));
  const commitUrl = s.upstream_sha ? `https://github.com/${s.source === 'opawg' ? 'opawg/user-agents-v2' : 'Zesty0wl/podkit'}/commit/${s.upstream_sha}` : null;
  return (
    <SettingsGroup
      title={s.label}
      description={ABOUT[s.source]}
      footer={
        <a href={s.page} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-kumo-link hover:underline">
          View on GitHub
          <LinkExternalIcon size={12} />
        </a>
      }
    >
      {failing && (
        <SettingsRow
          label={<span className="text-kumo-danger">The last check failed</span>}
          help={
            <>
              <span className="break-words text-kumo-default">{s.last_error}</span>
              <span className="mt-1 block">PodKit keeps using the copy it has and tries again {next(s.next_check_at)}.</span>
            </>
          }
        >
          <RowValue>
            <When iso={s.last_error_at} />
          </RowValue>
        </SettingsRow>
      )}
      <SettingsRow label="Last checked" help={`PodKit checks GitHub once a day. Next check ${next(s.next_check_at)}.`}>
        <RowValue>{s.checked_at ? <When iso={s.checked_at} /> : 'Not yet'}</RowValue>
      </SettingsRow>
      <SettingsRow
        label="In use"
        help={s.in_use === 'downloaded' ? 'When PodKit last received a new version of this list.' : 'Built into this version of PodKit, until the first check succeeds.'}
      >
        <RowValue>
          {s.in_use === 'downloaded' ? (
            <span title={fullDate(s.updated_at)}>Downloaded {ago(s.updated_at).toLowerCase()}</span>
          ) : (
            `Built-in copy${s.builtin.date ? ` from ${formatDate(s.builtin.date)}` : ''}`
          )}
        </RowValue>
      </SettingsRow>
      {s.upstream_date && (
        <SettingsRow label="Last edited on GitHub">
          <RowValue>
            <When iso={s.upstream_date} />
            {commitUrl && (
              <>
                {' · '}
                <a href={commitUrl} target="_blank" rel="noreferrer" className="font-mono text-sm text-kumo-link hover:underline">
                  {s.upstream_sha!.slice(0, 7)}
                </a>
              </>
            )}
          </RowValue>
        </SettingsRow>
      )}
      <SettingsRow label="Entries" stacked>
        <span className="text-base text-kumo-default tabular-nums">{countsText(s.counts)}</span>
      </SettingsRow>
      {s.in_use === 'downloaded' && s.changes && Object.keys(s.changes).length > 0 && (
        <SettingsRow label="Latest version" stacked>
          <ChangeSummary changes={s.changes} />
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}

function PreviewResult({ p }: { p: Preview }) {
  if (!p.rows_changed) return <p className="text-base text-kumo-default">Nothing would change: every past download already matches the current lists.</p>;
  return (
    <div className="flex flex-col gap-4 text-base text-kumo-default">
      {p.new_bots.downloads > 0 && (
        <div>
          <p className="font-medium text-kumo-strong">
            {plural(p.new_bots.downloads, 'counted download')} would stop counting ({pct(p.new_bots.downloads, p.counted_downloads)} of {formatNumber(p.counted_downloads)}).
          </p>
          <ul className="mt-1 flex flex-col gap-0.5 text-sm">
            {p.new_bots.top.map((b) => (
              <li key={b.name} className="flex justify-between gap-4">
                <span className="min-w-0 truncate">{b.name}</span>
                <span className="tabular-nums text-kumo-subtle">{formatNumber(b.downloads)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {p.platform_moves.length > 0 && (
        <div>
          <p className="font-medium text-kumo-strong">
            {plural(
              p.platform_moves.reduce((n, m) => n + m.downloads, 0),
              'download',
            )}{' '}
            would move to a different app.
          </p>
          <ul className="mt-1 flex flex-col gap-0.5 text-sm">
            {p.platform_moves.map((m) => (
              <li key={`${m.from}-${m.to}`} className="flex justify-between gap-4">
                <span className="min-w-0 truncate">
                  {m.from} to {m.to}
                </span>
                <span className="tabular-nums text-kumo-subtle">{formatNumber(m.downloads)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {p.no_longer_bots.rows > 0 && (
        <p>
          {plural(p.no_longer_bots.rows, 'request')} from the last 30 days that were treated as bots would be counted again (once per episode, listener and day).
        </p>
      )}
      <p className="text-sm text-kumo-subtle">
        {plural(p.rows_changed, 'stored request')} from {plural(p.user_agents_changed, 'app or bot', 'apps and bots')} would be updated.
      </p>
    </div>
  );
}

export default function AppsAndBots() {
  const { data, error, loading, reload, setData } = useApi<DetectionView>('/api/stats/detection');
  const [checking, setChecking] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [confirmEl, confirm] = useConfirm();
  // Everyone with stats access can see this page; checking and re-checking are for admins.
  const admin = can(useSession().session.user, 'admin');

  const onJobDone = useCallback(
    (job: JobStatus) => {
      setJobId(null);
      setPreview(null);
      if (job.status === 'done') {
        const r = job.result as { rows_changed?: number } | null;
        notify.success('Past downloads re-checked', `${formatNumber(r?.rows_changed ?? 0)} stored requests were updated.`);
      }
      void reload();
    },
    [reload],
  );

  if (loading && !data) return <Loading />;
  if (error || !data) return <ErrorState error={error} retry={reload} />;

  const runningJob = jobId ?? (data.job && (data.job.status === 'queued' || data.job.status === 'running') ? data.job.id : null);
  const failing = data.lists.filter((s) => s.last_error_at && (!s.checked_at || Date.parse(s.last_error_at) > Date.parse(s.checked_at)));
  const builtIn = data.lists.every((s) => s.in_use === 'built-in');
  const tone: Tone = failing.length ? 'error' : builtIn ? 'paused' : 'on';
  const title = failing.length
    ? `${failing.map((s) => s.label).join(' and ')} couldn't be updated`
    : builtIn
      ? 'Using the built-in lists'
      : 'App and bot lists are up to date';
  const sum = (k: string) => data.lists.reduce((n, s) => n + (s.counts[k] ?? 0), 0);
  const lastChecked = data.lists.map((s) => s.checked_at).filter(Boolean).sort().at(0) ?? null;
  const u = data.unrecognised;

  const check = async () => {
    setChecking(true);
    try {
      const r = await api.post<DetectionView & { results: { source: string; status: string; error?: string }[] }>('/api/stats/detection/check');
      setData(r);
      const failed = r.results.filter((x) => x.status === 'failed');
      if (failed.length) notify.error(new Error(failed.map((f) => f.error).join(' ')), "Couldn't update a list");
      else if (r.results.some((x) => x.status === 'updated')) notify.success('Lists updated', 'New downloads use them straight away.');
      else notify.success('Lists are up to date', 'Nothing has changed on GitHub since the last check.');
    } catch (e) {
      notify.error(e, "Couldn't check for updates");
    } finally {
      setChecking(false);
    }
  };

  const runPreview = async () => {
    setPreviewing(true);
    try {
      setPreview(await api.post<Preview>('/api/stats/detection/preview'));
    } catch (e) {
      notify.error(e, "Couldn't preview the changes");
    } finally {
      setPreviewing(false);
    }
  };

  const apply = async () => {
    if (!preview) return;
    const ok = await confirm({
      title: 'Re-check past downloads?',
      description: (
        <>
          {formatNumber(preview.rows_changed)} stored requests get the app, device and bot details the current lists give them, so past totals change
          {preview.new_bots.downloads > 0 && <> ({formatNumber(preview.new_bots.downloads)} counted downloads stop counting)</>}. There's no automatic
          undo. To keep a way back, make a{' '}
          <Link href="/admin/backup" className="text-kumo-link hover:underline">
            backup
          </Link>{' '}
          first.
        </>
      ),
      confirmLabel: 'Re-check downloads',
      cancelLabel: 'Not now',
    });
    if (!ok) return;
    try {
      const r = await api.post<{ job_id: string }>('/api/stats/detection/reclassify', { confirm: true });
      setJobId(r.job_id);
    } catch (e) {
      notify.error(e, "Couldn't start the re-check");
    }
  };

  return (
    <SettingsPage
      header={
        <PageHeader
          title="Apps and bots"
          description="How PodKit recognises podcast apps and keeps bots out of your download counts."
          actions={
            admin && (
              <Button variant="secondary" loading={checking} onClick={check}>
                Check for updates
              </Button>
            )
          }
        />
      }
    >
      {confirmEl}

      <StatusPanel
        tone={tone}
        title={title}
        detail={
          failing.length
            ? 'PodKit keeps using the lists it has and tries again later. The details are below.'
            : builtIn
              ? "PodKit hasn't downloaded the lists from GitHub yet. It checks once a day."
              : 'PodKit downloads the latest lists from GitHub once a day and uses them for every new download.'
        }
        facts={[
          { label: 'Checked', value: lastChecked ? <When iso={lastChecked} /> : 'Not yet' },
          { label: 'Apps recognised', value: formatNumber(sum('apps')) },
          { label: 'Bots recognised', value: formatNumber(sum('bots')) },
          { label: 'Counted as Other', value: pct(u.downloads, u.counted) },
        ]}
      />

      {data.lists.map((s) => (
        <ListGroup key={s.source} s={s} />
      ))}

      <SettingsGroup
        title="Past downloads"
        description="Each download is classified when it happens. When the lists change, re-check older downloads so your history follows the same rules."
      >
        <SettingsRow
          label="Last re-checked"
          help={
            data.reclassified
              ? `${plural(data.reclassified.rows_changed, 'stored request')} updated.${data.needs_reclassify ? ' The lists have changed since then.' : ' The lists haven’t changed since then.'}`
              : 'Past downloads still use the lists they were recorded with.'
          }
        >
          <RowValue>{data.reclassified ? <When iso={data.reclassified.at} /> : 'Never'}</RowValue>
        </SettingsRow>
        {runningJob ? (
          <div className="px-5 py-4 sm:px-6">
            <JobProgress jobId={runningJob} label="Re-checking past downloads" onDone={onJobDone} />
          </div>
        ) : !admin ? null : (
          <>
            {preview && (
              <div className="px-5 py-4 sm:px-6">
                <PreviewResult p={preview} />
              </div>
            )}
            <div className="flex flex-wrap items-center justify-end gap-3 px-5 py-3.5 sm:px-6">
              <span className="mr-auto text-sm text-kumo-subtle">{preview ? 'Nothing changes until you re-check.' : 'See what would change first. Nothing is changed yet.'}</span>
              <Button variant={preview ? 'secondary' : 'primary'} loading={previewing} onClick={runPreview}>
                {preview ? 'Preview again' : 'Preview changes'}
              </Button>
              {preview && preview.rows_changed > 0 && (
                <Button variant="primary" onClick={apply}>
                  Re-check downloads…
                </Button>
              )}
            </div>
          </>
        )}
      </SettingsGroup>

      <SettingsGroup
        title="Not recognised yet"
        description={`User agents behind the most downloads counted as Other since ${formatDate(u.since)}. Other is ${formatNumber(u.downloads)} of ${formatNumber(u.counted)} downloads (${pct(u.downloads, u.counted)}).`}
        footer={
          <span>
            If one is a podcast app or a bot, add it to{' '}
            <a href="https://github.com/opawg/user-agents-v2" target="_blank" rel="noreferrer" className="text-kumo-link hover:underline">
              OPAWG's lists
            </a>{' '}
            or{' '}
            <a href="https://github.com/Zesty0wl/podkit/blob/main/lists/agents.json" target="_blank" rel="noreferrer" className="text-kumo-link hover:underline">
              PodKit's
            </a>
            . PodKit picks the change up within a day.
          </span>
        }
      >
        {u.top.length ? (
          u.top.map((r) => (
            <div key={r.user_agent} className="flex items-start justify-between gap-4 px-5 py-3 sm:px-6">
              <code className="min-w-0 font-mono text-sm break-all text-kumo-default">{r.user_agent}</code>
              <span className="shrink-0 text-base text-kumo-default tabular-nums">{formatNumber(r.downloads)}</span>
            </div>
          ))
        ) : (
          <div className="px-5 py-6 text-center text-base text-kumo-subtle sm:px-6">Every counted download in the last 30 days came from an app PodKit recognises.</div>
        )}
      </SettingsGroup>
    </SettingsPage>
  );
}
