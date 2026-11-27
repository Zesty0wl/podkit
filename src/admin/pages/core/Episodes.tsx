import { useEffect, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { Pagination } from '@cloudflare/kumo/components/pagination';
import { Empty } from '@cloudflare/kumo/components/empty';
import { ClosedCaptioning, Microphone, Plus, SpeakerSlash } from '@phosphor-icons/react';
import { useApi } from '../../lib/hooks';
import { Link, navigate, setSearchParams, useSearchParams } from '../../lib/router';
import { can, useSession } from '../../lib/session';
import { StatusBadge, type EpisodeStatus } from '../../components/StatusBadge';
import { formatDate, formatDuration, formatNumber } from '../../components/format';
import { ErrorState, Loading, NativeSelect, PageHeader } from '../../components/ui';

interface Row {
  id: number;
  title: string;
  slug: string;
  status: EpisodeStatus;
  is_live: boolean;
  published_at: string | null;
  episode_number: number | null;
  season_number: number | null;
  episode_type: 'full' | 'trailer' | 'bonus';
  duration_seconds: number;
  has_audio: boolean;
  has_transcript: boolean;
  artwork_url: string | null;
  artwork_thumb_url: string | null;
  downloads: number;
}

interface ListResponse {
  episodes: Row[];
  total: number;
  page: number;
  per_page: number;
  counts: { all: number; draft: number; scheduled: number; published: number; archived: number };
  seasons: number[];
  timezone: string;
}

function Thumb({ row }: { row: Row }) {
  const [src, setSrc] = useState(row.artwork_thumb_url);
  if (!src) {
    return (
      <span className="flex size-10 items-center justify-center rounded-md bg-kumo-tint" aria-hidden>
        <Microphone size={16} />
      </span>
    );
  }
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      className="size-10 rounded-md border border-kumo-line object-cover"
      onError={() => setSrc(src === row.artwork_url ? null : row.artwork_url)}
    />
  );
}

