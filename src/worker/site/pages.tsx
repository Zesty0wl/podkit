/** Page templates: show page, episode page, embed player and the 404 page. */
import type { Episode, Person } from '../lib/podcast';
import { mediaUrl } from '../lib/podcast';
import { isOn } from '../../shared/theme';
import {
  Artwork, Dock, Document, Icon, People, PersonPills, Platforms, Player, SiteFooter, SiteHeader, TranscriptBlock,
  image, type Head, type PageConfig, type Site,
} from './components';
import type { EpisodeSummary, ListQuery, ListResult, Neighbours } from './data';
import { clip, htmlToText, humanDuration, safeUrl, showDate } from './text';
import { metaDescription } from './seo';
import type { Transcript } from './transcript';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type EpLike = Pick<EpisodeSummary, 'episode_number' | 'season_number' | 'episode_type' | 'explicit'>;

function EpisodeLabel(props: { site: Site; ep: EpLike; accent?: boolean }) {
  const { ep } = props;
  const bits: string[] = [];
  if (isOn(props.site.theme, 'show_numbers') && ep.episode_number) bits.push(`Episode ${ep.episode_number}`);
  if (ep.season_number) bits.push(`Season ${ep.season_number}`);
  return (
    <p class={props.accent ? 'label accent' : 'label'}>
      {bits.join(' · ')}
      {ep.episode_type !== 'full' ? <> {bits.length ? ' ' : ''}<span class="badge">{ep.episode_type === 'trailer' ? 'Trailer' : 'Bonus'}</span></> : null}
      {ep.explicit === true || ep.explicit === 1 ? <> <span class="badge e" title="Explicit">E</span></> : null}
    </p>
  );
}

function EpisodeMeta(props: { site: Site; published: string | null; duration: number; downloads?: { count: number; slug: string } }) {
  const date = showDate(props.published, props.site.podcast.timezone);
  const dur = humanDuration(props.duration);
  return (
    <p class="meta">
      {date ? <time datetime={props.published ?? undefined}>{date}</time> : null}
      {dur ? <span>{dur}</span> : null}
      {props.downloads ? (
        <span>
          <a class="ep-dl" href={`/episode/${encodeURIComponent(props.downloads.slug)}/stats`} rel="nofollow" title="See this episode’s stats">
            {props.downloads.count.toLocaleString('en-GB')} download{props.downloads.count === 1 ? '' : 's'}
          </a>
        </span>
      ) : null}
    </p>
  );
}

function audioPath(ep: { audio_key: string | null }): string | null {
  return mediaUrl('', ep.audio_key);
}

// ---------------------------------------------------------------------------
// Show page
// ---------------------------------------------------------------------------

/** Downloads by episode id, or null when the show doesn't publish them. */
export type DownloadCounts = Record<string, number> | null;

