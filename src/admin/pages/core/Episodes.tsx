/** Episode list: artwork, title, numbering, date and downloads, with status filters and search. */
import { useEffect, useRef, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { InputGroup } from '@cloudflare/kumo/components/input-group';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { Pagination } from '@cloudflare/kumo/components/pagination';
import { Empty } from '@cloudflare/kumo/components/empty';
import { SearchIcon, XIcon } from '../../components/icons';
import { useApi } from '../../lib/hooks';
import { Link, navigate, setSearchParams, useSearchParams } from '../../lib/router';
import { can, useSession } from '../../lib/session';
import { StatusBadge, type EpisodeStatus } from '../../components/StatusBadge';
import { formatDate, formatDateTime, formatDuration, formatNumber } from '../../components/format';
import { ErrorState, Loading, NativeSelect, PageHeader } from '../../components/ui';

interface Row {
  id: number;
  title: string;
  slug: string;
  status: EpisodeStatus;
  is_live: boolean;
  published_at: string | null;
  updated_at?: string;
  episode_number: number | null;
  season_number: number | null;
  episode_type: 'full' | 'trailer' | 'bonus';
  duration_seconds: number;
  has_audio: boolean;
  has_transcript: boolean;
  artwork_url: string | null;
  artwork_thumb_url: string | null;
  downloads: number;
  excerpt?: string;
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

const rtf = new Intl.RelativeTimeFormat('en-GB', { numeric: 'auto' });

/** "2 days ago" / "in 3 days" within a fortnight, otherwise "19 Oct 2026". */
function when(iso: string | null, timeZone: string): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = (t - Date.now()) / 1000;
  const abs = Math.abs(s);
  if (abs < 60) return 'just now';
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  if (abs < 86400 * 14) return rtf.format(Math.round(s / 86400), 'day');
  return formatDate(iso, timeZone);
}

function Thumb({ row }: { row: Row }) {
  const [src, setSrc] = useState(row.artwork_thumb_url ?? row.artwork_url);
  if (!src) return <span className="size-12 shrink-0 rounded-lg bg-kumo-tint ring ring-kumo-hairline sm:size-14" aria-hidden />;
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      className="size-12 shrink-0 rounded-lg bg-kumo-tint object-cover ring ring-kumo-hairline sm:size-14"
      onError={() => setSrc(src === row.artwork_url ? null : row.artwork_url)}
    />
  );
}

/** "Season 2026 · Episode 23 · Bonus · 1:20:02" */
function metaLine(e: Row): string {
  const parts: string[] = [];
  if (e.season_number !== null) parts.push(`Season ${e.season_number}`);
  if (e.episode_number !== null) parts.push(`Episode ${e.episode_number}`);
  if (e.episode_type !== 'full') parts.push(e.episode_type === 'bonus' ? 'Bonus' : 'Trailer');
  if (e.duration_seconds > 0) parts.push(formatDuration(e.duration_seconds));
  return parts.join(' · ');
}