export default function Episodes() {
  const { session } = useSession();
  const sp = useSearchParams();
  const status = sp.get('status') ?? '';
  const season = sp.get('season') ?? '';
  const sort = sp.get('sort') ?? 'newest';
  const page = Number(sp.get('page') ?? 1) || 1;
  const [q, setQ] = useState(sp.get('q') ?? '');

  // Debounce the search box into the URL.
  useEffect(() => {
    const t = setTimeout(() => {
      if ((sp.get('q') ?? '') !== q) setSearchParams({ q, page: null });
    }, 300);
    return () => clearTimeout(t);
  }, [q, sp]);

  const qs = new URLSearchParams();
  if (sp.get('q')) qs.set('q', sp.get('q')!);
  if (status) qs.set('status', status);
  if (season) qs.set('season', season);
  qs.set('sort', sort);
  qs.set('page', String(page));
  const { data, error, loading, reload } = useApi<ListResponse>(`/api/episodes?${qs}`);
  const editor = can(session.user, 'editor');
  const c = data?.counts;

  return (
    <>
      <PageHeader
        title="Episodes"
        description={c ? `${formatNumber(c.all)} episode${c.all === 1 ? '' : 's'} · ${formatNumber(c.published)} published` : undefined}
        actions={
          editor && (
            <Button variant="primary" icon={Plus} onClick={() => navigate('/admin/episodes/new')}>
              New episode
            </Button>
          )
        }
      />

      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="overflow-x-auto">
          <Tabs
            variant="segmented"
            value={status || 'all'}
            onValueChange={(v) => setSearchParams({ status: v === 'all' ? null : v, page: null })}
            tabs={[
              { value: 'all', label: `All${c ? ` ${c.all}` : ''}` },
              { value: 'published', label: `Published${c ? ` ${c.published}` : ''}` },
              { value: 'scheduled', label: `Scheduled${c ? ` ${c.scheduled}` : ''}` },
              { value: 'draft', label: `Drafts${c ? ` ${c.draft}` : ''}` },
              { value: 'archived', label: `Archived${c ? ` ${c.archived}` : ''}` },
            ]}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-full sm:w-64">
            <Input aria-label="Search episodes" placeholder="Search titles or numbers" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          {!!data?.seasons.length && (
            <NativeSelect
              label="Season"
              value={season}
              onChange={(v) => setSearchParams({ season: v || null, page: null })}
              options={[{ value: '', label: 'All seasons' }, ...data.seasons.map((s) => ({ value: String(s), label: `Season ${s}` }))]}
            />
          )}
          <NativeSelect
            label="Sort"
            value={sort}
            onChange={(v) => setSearchParams({ sort: v === 'newest' ? null : v, page: null })}
            options={[
              { value: 'newest', label: 'Newest first' },
              { value: 'oldest', label: 'Oldest first' },
              { value: 'number', label: 'By number' },
              { value: 'title', label: 'By title' },
              { value: 'updated', label: 'Recently edited' },
            ]}
          />
        </div>
      </div>

      {error && <ErrorState error={error} retry={reload} />}
      {!data && loading && <Loading />}
      {data && data.episodes.length === 0 && (
        <div className="rounded-xl border border-kumo-line bg-kumo-base py-10">
          <Empty
            icon={<Microphone size={40} />}
            title={sp.get('q') || status || season ? 'No matching episodes' : 'No episodes yet'}
            description={sp.get('q') || status || season ? 'Try a different search or filter.' : 'Create your first episode to get started.'}
            contents={
              editor && !sp.get('q') && !status ? (
                <Button variant="primary" icon={Plus} onClick={() => navigate('/admin/episodes/new')}>
                  New episode
                </Button>
              ) : undefined
            }
          />
        </div>
      )}
      {data && data.episodes.length > 0 && (
        <div className={`overflow-x-auto rounded-xl border border-kumo-line bg-kumo-base ${loading ? 'opacity-70' : ''}`}>
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>Episode</Table.Head>
                <Table.Head>Status</Table.Head>
                <Table.Head>Date</Table.Head>
                <Table.Head className="text-right">Length</Table.Head>
                <Table.Head className="text-right">Downloads</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {data.episodes.map((e) => (
                <Table.Row key={e.id}>
                  <Table.Cell>
                    <div className="flex min-w-64 items-center gap-3">
                      <Thumb row={e} />
                      <div className="min-w-0">
                        <Link href={`/admin/episodes/${e.id}`} className="block truncate font-medium text-kumo-default hover:underline">
                          {e.title}
                        </Link>
                        <div className="flex items-center gap-2 text-xs text-kumo-subtle">
                          {e.season_number !== null && <span>S{e.season_number}</span>}
                          {e.episode_number !== null && <span>E{e.episode_number}</span>}
                          {e.episode_type !== 'full' && <span className="capitalize">{e.episode_type}</span>}
                          {!e.has_audio && (
                            <span className="flex items-center gap-1 text-kumo-warning">
                              <SpeakerSlash size={12} aria-hidden /> No audio
                            </span>
                          )}
                          {e.has_transcript && <ClosedCaptioning size={14} aria-label="Has transcript" />}
                        </div>
                      </div>
                    </div>
                  </Table.Cell>
                  <Table.Cell>
                    <StatusBadge status={e.status} isLive={e.is_live} />
                  </Table.Cell>
                  <Table.Cell className="whitespace-nowrap text-sm text-kumo-subtle">{formatDate(e.published_at, data.timezone)}</Table.Cell>
                  <Table.Cell className="text-right text-sm tabular-nums text-kumo-subtle">{formatDuration(e.duration_seconds)}</Table.Cell>
                  <Table.Cell className="text-right tabular-nums">
                    {e.is_live ? (
                      <Link href={`/admin/stats/episodes/${encodeURIComponent(e.slug)}`} className="hover:underline">
                        {formatNumber(e.downloads)}
                      </Link>
                    ) : (
                      '–'
                    )}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
        </div>
      )}
      {data && data.total > data.per_page && (
        <div className="mt-4">
          <Pagination page={data.page} perPage={data.per_page} totalCount={data.total} setPage={(p) => setSearchParams({ page: p === 1 ? null : String(p) })} />
        </div>
      )}
    </>
  );
}
