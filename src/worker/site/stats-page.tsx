/** Public stats page for one episode, opened from its download counter on the show page. */
import type { Child } from 'hono/jsx';
import type { Episode } from '../lib/podcast';
import type { PublicEpisodeStats, ShareRow } from '../stats/public';
import { Artwork, Document, Icon, SiteFooter, SiteHeader, image, type Head, type Site } from './components';
import { clip, htmlToText, safeUrl, showDate } from './text';

const n = (v: number) => Math.round(v).toLocaleString('en-GB');

/** "30 Nov 2026" from a YYYY-MM-DD bucket ("Nov 2026" for months). */
function bucketDate(day: string, month = false): string {
  return new Date(day.slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-GB', {
    timeZone: 'UTC', month: 'short', year: 'numeric', ...(month ? {} : { day: 'numeric' }),
  });
}

/** Axis maximum: a round, even-to-halve number at or above `v`. */
export function niceMax(v: number): number {
  if (v <= 2) return 2;
  const p = 10 ** Math.floor(Math.log10(v));
  const top = [1, 2, 4, 6, 8, 10].find((m) => m * p >= v)! * p;
  return top % 2 ? top + 1 : top;
}

/** Where the "Work with us" button goes: the theme's contact (email or web page), else the feed's public email. */
export function statsContact(setting: string, feedEmail: string, show: string, episode: string): { href: string; email: string | null } | null {
  for (const raw of [setting, feedEmail]) {
    const v = (raw || '').trim();
    if (/^[^\s@<>"?&]+@[^\s@<>"?&]+\.[^\s@<>"?&]+$/.test(v)) {
      const subject = `Sponsorship or collaboration: ${show}`;
      const body = `Hi,\r\n\r\nI saw the stats for "${episode}" and would like to talk about working together.\r\n\r\n`;
      return { href: `mailto:${v}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`, email: v };
    }
    const url = safeUrl(v);
    if (url) return { href: url, email: null };
  }
  return null;
}

function Stat(props: { label: string; value: number | null; note?: string }) {
  if (props.value === null) return null;
  return (
    <div class="stat">
      <dt>{props.label}</dt>
      <dd>
        <strong>{n(props.value)}</strong>
        {props.note ? <small>{props.note}</small> : null}
      </dd>
    </div>
  );
}

function Chart(props: { label: string; max: number; from: string; to: string; children: Child }) {
  return (
    <div class="chart">
      <div class="chart-y" aria-hidden="true">
        <span>{n(props.max)}</span>
        <span>{n(props.max / 2)}</span>
        <span>0</span>
      </div>
      <svg viewBox="0 0 1000 200" preserveAspectRatio="none" role="img" aria-label={props.label}>
        <path class="chart-grid" d="M0 0H1000M0 100H1000M0 200H1000" />
        {props.children}
      </svg>
      <div class="chart-x" aria-hidden="true">
        <span>{props.from}</span>
        <span>{props.to}</span>
      </div>
    </div>
  );
}

function OverTime({ series }: { series: PublicEpisodeStats['series'] }) {
  const { points, granularity } = series;
  const max = niceMax(Math.max(0, ...points.map((p) => p.downloads)));
  const w = 1000 / points.length;
  const gap = Math.min(w * 0.2, 4);
  const month = granularity === 'month';
  const name = (t: string) => (granularity === 'week' ? `Week of ${bucketDate(t)}` : bucketDate(t, month));
  const best = points.reduce((a, b) => (b.downloads > a.downloads ? b : a));
  return (
    <Chart max={max} from={bucketDate(points[0].t, month)} to={bucketDate(points[points.length - 1].t, month)}
      label={`Downloads per ${granularity}. Highest: ${n(best.downloads)}, ${name(best.t)}.`}>
      {points.map((p, i) => {
        const h = (p.downloads / max) * 200;
        return (
          <rect class="chart-bar" x={(i * w + gap / 2).toFixed(2)} y={(200 - h).toFixed(2)} width={(w - gap).toFixed(2)} height={h.toFixed(2)}>
            <title>{`${name(p.t)}: ${n(p.downloads)}`}</title>
          </rect>
        );
      })}
    </Chart>
  );
}

function linePath(values: (number | null)[], max: number): string {
  const step = 1000 / Math.max(1, values.length - 1);
  let pen = 'M';
  let d = '';
  values.forEach((v, i) => {
    if (v === null) {
      pen = 'M';
      return;
    }
    d += `${pen}${(i * step).toFixed(1)} ${(200 - (v / max) * 200).toFixed(1)}`;
    pen = 'L';
  });
  return d;
}

function Launch({ launch }: { launch: NonNullable<PublicEpisodeStats['launch']> }) {
  const typical = launch.benchmark?.median ?? [];
  const max = niceMax(Math.max(0, ...launch.episode.map((v) => v ?? 0), ...typical.map((v) => v ?? 0)));
  const s = launch.status;
  const unit = (count: number) => `${count} ${launch.unit}${count === 1 ? '' : 's'}`;
  const summary = s
    ? `${unit(s.at)} after release this episode had ${n(s.value)} downloads. A typical episode has ${n(s.typical)} by then.`
    : 'Total downloads since release.';
  return (
    <>
      <p class="meta">{summary}</p>
      <Chart max={max} from="Release" to={unit(launch.horizon)} label={summary}>
        {typical.length ? <path class="chart-line typical" d={linePath(typical, max)} /> : null}
        <path class="chart-line" d={linePath(launch.episode, max)} />
      </Chart>
      <ul class="legend">
        <li>This episode</li>
        {typical.length ? <li class="typical">Typical episode (median of the {launch.benchmark_size} before it)</li> : null}
      </ul>
    </>
  );
}

function Shares(props: { title: string; rows: ShareRow[]; note?: string }) {
  if (!props.rows.length) return null;
  return (
    <section>
      <h3>{props.title}</h3>
      <ul class="shares">
        {props.rows.map((r) => (
          <li>
            <span>{r.label}</span>
            <span title={`${n(r.downloads)} downloads`}>{r.share < 1 ? '<1' : Math.round(r.share)}%</span>
            <i style={`width:${Math.max(0.5, r.share).toFixed(1)}%`} aria-hidden="true" />
          </li>
        ))}
      </ul>
      {props.note ? <p class="fine">{props.note}</p> : null}
    </section>
  );
}

export function EpisodeStatsPage(props: { site: Site; head: Head; ep: Episode; stats: PublicEpisodeStats }) {
  const { site, ep, stats } = props;
  const p = site.podcast;
  const show = stats.show;
  const contact = statsContact(site.theme.tokens.stats_contact, p.email, p.title, ep.title);
  const about = clip(htmlToText(p.description), 420);
  const youtube = (v: number) => (v ? `Includes ${n(v)} YouTube view${v === 1 ? '' : 's'}` : undefined);
  return (
    <Document site={site} head={props.head}>
      <a class="skip" href="#main">Skip to content</a>
      <SiteHeader site={site} active="episode" date={showDate(ep.published_at, p.timezone)} />
      <main id="main" class="stats">
        <section class="section" aria-labelledby="stats-title">
          <div class="wrap">
            <div class="stats-head">
              <Artwork img={image(site.origin, ep.artwork_key, ep.meta?.artwork_version) ?? site.showArt} alt="" size={120} sizes="120px" eager />
              <div>
                <p class="label accent">Episode stats</p>
                <h1 id="stats-title">{ep.title}</h1>
                <p class="meta"><span>Released {showDate(ep.published_at, p.timezone)}</span></p>
                <div class="actions">
                  <a class="btn small" href={`/episode/${encodeURIComponent(ep.slug)}`}><Icon name="play" />Listen</a>
                  <a class="btn small" href="/podcast">All episodes</a>
                </div>
              </div>
            </div>
            <dl class="stat-grid">
              <Stat label="Total downloads" value={stats.total} note={youtube(stats.youtube)} />
              <Stat label="First 24 hours" value={stats.day_1} />
              <Stat label="First 7 days" value={stats.day_7} />
              <Stat label="First 30 days" value={stats.day_30} />
              <Stat label="Last 7 days" value={stats.last_7_days} />
            </dl>
          </div>
        </section>

        {stats.total ? (
          <>
            <section class="section" aria-labelledby="time-title">
              <div class="wrap">
                <div class="sec-head"><h2 id="time-title">Downloads per {stats.series.granularity}</h2></div>
                <OverTime series={stats.series} />
              </div>
            </section>
            {stats.launch ? (
              <section class="section" aria-labelledby="launch-title">
                <div class="wrap">
                  <div class="sec-head"><h2 id="launch-title">Growth since release</h2></div>
                  <Launch launch={stats.launch} />
                </div>
              </section>
            ) : null}
            <section class="section" aria-labelledby="how-title">
              <div class="wrap">
                <div class="sec-head"><h2 id="how-title">How people listen</h2></div>
                <div class="share-grid">
                  <Shares title="Listening sources" rows={stats.sources} />
                  <Shares title="Podcast apps" rows={stats.apps} />
                  <Shares title="Devices" rows={stats.devices} />
                  <Shares title="Countries" rows={stats.countries} note={stats.youtube ? 'Audio downloads only, without YouTube.' : undefined} />
                </div>
              </div>
            </section>
          </>
        ) : null}

        <section class="section" aria-labelledby="show-title">
          <div class="wrap">
            <div class="sec-head"><h2 id="show-title">About {p.title}</h2></div>
            {about ? <p class="hero-desc">{about}</p> : null}
            <dl class="stat-grid">
              <Stat label="Episodes" value={show.episodes} />
              <Stat label="All-time downloads" value={show.total} note={youtube(show.youtube)} />
              <Stat label="Last 30 days" value={show.last_30_days} />
              <Stat label="Typical episode" value={show.typical_30_days} note="In its first 30 days" />
            </dl>
            <p class="fine">
              Downloads are counted once per listener, episode and day, with known bots removed.
              {show.youtube ? ' YouTube views are added to the totals.' : ''}
              {show.data_start ? ` Records start on ${bucketDate(show.data_start)}.` : ''}
            </p>
          </div>
        </section>

        {contact ? (
          <section class="section" aria-labelledby="contact-title">
            <div class="wrap">
              <div class="stats-cta">
                <div>
                  <h2 id="contact-title">Work with us</h2>
                  <p>Interested in sponsoring the show or collaborating? We’d love to hear from you.</p>
                </div>
                <div>
                  <a class="btn primary" href={contact.href}>{contact.email ? 'Email us' : 'Get in touch'}</a>
                  {contact.email ? <p class="fine">{contact.email}</p> : null}
                </div>
              </div>
            </div>
          </section>
        ) : null}
      </main>
      <SiteFooter site={site} />
    </Document>
  );
}