function EpisodeRow({ e, timezone }: { e: Row; timezone: string }) {
  const published = e.is_live && e.status !== 'archived';
  const scheduled = e.status === 'scheduled' && !e.is_live;
  const date = published || scheduled ? e.published_at : (e.updated_at ?? null);
  const dateLabel = scheduled ? `Goes live ${when(date, timezone)}` : published ? when(date, timezone) : date ? `Edited ${when(date, timezone)}` : '';
  const meta = metaLine(e);
  return (
    <li className="group relative flex items-center gap-4 px-4 py-3 transition-colors hover:bg-kumo-tint sm:px-5">
      <Thumb row={e} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <Link
            href={`/admin/episodes/${e.id}`}
            className="truncate font-medium text-kumo-strong after:absolute after:inset-0 after:content-[''] focus-visible:outline-none group-hover:underline"
          >
            {e.title}
          </Link>
          {!published && (
            <span className="shrink-0">
              <StatusBadge status={e.status} isLive={e.is_live} />
            </span>
          )}
        </div>
        <p className="truncate text-sm text-kumo-subtle">
          {meta}
          {!e.has_audio && (
            <>
              {meta && ' · '}
              <span className="text-kumo-warning">No audio yet</span>
            </>
          )}
        </p>
        {e.excerpt && <p className="line-clamp-2 hidden text-sm leading-relaxed text-kumo-subtle md:block">{e.excerpt}</p>}
        {dateLabel && (
          <p className="text-xs text-kumo-subtle sm:hidden" title={formatDateTime(date, timezone)}>
            {dateLabel}
          </p>
        )}
      </div>
      <div className="hidden w-36 shrink-0 text-right text-sm text-kumo-subtle sm:block" title={date ? formatDateTime(date, timezone) : undefined}>
        {dateLabel}
      </div>
      <div className="w-20 shrink-0 text-right sm:w-24">
        {published ? (
          <Link
            href={`/admin/stats/episodes/${encodeURIComponent(e.slug)}`}
            className="relative z-10 inline-flex flex-col items-end rounded-md px-1 hover:underline focus-visible:outline-2 focus-visible:outline-kumo-focus"
            title="Open the episode's stats"
          >
            <span className="font-medium text-kumo-strong tabular-nums">{formatNumber(e.downloads)}</span>
            <span className="text-xs text-kumo-subtle">downloads</span>
          </Link>
        ) : (
          <span className="text-sm text-kumo-subtle" aria-label="No downloads">
            –
          </span>
        )}
      </div>
    </li>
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
  const search = useRef<HTMLInputElement>(null);

  // Debounce the search box into the URL.
  useEffect(() => {
    const t = setTimeout(() => {
      if ((sp.get('q') ?? '') !== q) setSearchParams({ q: q || null, page: null });
    }, 250);
    return () => clearTimeout(t);
  }, [q, sp]);

  // "/" jumps to the search box, as on GitHub.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      e.preventDefault();
      search.current?.focus();
    };
    addEventListener('keydown', h);
    return () => removeEventListener('keydown', h);
  }, []);

  const qs = new URLSearchParams();
  if (sp.get('q')) qs.set('q', sp.get('q')!);
  if (status) qs.set('status', status);
  if (season) qs.set('season', season);
  qs.set('sort', sort);
  qs.set('page', String(page));
  const { data, error, loading, reload } = useApi<ListResponse>(`/api/episodes?${qs}`);
  const editor = can(session.user, 'editor');
  const c = data?.counts;
  const filtered = !!(sp.get('q') || status || season);

  const summary = c
    ? [
        `${formatNumber(c.published)} published`,
        c.scheduled ? `${formatNumber(c.scheduled)} scheduled` : '',
        c.draft ? `${formatNumber(c.draft)} draft${c.draft === 1 ? '' : 's'}` : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : undefined;

  const tab = (value: string, label: string, n: number | undefined) => ({
    value,
    label: (
      <span className="whitespace-nowrap">
        {label}
        {n !== undefined && <span className="ml-1.5 text-kumo-subtle tabular-nums">{formatNumber(n)}</span>}
      </span>
    ),
  });

  return (
    <>
      <PageHeader
        title="Episodes"
        description={summary}
        actions={
          editor && (
            <Button variant="primary" size="lg" onClick={() => navigate('/admin/episodes/new')}>
              New episode
            </Button>
          )
        }
      />

      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="-mx-1 overflow-x-auto px-1 py-0.5">
          <Tabs
            variant="segmented"
            value={status || 'all'}
            onValueChange={(v) => setSearchParams({ status: v === 'all' ? null : v, page: null })}
            tabs={[
              tab('all', 'All', c?.all),
              tab('published', 'Published', c?.published),
              ...(c?.scheduled || status === 'scheduled' ? [tab('scheduled', 'Scheduled', c?.scheduled)] : []),
              tab('draft', 'Drafts', c?.draft),
              ...(c?.archived || status === 'archived' ? [tab('archived', 'Archived', c?.archived)] : []),
            ]}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup className="w-full sm:w-72">
            <InputGroup.Addon>
              <SearchIcon size={16} className="text-kumo-subtle" />
            </InputGroup.Addon>
            <InputGroup.Input
              ref={search}
              type="text"
              enterKeyHint="search"
              aria-label="Search episodes"
              placeholder="Search by title or number"
              value={q}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setQ(e.target.value)}
              onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
                if (e.key === 'Escape') setQ('');
              }}
            />
            {q && (
              <InputGroup.Button variant="ghost" shape="square" aria-label="Clear search" icon={<XIcon size={16} />} onClick={() => setQ('')} />
            )}
          </InputGroup>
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
        <div className="rounded-xl bg-kumo-base py-12 ring ring-kumo-line">
          <Empty
            title={filtered ? 'No matching episodes' : 'No episodes yet'}
            description={
              filtered
                ? 'Nothing matches this search or filter. Try another word, or show all episodes.'
                : 'Your episodes will be listed here. Start one with a title; it stays a draft until you publish it.'
            }
            contents={
              filtered ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setQ('');
                    setSearchParams({ q: null, status: null, season: null, page: null });
                  }}
                >
                  Show all episodes
                </Button>
              ) : editor ? (
                <Button variant="primary" onClick={() => navigate('/admin/episodes/new')}>
                  New episode
                </Button>
              ) : undefined
            }
          />
        </div>
      )}
      {data && data.episodes.length > 0 && (
        <ul
          aria-label="Episodes"
          aria-busy={loading}
          className={`divide-y divide-kumo-line overflow-hidden rounded-xl bg-kumo-base ring ring-kumo-line transition-opacity ${loading ? 'opacity-60' : ''}`}
        >
          {data.episodes.map((e) => (
            <EpisodeRow key={e.id} e={e} timezone={data.timezone} />
          ))}
        </ul>
      )}
      {data && data.total > data.per_page && (
        <div className="mt-4">
          <Pagination page={data.page} perPage={data.per_page} totalCount={data.total} setPage={(p) => setSearchParams({ page: p === 1 ? null : String(p) })} />
        </div>
      )}
    </>
  );
}