export function EpisodeItems(props: { site: Site; list: ListResult; query: ListQuery; counts: DownloadCounts }) {
  const { site, list, query } = props;
  const pages = Math.max(1, Math.ceil(list.matched / query.perPage));
  const filtered = !!query.q || query.season !== null;
  const qs = (page: number) => {
    const p = new URLSearchParams();
    if (query.q) p.set('q', query.q);
    if (query.season !== null) p.set('season', String(query.season));
    if (page > 1) p.set('page', String(page));
    const s = p.toString();
    return '/podcast' + (s ? `?${s}` : '');
  };
  return (
    <>
      <p class={filtered ? 'status' : 'status vh'} role="status">
        {filtered
          ? `${list.matched} episode${list.matched === 1 ? '' : 's'}${query.q ? ` match “${query.q}”` : ''}${query.season !== null ? ` in season ${query.season}` : ''}`
          : `${list.matched} episodes`}
      </p>
      {list.episodes.length ? (
        <ul class="eps">
          {list.episodes.map((ep) => {
            const img = image(site.origin, ep.artwork_key, ep.artwork_version) ?? site.showArt;
            const src = audioPath(ep);
            const href = `/episode/${encodeURIComponent(ep.slug)}`;
            return (
              <li class="ep">
                <Artwork img={img} alt="" size={site.theme.tokens.list_style === 'cards' ? 280 : 88}
                  sizes={site.theme.tokens.list_style === 'cards' ? '(max-width: 600px) 50vw, 280px' : '88px'} />
                <div class="ep-body">
                  <EpisodeLabel site={site} ep={ep} />
                  <h3><a href={href}>{ep.title}</a></h3>
                  <EpisodeMeta site={site} published={ep.published_at} duration={ep.duration_seconds}
                    downloads={props.counts ? { count: props.counts[ep.id] ?? 0, slug: ep.slug } : undefined} />
                  <p class="ep-ex">{metaDescription(ep.description, '', 200)}</p>
                </div>
                {src ? (
                  <a class="ep-play" href={href} data-src={src} data-title={ep.title} data-key={ep.slug}
                    data-art={img?.thumb} data-duration={String(ep.duration_seconds || 0)} aria-label={`Play ${ep.title}`} aria-pressed="false">
                    <Icon name="play" class="i-play" />
                    <Icon name="pause" class="i-pause" />
                  </a>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p class="empty">{filtered ? 'No episodes match. Try a different word or season.' : 'No episodes yet. Check back soon.'}</p>
      )}
      {pages > 1 ? (
        <nav class="pager" aria-label="Pages">
          {query.page > 1 ? <a class="btn small" rel="prev" href={qs(query.page - 1)}><Icon name="arrowL" />Previous</a> : <span />}
          <span>Page {query.page} of {pages}</span>
          {query.page < pages ? <a class="btn small" rel="next" href={qs(query.page + 1)}>Next<Icon name="arrowR" /></a> : <span />}
        </nav>
      ) : null}
    </>
  );
}

export function ShowPage(props: {
  site: Site;
  head: Head;
  list: ListResult;
  query: ListQuery;
  counts: DownloadCounts;
  aboutHtml: string;
}) {
  const { site, list, query } = props;
  const p = site.podcast;
  const t = site.theme;
  const since = list.firstPublished ? showDate(list.firstPublished, p.timezone).split(' ').pop()! : '';
  const intro = clip(htmlToText(p.description), 420);
  const latest = list.latest;
  const firstPage = query.page === 1 && !query.q && query.season === null;
  const funding = safeUrl(p.funding_url);
  const hosts = p.persons.filter((x: Person) => x?.name);
  const heroArt = (
    <Artwork img={site.showArt} alt={`${p.title} artwork`} size={320} sizes="(max-width: 720px) 64vw, 320px" eager />
  );
  return (
    <Document site={site} head={props.head}>
      <a class="skip" href="#episodes">Skip to episodes</a>
      <SiteHeader site={site} active="show" since={since} />
      <main id="main">
        <section class="hero" aria-labelledby="show-title">
          {t.tokens.hero_style === 'banner' && site.showArt ? <img class="hero-bg" src={site.showArt.thumb} alt="" aria-hidden="true" /> : null}
          <div class="wrap hero-grid">
            {heroArt}
            <div>
              <p class="label accent">Podcast</p>
              <h1 id="show-title">{p.title}</h1>
              <p class="meta">
                {p.author ? <span>{p.author}</span> : null}
                <span>{list.total} episode{list.total === 1 ? '' : 's'}</span>
                {since ? <span>Since {since}</span> : null}
              </p>
              {intro ? <p class="hero-desc">{intro}</p> : null}
              <div class="actions">
                {latest ? (
                  <a class="btn primary" href={`/episode/${encodeURIComponent(latest.slug)}`}>
                    <Icon name="play" />
                    Latest episode
                  </a>
                ) : null}
                <a class="btn" href={site.feedUrl}>
                  <Icon name="rss" />
                  RSS feed
                </a>
                {funding ? (
                  <a class="btn" href={funding} rel="noopener">
                    <Icon name="heart" />
                    {p.funding_text || 'Support the show'}
                  </a>
                ) : null}
              </div>
              {isOn(t, 'show_platforms') ? <Platforms site={site} /> : null}
            </div>
          </div>
        </section>

        {isOn(t, 'show_latest') && firstPage && latest ? (
          <section class="section" aria-labelledby="latest-title">
            <div class="wrap">
              <div class="feature">
                <Artwork img={image(site.origin, latest.artwork_key, latest.artwork_version) ?? site.showArt} alt="" size={200} sizes="200px" />
                <div>
                  <p class="label accent">Latest episode</p>
                  <h2 id="latest-title"><a href={`/episode/${encodeURIComponent(latest.slug)}`}>{latest.title}</a></h2>
                  <EpisodeMeta site={site} published={latest.published_at} duration={latest.duration_seconds}
                    downloads={props.counts ? { count: props.counts[latest.id] ?? 0, slug: latest.slug } : undefined} />
                  <p>{metaDescription(latest.description, '', 220)}</p>
                  <Player src={audioPath(latest)} type={latest.audio_mime_type} title={latest.title} show={p.title}
                    slug={latest.slug} duration={latest.duration_seconds} art={(image(site.origin, latest.artwork_key) ?? site.showArt)?.abs} />
                </div>
              </div>
            </div>
          </section>
        ) : null}

        <section class="section" id="episodes" aria-labelledby="episodes-title">
          <div class="wrap">
            <div class="sec-head">
              <h2 id="episodes-title">Episodes</h2>
            </div>
            {isOn(t, 'show_search') ? (
              <form class="controls" id="pk-filter" action="/podcast" method="get" role="search">
                <label class="search">
                  <Icon name="search" class="" />
                  <span class="vh">Search episodes</span>
                  <input type="search" name="q" value={query.q} placeholder="Search episodes" autocomplete="off" aria-controls="pk-episodes" />
                </label>
                {list.seasons.length > 1 ? (
                  <label>
                    <span class="vh">Season</span>
                    <select class="select" name="season">
                      <option value="">All seasons</option>
                      {list.seasons.map((s) => (
                        <option value={String(s)} selected={query.season === s}>Season {s}</option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <button class="btn go" type="submit">Search</button>
              </form>
            ) : null}
            <div id="pk-episodes">
              <EpisodeItems site={site} list={list} query={query} counts={props.counts} />
            </div>
          </div>
        </section>

        {firstPage && ((isOn(t, 'show_about') && props.aboutHtml && htmlToText(p.description).length > intro.length) || (isOn(t, 'show_hosts') && hosts.length)) ? (
          <section class="section" aria-labelledby="about-title">
            <div class="wrap">
              <div class="sec-head"><h2 id="about-title">About the show</h2></div>
              <div class="cols">
                <div class="prose" dangerouslySetInnerHTML={{ __html: isOn(t, 'show_about') ? props.aboutHtml : '' }} />
                {isOn(t, 'show_hosts') && hosts.length ? (
                  <aside class="side" aria-label="Hosts">
                    <div>
                      <h3 class="label">Hosts</h3>
                      <People people={hosts} />
                    </div>
                  </aside>
                ) : null}
              </div>
            </div>
          </section>
        ) : null}
      </main>
      <SiteFooter site={site} year={String(new Date().getUTCFullYear())} />
      <Dock site={site} />
    </Document>
  );
}

// ---------------------------------------------------------------------------
// Episode page
// ---------------------------------------------------------------------------

export interface Chapter {
  start: number;
  title: string;
}

export function EpisodePage(props: {
  site: Site;
  head: Head;
  ep: Episode;
  notesHtml: string;
  transcript: Transcript | null;
  chapters: Chapter[];
  highlights: Chapter[];
  neighbours: Neighbours;
  canonical: string;
  config: PageConfig;
}) {
  const { site, ep } = props;
  const p = site.podcast;
  const t = site.theme;
  const art = image(site.origin, ep.artwork_key, ep.meta?.artwork_version) ?? site.showArt;
  const src = audioPath(ep);
  const people = ep.persons?.length ? ep.persons : [];
  const hosts = p.persons.filter((x) => x?.name);
  const embedCode = `<iframe src="${site.origin}/embed/${encodeURIComponent(ep.slug)}" title="${ep.title.replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]!)}" width="100%" height="152" frameborder="0" loading="lazy" allow="autoplay" style="max-width:640px;border-radius:12px"></iframe>`;
  const date = showDate(ep.published_at, p.timezone);
  const funding = safeUrl(p.funding_url);
  const chapterList = (items: Chapter[]) => (
    <ol class="chapters">
      {items.map((c) => (
        <li>
          <button type="button" data-seek={String(Math.floor(c.start))}>
            <span class="t">{clockLabel(c.start)}</span>
            <span>{c.title}</span>
          </button>
        </li>
      ))}
    </ol>
  );
  return (
    <Document site={site} head={props.head} config={props.config}>
      <a class="skip" href="#main">Skip to content</a>
      <SiteHeader site={site} active="episode" date={date} />
      <main id="main">
        <section class="hero ep-hero" aria-labelledby="ep-title">
          {t.tokens.hero_style === 'banner' && art ? <img class="hero-bg" src={art.thumb} alt="" aria-hidden="true" /> : null}
          <div class="wrap hero-grid">
            <Artwork img={art} alt={`${ep.title} artwork`} size={320} sizes="(max-width: 720px) 64vw, 320px" eager />
            <div>
              <EpisodeLabel site={site} ep={ep} accent />
              <h1 id="ep-title">{ep.title}</h1>
              <EpisodeMeta site={site} published={ep.published_at} duration={ep.duration_seconds} />
              {src ? (
                <Player src={src} type={ep.audio_mime_type} title={ep.title} show={p.title} slug={ep.slug}
                  duration={ep.duration_seconds} art={art?.abs} />
              ) : null}
              <div class="actions">
                {src ? (
                  <a class="btn" href={src} download="">
                    <Icon name="download" />
                    Download
                  </a>
                ) : null}
                <a class="btn primary" href={site.feedUrl}>
                  <Icon name="rss" />
                  Subscribe
                </a>
                {isOn(t, 'show_embed') ? (
                  <button type="button" class="btn" data-share={props.canonical} data-title={ep.title} hidden>
                    <Icon name="share" />
                    Share
                  </button>
                ) : null}
              </div>
              {isOn(t, 'show_embed') ? (
                <details class="disclose share">
                  <summary class="btn small"><Icon name="code" />Embed or copy link</summary>
                  <div class="share-box">
                    <label for="pk-link">Episode link</label>
                    <input id="pk-link" type="text" readonly value={props.canonical} />
                    <div class="row"><button type="button" class="btn small" data-copy="pk-link">Copy link</button></div>
                    <label for="pk-embed" style="margin-top:1rem">Embed player</label>
                    <textarea id="pk-embed" rows={3} readonly>{embedCode}</textarea>
                    <div class="row"><button type="button" class="btn small" data-copy="pk-embed">Copy embed code</button></div>
                  </div>
                </details>
              ) : null}
              <PersonPills people={people} location={ep.location_name || undefined} />
            </div>
          </div>
        </section>

        {props.chapters.length ? (
          <section class="section" aria-labelledby="chapters-title">
            <div class="wrap">
              <div class="sec-head"><h2 id="chapters-title">Chapters</h2></div>
              {chapterList(props.chapters)}
            </div>
          </section>
        ) : null}

        <section class="section" aria-labelledby="notes-title">
          <div class="wrap cols">
            <div>
              <div class="sec-head"><h2 id="notes-title">Show notes</h2></div>
              {props.notesHtml ? <div class="prose" dangerouslySetInnerHTML={{ __html: props.notesHtml }} /> : <p class="meta">No show notes for this episode.</p>}
              {props.highlights.length ? (
                <>
                  <h3 class="label" style="margin:2rem 0 .8rem">Highlights</h3>
                  {chapterList(props.highlights)}
                </>
              ) : null}
            </div>
            <aside class="side" aria-label="About the show">
              {isOn(t, 'show_hosts') && hosts.length ? (
                <div>
                  <h2>Hosts</h2>
                  <People people={hosts} />
                </div>
              ) : null}
              {isOn(t, 'show_platforms') ? (
                <div>
                  <h2>Listen on</h2>
                  <Platforms site={site} withRss />
                </div>
              ) : null}
              {funding ? (
                <div>
                  <a class="btn" href={funding} rel="noopener"><Icon name="heart" />{p.funding_text || 'Support the show'}</a>
                </div>
              ) : null}
            </aside>
          </div>
        </section>

        {props.transcript ? (
          <section class="section" aria-labelledby="transcript-title">
            <div class="wrap">
              <div class="sec-head"><h2 id="transcript-title">Transcript</h2></div>
              <TranscriptBlock transcript={props.transcript} />
            </div>
          </section>
        ) : null}

        {props.config.remark42 ? (
          <section class="section" id="comments" aria-labelledby="comments-title">
            <div class="wrap">
              <div class="sec-head"><h2 id="comments-title">Comments</h2></div>
              <div id="remark42" class="remark"></div>
              <noscript><p class="meta">Comments need JavaScript.</p></noscript>
            </div>
          </section>
        ) : null}

        {isOn(t, 'show_more') ? (
          <section class="section" aria-label="More episodes">
            <div class="wrap">
              <nav class="nextprev" aria-label="Episodes">
                {props.neighbours.older ? (
                  <a href={`/episode/${encodeURIComponent(props.neighbours.older.slug)}`} rel="prev">
                    <span class="label">Previous episode</span>
                    <strong>{props.neighbours.older.title}</strong>
                  </a>
                ) : null}
                {props.neighbours.newer ? (
                  <a href={`/episode/${encodeURIComponent(props.neighbours.newer.slug)}`} rel="next">
                    <span class="label">Next episode</span>
                    <strong>{props.neighbours.newer.title}</strong>
                  </a>
                ) : null}
                <a href="/podcast">
                  <span class="label">{p.title}</span>
                  <strong>All episodes</strong>
                </a>
              </nav>
            </div>
          </section>
        ) : null}
      </main>
      <SiteFooter site={site} year={ep.published_at?.slice(0, 4)} />
    </Document>
  );
}

function clockLabel(s: number): string {
  const total = Math.max(0, Math.floor(s));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const x = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Embed player
// ---------------------------------------------------------------------------

export function EmbedPage(props: { site: Site; head: Head; ep: Episode; canonical: string }) {
  const { site, ep } = props;
  const p = site.podcast;
  const art = image(site.origin, ep.artwork_key, ep.meta?.artwork_version) ?? site.showArt;
  return (
    <Document site={site} head={props.head} bodyClass="embed" analytics={false}>
      <div class="emb">
        <Artwork img={art} alt={`${ep.title} artwork`} size={280} sizes="118px" eager />
        <div class="emb-main">
          <p class="emb-show">{p.title}</p>
          <h1 class="emb-title"><a href={props.canonical} target="_blank" rel="noopener">{ep.title}</a></h1>
          <EpisodeMeta site={site} published={ep.published_at} duration={ep.duration_seconds} />
          {ep.audio_key ? (
            <Player src={mediaUrl('', ep.audio_key)} type={ep.audio_mime_type} title={ep.title} show={p.title} slug={ep.slug}
              duration={ep.duration_seconds} art={art?.abs} />
          ) : null}
          <a class="emb-brand" href={`${site.origin}/podcast`} target="_blank" rel="noopener">More from {p.title} ↗</a>
        </div>
      </div>
    </Document>
  );
}

// ---------------------------------------------------------------------------
// 404
// ---------------------------------------------------------------------------

export function NotFoundPage(props: { site: Site; head: Head; recent: { slug: string; title: string }[]; what: 'page' | 'episode' }) {
  const { site } = props;
  return (
    <Document site={site} head={props.head}>
      <SiteHeader site={site} active="other" />
      <main id="main">
        <div class="wrap nf">
          <p class="label accent">Error 404</p>
          <h1>{props.what === 'episode' ? 'We can’t find that episode' : 'We can’t find that page'}</h1>
          <p class="meta" style="justify-content:center">It may have moved, or the link may be wrong.</p>
          <div class="actions">
            <a class="btn primary" href="/podcast">All episodes</a>
            <a class="btn" href={site.feedUrl}><Icon name="rss" />RSS feed</a>
          </div>
          {props.recent.length ? (
            <>
              <h2 class="label" style="margin-bottom:.8rem">Recent episodes</h2>
              <ul>
                {props.recent.map((r) => (
                  <li><a href={`/episode/${encodeURIComponent(r.slug)}`}>{r.title}</a></li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      </main>
      <SiteFooter site={site} />
    </Document>
  );
}
