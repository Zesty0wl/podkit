/** /admin/stats/episodes/:slug: one episode's launch against typical, plus the explorer locked to it. */
import { Badge } from '@cloudflare/kumo/components/badge';
import { PencilSimple } from '@phosphor-icons/react';
import { useApi } from '../../lib/hooks';
import { Link, useParams } from '../../lib/router';
import { ErrorState, Loading, PageHeader } from '../../components/ui';
import { dayLong, Kpi, n } from '../../components/charts';
import type { EpisodeSummaryResponse, RecentListen } from './types';
import { Card, LinkButton, mediaThumb, SectionTitle } from './parts/common';
import { EpisodesTable, LaunchCurves } from './parts/LaunchSection';
import ExplorerView from './ExplorerView';

function rankNote(row: EpisodeSummaryResponse['launch_row'], w: 'day_1' | 'day_7' | 'day_30' | 'total') {
  if (!row) return undefined;
  const r = row[`rank_${w}`];
  return r ? `#${r} of ${row[`of_${w}`]}` : 'too early';
}

function RecentForEpisode({ slug }: { slug: string }) {
  const { data } = useApi<{ listens: RecentListen[] }>(`/api/stats/recent?episode=${encodeURIComponent(slug)}&limit=10`);
  if (!data?.listens.length) return null;
  return (
    <Card title="Latest requests" sub="Most recent first" tools={<Link href={`/admin/stats/downloads?episode=${encodeURIComponent(slug)}`} className="text-xs text-kumo-link hover:underline">Full log →</Link>}>
      <ul className="divide-y divide-kumo-line/60 text-sm">
        {data.listens.map((l, i) => (
          <li key={i} className="flex items-center justify-between gap-3 py-1.5">
            <span className="min-w-0 truncate">
              {l.country_flag !== '🌍' && <span aria-hidden="true">{l.country_flag} </span>}
              {l.platform}
              <span className="text-kumo-subtle"> · {l.city || l.country}</span>
            </span>
            <span className="shrink-0 text-xs text-kumo-subtle">{new Date(l.timestamp).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export default function EpisodeStats() {
  const { slug } = useParams<{ slug: string }>();
  const { data, error, reload } = useApi<EpisodeSummaryResponse>(`/api/stats/episodes/${encodeURIComponent(slug)}`);
  if (error && !data) return <ErrorState error={error} retry={reload} />;
  if (!data) return <Loading />;
  const ep = data.episode;
  const row = data.launch_row;
  const art = mediaThumb(ep.artwork_key);
  return (
    <div>
      <PageHeader
        back={<Link href="/admin/stats#episodes" className="text-kumo-link hover:underline">← Analytics</Link>}
        title={
          <span className="flex items-center gap-3">
            {art && <img src={art} alt="" className="size-10 shrink-0 rounded-md object-cover" onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')} />}
            <span className="truncate">{ep.title}</span>
          </span>
        }
        description={
          <>
            {ep.published_at ? `Released ${dayLong(ep.published_at.slice(0, 10))}` : 'Not released'}
            {!ep.live && <> · <Badge variant="neutral">{ep.status}</Badge></>}
          </>
        }
        actions={
          <LinkButton href={`/admin/episodes/${ep.id}`} icon={<PencilSimple size={16} />}>
            Edit episode
          </LinkButton>
        }
      />

      <div className="mb-4 grid grid-cols-2 gap-4 rounded-xl border border-kumo-line bg-kumo-base p-4 sm:grid-cols-3 sm:p-5 lg:grid-cols-6">
        <Kpi label="First 24 hours" value={n(row?.day_1)} note={rankNote(row, 'day_1')} />
        <Kpi label="First 7 days" value={n(row?.day_7)} note={rankNote(row, 'day_7')} />
        <Kpi label="First 30 days" value={n(row?.day_30)} note={rankNote(row, 'day_30')} />
        <Kpi label="Total" value={n(row?.total)} note={rankNote(row, 'total')} />
        <Kpi label="Last 7 days" value={n(row?.last_7_days)} />
        <Kpi label="YouTube views" value={n(row?.youtube ?? 0)} note={data.youtube_videos.length ? `${data.youtube_videos.length} video${data.youtube_videos.length === 1 ? '' : 's'}` : 'no linked video'} />
      </div>

      {ep.live && (
        <div className="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="min-w-0 lg:col-span-2">
            <LaunchCurves
              episodeIds={[ep.id]}
              filterQuery=""
              compare="previous"
              title="Launch against typical"
              initialView={data.comparison?.unit === 'day' ? 'quarter' : 'week'}
            />
          </div>
          <div className="space-y-4">
            {data.comparison?.status && (
              <Card title="So far">
                <p className="text-sm text-kumo-default">
                  After {data.comparison.status.at} {data.comparison.unit === 'hour' ? 'hours' : 'days'}: <b>{n(data.comparison.status.value)}</b> downloads, against a typical{' '}
                  <b>{n(data.comparison.status.typical)}</b>
                  {data.comparison.status.vs_typical_percent !== null && (
                    <span className={data.comparison.status.vs_typical_percent >= 0 ? 'text-kumo-success' : 'text-kumo-danger'}>
                      {' '}
                      ({data.comparison.status.vs_typical_percent > 0 ? '+' : ''}
                      {data.comparison.status.vs_typical_percent}%)
                    </span>
                  )}
                  .{data.comparison.status.above_p75 && ' Top quarter of recent releases.'}
                  {data.comparison.status.below_p25 && ' Bottom quarter of recent releases.'}
                </p>
              </Card>
            )}
            {data.youtube_videos.length > 0 && (
              <Card title="YouTube">
                <ul className="space-y-1 text-sm">
                  {data.youtube_videos.map((v) => (
                    <li key={v.video_id} className="flex justify-between gap-2">
                      <a href={`https://www.youtube.com/watch?v=${encodeURIComponent(v.video_id)}`} target="_blank" rel="noopener noreferrer" className="truncate text-kumo-link hover:underline">
                        {v.title || v.video_id}
                      </a>
                      <span className="shrink-0 tabular-nums">{n(v.views)}</span>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
            <RecentForEpisode slug={ep.slug} />
          </div>
        </div>
      )}

      {data.neighbours.length > 1 && (
        <Card pad={false} title="Releases around this one" className="mb-4">
          <EpisodesTable rows={data.neighbours} highlight={ep.id} />
        </Card>
      )}

      <SectionTitle>Downloads of this episode</SectionTitle>
      <ExplorerView locked={{ id: ep.id, slug: ep.slug, title: ep.title, published_at: ep.published_at }} />
    </div>
  );
}
