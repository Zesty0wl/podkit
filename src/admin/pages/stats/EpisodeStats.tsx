/** /admin/stats/episodes/:slug: one episode's launch against typical, plus the explorer locked to it. */
import { Badge } from '@cloudflare/kumo/components/badge';
import { ChevronLeftIcon } from '@primer/octicons-react';
import { LinkExternalIcon } from '../../components/icons';
import { useApi } from '../../lib/hooks';
import { Link, useParams } from '../../lib/router';
import { ErrorState, Loading } from '../../components/ui';
import { ago, dayLong, Kpi, n } from '../../components/charts';
import type { EpisodeSummaryResponse, RecentListen } from './types';
import { Artwork, Card, LinkButton, mediaThumb, place, SectionTitle, Subhead, ToolLink } from './parts/common';
import { EpisodesTable, LaunchCurves } from './parts/LaunchSection';
import ExplorerView from './ExplorerView';

function rankNote(row: EpisodeSummaryResponse['launch_row'], w: 'day_1' | 'day_7' | 'day_30' | 'total') {
  if (!row) return undefined;
  const r = row[`rank_${w}`];
  return r ? `#${r} of ${row[`of_${w}`]}` : 'Too early';
}

function RecentForEpisode({ slug }: { slug: string }) {
  const { data } = useApi<{ listens: RecentListen[] }>(`/api/stats/recent?episode=${encodeURIComponent(slug)}&limit=8`);
  if (!data) return <Loading />;
  if (!data.listens.length) return <p className="text-sm text-kumo-subtle">No requests yet.</p>;
  return (
    <ul className="-my-2.5 divide-y divide-kumo-line">
      {data.listens.map((l, i) => (
        <li key={i} className="flex items-baseline justify-between gap-3 py-2.5 text-sm">
          <span className="min-w-0 truncate" title={l.user_agent}>
            <span className="text-kumo-default">{l.platform}</span>
            <span className="text-kumo-subtle"> · {place(l.city, l.country, l.country_code)}</span>
          </span>
          <span className="shrink-0 text-kumo-subtle tabular-nums" title={new Date(l.timestamp).toLocaleString('en-GB')}>
            {ago(l.timestamp)}
          </span>
        </li>
      ))}
    </ul>
  );
}

export default function EpisodeStats() {
  const { slug } = useParams<{ slug: string }>();
  const { data, error, reload } = useApi<EpisodeSummaryResponse>(`/api/stats/episodes/${encodeURIComponent(slug)}`);
  if (error && !data) return <ErrorState error={error} retry={reload} />;
  if (!data) return <Loading />;
  const ep = data.episode;
  const row = data.launch_row;
  const status = data.comparison?.status;
  const unitWord = data.comparison?.unit === 'hour' ? 'hours' : 'days';

  const soFar = status ? (
    <p className="mt-5 border-t border-kumo-line pt-5 text-base text-kumo-default">
      After {status.at} {unitWord}: <span className="font-semibold text-kumo-strong tabular-nums">{n(status.value)}</span> downloads, against a typical{' '}
      <span className="font-semibold text-kumo-strong tabular-nums">{n(status.typical)}</span>
      {status.vs_typical_percent !== null && (
        <span className={status.vs_typical_percent >= 0 ? 'text-kumo-success' : 'text-kumo-danger'}>
          {' '}
          ({status.vs_typical_percent > 0 ? '+' : status.vs_typical_percent < 0 ? '−' : ''}
          {Math.abs(status.vs_typical_percent)}%)
        </span>
      )}
      .{status.above_p75 && ' That puts it in the top quarter of recent releases.'}
      {status.below_p25 && ' That puts it in the bottom quarter of recent releases.'}
    </p>
  ) : null;

  return (
    <div className="flex flex-col">
      <header className="mb-8 flex flex-col gap-3">
        <Link href="/admin/stats#episodes" className="inline-flex items-center gap-1 self-start text-sm font-medium text-kumo-link hover:underline">
          <ChevronLeftIcon size={16} aria-hidden="true" />
          Analytics
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-4">
            <Artwork src={mediaThumb(ep.artwork_key)} size="lg" />
            <div className="flex min-w-0 flex-col gap-1">
              <h1 className="truncate text-2xl font-semibold text-kumo-strong sm:text-3xl">{ep.title}</h1>
              <p className="flex flex-wrap items-center gap-2 text-base text-kumo-subtle">
                {ep.published_at ? `Released ${dayLong(ep.published_at.slice(0, 10))}` : 'Not released'}
                {!ep.live && <Badge variant="neutral">{ep.status}</Badge>}
              </p>
            </div>
          </div>
          <LinkButton href={`/admin/episodes/${ep.id}`}>Edit episode</LinkButton>
        </div>
      </header>

      <Card>
        <div className="grid grid-cols-2 gap-x-6 gap-y-6 sm:grid-cols-3 lg:grid-cols-6">
          <Kpi label="First 24 hours" value={n(row?.day_1)} note={rankNote(row, 'day_1')} />
          <Kpi label="First 7 days" value={n(row?.day_7)} note={rankNote(row, 'day_7')} />
          <Kpi label="First 30 days" value={n(row?.day_30)} note={rankNote(row, 'day_30')} />
          <Kpi label="Total" value={n(row?.total)} note={rankNote(row, 'total')} />
          <Kpi label="Last 7 days" value={n(row?.last_7_days)} />
          <Kpi
            label="YouTube views"
            value={n(row?.youtube ?? 0)}
            note={data.youtube_videos.length ? `${data.youtube_videos.length} video${data.youtube_videos.length === 1 ? '' : 's'}` : 'No linked video'}
          />
        </div>
      </Card>

      {ep.live && (
        <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-3">
          <LaunchCurves
            className="lg:col-span-2"
            episodeIds={[ep.id]}
            filterQuery=""
            compare="previous"
            title="Launch against typical"
            initialView={data.comparison?.unit === 'day' ? 'quarter' : 'week'}
            footer={soFar}
          />
          <Card title="Latest requests" tools={<ToolLink href={`/admin/stats/downloads?episode=${encodeURIComponent(ep.slug)}`}>Full log</ToolLink>}>
            <RecentForEpisode slug={ep.slug} />
            {data.youtube_videos.length > 0 && (
              <div className="mt-6 border-t border-kumo-line pt-5">
                <Subhead>On YouTube</Subhead>
                <ul className="-my-2 divide-y divide-kumo-line">
                  {data.youtube_videos.map((v) => (
                    <li key={v.video_id} className="flex items-baseline justify-between gap-3 py-2 text-sm">
                      <a
                        href={`https://www.youtube.com/watch?v=${encodeURIComponent(v.video_id)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-w-0 items-center gap-1 text-kumo-link hover:underline"
                      >
                        <span className="truncate">{v.title || v.video_id}</span>
                        <LinkExternalIcon size={12} className="shrink-0" aria-hidden="true" />
                      </a>
                      <span className="shrink-0 text-kumo-default tabular-nums">{n(v.views)} views</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Card>
        </div>
      )}

      {data.neighbours.length > 1 && (
        <Card pad={false} title="Releases around this one" sub="This episode is highlighted." className="mt-6">
          <EpisodesTable rows={data.neighbours} highlight={ep.id} shading={false} />
        </Card>
      )}

      <SectionTitle sub="Everything below counts this episode only.">All downloads of this episode</SectionTitle>
      <ExplorerView locked={{ id: ep.id, slug: ep.slug, title: ep.title, published_at: ep.published_at }} />
    </div>
  );
}
