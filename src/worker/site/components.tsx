/** Shared building blocks for the public site (Hono JSX, rendered on the server). */
import type { Child } from 'hono/jsx';
import type { Person, Podcast } from '../lib/podcast';
import { mediaUrl, thumbKey } from '../lib/podcast';
import { googleFontsUrl, isOn, parseNavLinks, themeCss, type ResolvedTheme } from '../../shared/theme';
import { CREDIT_CSS, CREDIT_URL, GITHUB_MARK_PATH, SOURCE_LABEL, SOURCE_URL } from '../../shared/footer-links';
import { INLINE_JS, PLATFORM_ICON_BASE, SITE_CSS, SITE_JS } from './assets';
import { PLATFORMS, type SiteSettings } from './data';
import { clock, jsonForScript, safeUrl, showYear } from './text';
import type { Transcript } from './transcript';

// ---------------------------------------------------------------------------
// Site context
// ---------------------------------------------------------------------------

export interface Img {
  /** Site-relative URL of the original. */
  full: string;
  /** Site-relative URL of the 280px WebP thumbnail next to it. */
  thumb: string;
  /** Absolute URL of the original (for meta tags and structured data). */
  abs: string;
}

export interface Site {
  podcast: Podcast;
  theme: ResolvedTheme;
  settings: SiteSettings;
  /** Public origin without a trailing slash, e.g. https://riffology.co */
  origin: string;
  feedUrl: string;
  showArt: Img | null;
  lang: string;
}

export function image(origin: string, key: string | null | undefined, version?: unknown): Img | null {
  if (!key) return null;
  const v = typeof version === 'number' || (typeof version === 'string' && /^\w{1,40}$/.test(version)) ? `?v=${version}` : '';
  const full = mediaUrl('', key)! + v;
  return { full, thumb: mediaUrl('', thumbKey(key))! + v, abs: origin + full };
}

// ---------------------------------------------------------------------------
// Icons (inline SVG, no requests)
// ---------------------------------------------------------------------------

const PATHS = {
  play: 'M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z',
  pause: 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z',
  rss: 'M6.18 15.64a2.18 2.18 0 1 1 0 4.36 2.18 2.18 0 0 1 0-4.36zM4 4.44A15.56 15.56 0 0 1 19.56 20h-2.83A12.73 12.73 0 0 0 4 7.27zm0 5.66A9.9 9.9 0 0 1 13.9 20h-2.83A7.07 7.07 0 0 0 4 12.93z',
  download: 'M11 3h2v9.17l3.59-3.58L18 10l-6 6-6-6 1.41-1.41L11 12.17zM5 18h14v2H5z',
  share: 'M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11A2.99 2.99 0 1 0 15 5c0 .24.04.47.09.7L8.04 9.81a3 3 0 1 0 0 4.38l7.12 4.16c-.05.21-.08.43-.08.65A2.92 2.92 0 1 0 18 16.08z',
  code: 'M9.4 16.6 4.8 12l4.6-4.6L8 6l-6 6 6 6zm5.2 0 4.6-4.6-4.6-4.6L16 6l6 6-6 6z',
  back: 'M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z',
  fwd: 'M12 5V1l5 5-5 5V7a6 6 0 1 0 6 6h2a8 8 0 1 1-8-8z',
  search: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
  pin: 'M12 2a7 7 0 0 0-7 7c0 5.25 7 13 7 13s7-7.75 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z',
  heart: 'M12 21.35 10.55 20C5.4 15.36 2 12.28 2 8.5A5.5 5.5 0 0 1 7.5 3c1.74 0 3.41.81 4.5 2.09A6 6 0 0 1 16.5 3 5.5 5.5 0 0 1 22 8.5c0 3.78-3.4 6.86-8.55 11.54z',
  close: 'M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
  mic: 'M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5.3-3a5.3 5.3 0 0 1-10.6 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11z',
  arrowL: 'M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20z',
  arrowR: 'M4 13h12.17l-5.59 5.59L12 20l8-8-8-8-1.41 1.41L16.17 11H4z',
} as const;

export function Icon(props: { name: keyof typeof PATHS; class?: string }) {
  return (
    <svg class={props.class ?? 'icon'} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={PATHS[props.name]} />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

export interface Head {
  title: string;
  description: string;
  canonical: string;
  robots?: string;
  ogType?: string;
  image?: string | null;
  imageAlt?: string;
  audio?: { url: string; type: string } | null;
  jsonLd?: unknown;
  oembed?: { url: string; title: string } | null;
}

export interface PageConfig {
  ga?: string;
  remark42?: { host: string; site_id: string; url: string; theme: string; locale: string };
}

export function Document(props: {
  site: Site;
  head: Head;
  bodyClass?: string;
  config?: PageConfig;
  analytics?: boolean;
  children: Child;
}) {
  const { site, head } = props;
  const t = site.theme.tokens;
  const fonts = googleFontsUrl(site.theme);
  const a = props.analytics === false ? null : site.settings.analytics;
  const css = themeCss(site.theme) + '\n' + CREDIT_CSS + (site.theme.custom_css ? `\n${site.theme.custom_css}` : '');
  const config: PageConfig = { ...props.config };
  if (a?.ga) config.ga = a.ga;
  const bodyClass = [
    'pk',
    `hdr-${t.header_style}`,
    `hero-${t.hero_style}`,
    `list-${t.list_style}`,
    `rule-${t.rule_style}`,
    t.texture !== 'none' ? `tex-${t.texture}` : '',
    props.bodyClass ?? '',
  ].filter(Boolean).join(' ');
  const themeColor = t.color_mode === 'dark' ? t.dark_bg : t.bg;
  return (
    <html lang={site.lang} data-default-mode={t.color_mode}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{head.title}</title>
        {head.description ? <meta name="description" content={head.description} /> : null}
        {head.robots ? <meta name="robots" content={head.robots} /> : null}
        <link rel="canonical" href={head.canonical} />
        {t.color_mode === 'auto' ? (
          <>
            <meta name="theme-color" content={t.bg} media="(prefers-color-scheme: light)" />
            <meta name="theme-color" content={t.dark_bg} media="(prefers-color-scheme: dark)" />
          </>
        ) : (
          <meta name="theme-color" content={themeColor} />
        )}
        {site.podcast.author ? <meta name="author" content={site.podcast.author} /> : null}
        <meta property="og:type" content={head.ogType ?? 'website'} />
        <meta property="og:site_name" content={site.podcast.title} />
        <meta property="og:url" content={head.canonical} />
        <meta property="og:title" content={head.title} />
        {head.description ? <meta property="og:description" content={head.description} /> : null}
        {head.image ? <meta property="og:image" content={head.image} /> : null}
        {head.image && head.imageAlt ? <meta property="og:image:alt" content={head.imageAlt} /> : null}
        {head.audio ? <meta property="og:audio" content={head.audio.url} /> : null}
        {head.audio ? <meta property="og:audio:type" content={head.audio.type} /> : null}
        <meta name="twitter:card" content={head.image ? 'summary_large_image' : 'summary'} />
        <meta name="twitter:title" content={head.title} />
        {head.description ? <meta name="twitter:description" content={head.description} /> : null}
        {head.image ? <meta name="twitter:image" content={head.image} /> : null}
        {head.image && head.imageAlt ? <meta name="twitter:image:alt" content={head.imageAlt} /> : null}
        <link rel="alternate" type="application/rss+xml" title={site.podcast.title} href={site.feedUrl} />
        {head.oembed ? (
          <>
            <link rel="alternate" type="application/json+oembed" title={head.oembed.title}
              href={`${site.origin}/oembed?url=${encodeURIComponent(head.oembed.url)}&format=json`} />
            <link rel="alternate" type="text/xml+oembed" title={head.oembed.title}
              href={`${site.origin}/oembed?url=${encodeURIComponent(head.oembed.url)}&format=xml`} />
          </>
        ) : null}
        {site.showArt ? <link rel="icon" href={site.showArt.thumb} /> : null}
        {fonts ? (
          <>
            <link rel="preconnect" href="https://fonts.googleapis.com" />
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin="" />
            <link rel="stylesheet" href={fonts} />
          </>
        ) : null}
        <link rel="stylesheet" href={SITE_CSS} />
        <style dangerouslySetInnerHTML={{ __html: css }} />
        <script dangerouslySetInnerHTML={{ __html: INLINE_JS }} />
        {a?.qwa ? <script defer src={a.qwa.script} data-site={a.qwa.site} /> : null}
        {a?.plausible ? <script defer src={a.plausible.script} data-domain={a.plausible.domain} /> : null}
        <script defer src={SITE_JS} />
        {head.jsonLd ? <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonForScript(head.jsonLd) }} /> : null}
        {Object.keys(config).length ? (
          <script type="application/json" id="pk-config" dangerouslySetInnerHTML={{ __html: jsonForScript(config) }} />
        ) : null}
      </head>
      <body class={bodyClass}>{props.children}</body>
    </html>
  );
}

// ---------------------------------------------------------------------------
// Header and footer
// ---------------------------------------------------------------------------

/** Light/dark switch for visitors (shown only when JavaScript runs; see site.js). */
function ModeSwitch({ site }: { site: Site }) {
  if (!isOn(site.theme, 'mode_switch')) return null;
  return (
    <button class="mode-btn" type="button" data-mode-toggle aria-label="Switch between light and dark mode" title="Light or dark">
      <svg class="mode-sun" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <path fill="currentColor" d="M8 12a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm0-1.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm5.657-8.157a.75.75 0 0 1 0 1.061l-1.061 1.06a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734l1.06-1.06a.75.75 0 0 1 1.06 0Zm-9.193 9.193a.75.75 0 0 1 0 1.06l-1.06 1.061a.75.75 0 1 1-1.061-1.06l1.06-1.061a.75.75 0 0 1 1.061 0ZM8 0a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0V.75A.75.75 0 0 1 8 0ZM3 8a.75.75 0 0 1-.75.75H.75a.75.75 0 0 1 0-1.5h1.5A.75.75 0 0 1 3 8Zm13 0a.75.75 0 0 1-.75.75h-1.5a.75.75 0 0 1 0-1.5h1.5A.75.75 0 0 1 16 8Zm-8 5a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5A.75.75 0 0 1 8 13Zm3.536-1.464a.75.75 0 0 1 1.06 0l1.061 1.06a.75.75 0 0 1-1.06 1.061l-1.061-1.06a.75.75 0 0 1 0-1.061ZM2.343 2.343a.75.75 0 0 1 1.061 0l1.06 1.061a.751.751 0 0 1-.018 1.042.751.751 0 0 1-1.042.018l-1.06-1.06a.75.75 0 0 1 0-1.06Z" />
      </svg>
      <svg class="mode-moon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <path fill="currentColor" d="M9.598 1.591a.749.749 0 0 1 .785-.175 7.001 7.001 0 1 1-8.967 8.967.75.75 0 0 1 .961-.96 5.5 5.5 0 0 0 7.046-7.046.75.75 0 0 1 .175-.786Zm1.616 1.945a7 7 0 0 1-7.678 7.678 5.499 5.499 0 1 0 7.678-7.678Z" />
      </svg>
    </button>
  );
}

export function SiteHeader(props: { site: Site; active: 'show' | 'episode' | 'other'; since?: string | null; date?: string }) {
  const { site } = props;
  const t = site.theme.tokens;
  const p = site.podcast;
  const name = t.masthead_text || p.title;
  const home = safeUrl(t.home_url) || '/podcast';
  const links = parseNavLinks(t.nav_links);
  const nav = links.length ? (
    <ul class="nav">
      {links.map((l) => (
        <li>
          <a href={l.href} aria-current={props.active === 'show' && l.href === '/podcast' ? 'page' : undefined}>{l.label}</a>
        </li>
      ))}
    </ul>
  ) : null;

  if (t.header_style === 'none') return null;
  if (t.header_style === 'masthead') {
    const left = props.active === 'show'
      ? (props.since ? `Est. ${props.since}` : '')
      : null;
    return (
      <header class="site-hdr">
        <div class="wrap">
          <div class="mast">
            <p class="label">
              {left === null ? <a href="/podcast">← All episodes</a> : left}
            </p>
            <a class="mast-title" href={home}>{name}</a>
            <div class="mast-end">
              <p class="label">{props.date || t.tagline}</p>
              <ModeSwitch site={site} />
            </div>
          </div>
        </div>
        {nav ? (
          <nav class="mast-nav" aria-label="Site">
            <div class="wrap">{nav}</div>
          </nav>
        ) : null}
      </header>
    );
  }
  return (
    <header class="site-hdr">
      <div class="wrap bar">
        <a class="bar-brand" href={home}>
          {site.showArt ? <img src={site.showArt.thumb} data-full={site.showArt.full} alt="" width="40" height="40" /> : null}
          <span>
            <strong>{name}</strong>
            {t.tagline ? <small>{t.tagline}</small> : null}
          </span>
        </a>
        {nav ? <nav aria-label="Site">{nav}</nav> : null}
        <ModeSwitch site={site} />
        <a class="btn small" href={site.feedUrl} title="RSS feed for podcast apps">
          <Icon name="rss" />
          <span>Subscribe</span>
        </a>
      </div>
    </header>
  );
}

export function SiteFooter(props: { site: Site; year?: string }) {
  const { site } = props;
  const t = site.theme.tokens;
  const p = site.podcast;
  const year = props.year || String(new Date().getUTCFullYear());
  const owner = p.copyright?.trim() ? p.copyright.trim() : `© ${year} ${p.title}${p.author ? ` · ${p.author}` : ''}`;
  return (
    <footer class="site-ftr">
      <div class="wrap ftr">
        {t.header_style === 'masthead' ? <p class="ftr-mast">{t.masthead_text || p.title}</p> : null}
        <p>
          {owner}
          {t.footer_text ? ` · ${t.footer_text}` : ''}
        </p>
        <p>
          <a href={site.feedUrl}>RSS feed</a>
          {site.settings.youtubePrivacy ? (
            <>
              {' · '}
              <a href="/yt-privacy">Privacy</a>
            </>
          ) : null}
          {isOn(site.theme, 'show_powered_by') ? (
            <>
              {' · Powered by PodKit'}
            </>
          ) : null}
          {' · '}
          <a class="ftr-gh" href={SOURCE_URL} rel="noopener">
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path fill="currentColor" d={GITHUB_MARK_PATH} /></svg>
            {SOURCE_LABEL}
          </a>
        </p>
        <p>
          <a class="bzwrd-credit" href={CREDIT_URL} rel="noopener" aria-label="Designed by bzwrd">
            Designed by <span class="bzwrd-credit__wm">bzwrd<span class="bzwrd-credit__caret" aria-hidden="true" /></span>
          </a>
        </p>
      </div>
    </footer>
  );
}

// ---------------------------------------------------------------------------
// Artwork
// ---------------------------------------------------------------------------

export function Artwork(props: { img: Img | null; alt: string; size: number; sizes: string; eager?: boolean; class?: string }) {
  const { img } = props;
  if (!img) {
    return (
      <div class={`art ph ${props.class ?? ''}`.trim()} role="img" aria-label={props.alt}>
        <Icon name="mic" class="" />
      </div>
    );
  }
  return (
    <div class={`art ${props.class ?? ''}`.trim()}>
      <img
        src={props.size <= 280 ? img.thumb : img.full}
        srcset={`${img.thumb} 280w, ${img.full} 1400w`}
        sizes={props.sizes}
        data-full={img.full}
        alt={props.alt}
        width={props.size}
        height={props.size}
        loading={props.eager ? 'eager' : 'lazy'}
        decoding="async"
        fetchpriority={props.eager ? 'high' : undefined}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Player (native <audio controls> without JavaScript; custom controls with it)
// ---------------------------------------------------------------------------

export function Player(props: {
  src: string | null;
  type: string;
  title: string;
  show: string;
  slug: string;
  duration: number;
  art?: string | null;
  /** Leave the audio element empty until something is chosen (the dock). */
  empty?: boolean;
}) {
  const label = props.duration ? clock(props.duration) : '0:00';
  return (
    <div class="player" data-player="" data-title={props.title} data-show={props.show} data-key={props.slug} data-art={props.art ?? undefined}
      role="group" aria-label={`Audio player: ${props.title}`}>
      {props.empty ? (
        <audio preload="none" />
      ) : (
        <audio controls preload="none" src={props.src ?? undefined}>
          <a href={props.src ?? undefined}>Download the episode</a>
        </audio>
      )}
      <div class="pl-ui">
        <button type="button" class="pl-btn pl-play" aria-label="Play">
          <Icon name="play" class="i-play" />
          <Icon name="pause" class="i-pause" />
        </button>
        <button type="button" class="pl-btn pl-skip" data-skip="-15" aria-label="Back 15 seconds">
          <Icon name="back" class="" />
          <span aria-hidden="true">15</span>
        </button>
        <div class="pl-track">
          <input type="range" class="pl-seek" min="0" max={String(Math.max(1, Math.floor(props.duration || 0)))} step="1" value="0"
            aria-label="Seek" aria-valuetext={`0:00 of ${label}`} />
          <div class="pl-times" aria-hidden="true">
            <span class="pl-cur">0:00</span>
            <span class="pl-dur">{label}</span>
          </div>
        </div>
        <button type="button" class="pl-btn pl-skip" data-skip="30" aria-label="Forward 30 seconds">
          <Icon name="fwd" class="" />
          <span aria-hidden="true">30</span>
        </button>
        <button type="button" class="pl-btn pl-rate" aria-label="Playback speed: 1 times">1×</button>
      </div>
    </div>
  );
}

/** Bottom player used by the show page's play buttons (shown by JavaScript). */
export function Dock(props: { site: Site }) {
  const p = props.site.podcast;
  return (
    <div class="dock" id="pk-dock" hidden>
      <div class="dock-in">
        <img src={props.site.showArt?.thumb ?? ''} alt="" width="48" height="48" />
        <div class="dock-t">
          <span class="label">Now playing</span>
          <a href="/podcast">{p.title}</a>
        </div>
        <Player src={null} type="audio/mpeg" title="" show={p.title} slug="" duration={0} empty />
        <button type="button" class="pl-btn dock-x" aria-label="Close player">
          <Icon name="close" class="" />
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Links, people, transcript
// ---------------------------------------------------------------------------

export function Platforms(props: { site: Site; withRss?: boolean }) {
  const links = props.site.settings.distribution;
  if (!links.length && !props.withRss) return null;
  return (
    <ul class="platforms" aria-label="Listen on">
      {links.map((l) => {
        const icon = PLATFORMS.find((p) => p.key === l.key)?.icon;
        return (
          <li>
            <a href={l.url} rel="noopener" target="_blank">
              {icon ? <img src={PLATFORM_ICON_BASE + icon} alt="" width="26" height="26" loading="lazy" /> : null}
              {l.name}
            </a>
          </li>
        );
      })}
      {props.withRss ? (
        <li>
          <a href={props.site.feedUrl}>
            <img src={PLATFORM_ICON_BASE + 'rss.png'} alt="" width="26" height="26" loading="lazy" />
            RSS feed
          </a>
        </li>
      ) : null}
    </ul>
  );
}

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('');
}

export function People(props: { people: Person[] }) {
  return (
    <ul class="people">
      {props.people.map((p) => {
        const img = safeUrl(p.img);
        const url = safeUrl(p.url);
        return (
          <li class="person">
            {img ? <img src={img} alt="" width="52" height="52" loading="lazy" /> : <span class="ini" aria-hidden="true">{initials(p.name)}</span>}
            <span>
              <strong>{url ? <a href={url} rel="noopener">{p.name}</a> : p.name}</strong>
              {p.role ? <small>{p.role}</small> : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function PersonPills(props: { people: Person[]; location?: string }) {
  if (!props.people.length && !props.location) return null;
  return (
    <ul class="pills" aria-label="People and place">
      {props.location ? (
        <li class="pill">
          <Icon name="pin" class="" />
          {props.location}
        </li>
      ) : null}
      {props.people.map((p) => {
        const img = safeUrl(p.img);
        return (
          <li class="pill">
            {img ? <img src={img} alt="" width="24" height="24" loading="lazy" /> : null}
            {p.name}
            {p.role ? <small>{p.role}</small> : null}
          </li>
        );
      })}
    </ul>
  );
}

export function TranscriptBlock(props: { transcript: Transcript }) {
  const { segments, speakers } = props.transcript;
  const speakerCount = Object.keys(speakers).length;
  return (
    <div class="tr" id="pk-transcript">
      <div class="tr-bar">
        <label class="search">
          <Icon name="search" class="" />
          <span class="vh">Search the transcript</span>
          <input type="search" placeholder="Search the transcript" autocomplete="off" aria-controls="pk-transcript-body" />
        </label>
        <span class="tr-count" role="status" aria-live="polite"></span>
      </div>
      <details>
        <summary>
          <span class="show">Show transcript</span>
          <span class="hide">Hide transcript</span>
          <small>
            {segments.length} passage{segments.length === 1 ? '' : 's'}
            {speakerCount ? ` · ${speakerCount} speaker${speakerCount === 1 ? '' : 's'}` : ''}
          </small>
        </summary>
        <div class="tr-body" id="pk-transcript-body">
          <p class="tr-empty" hidden>No passages match your search.</p>
          {segments.map((s) => (
            <div class="turn">
              <b>{s.speaker || 'Speaker'}</b>
              <button type="button" class="ts" data-seek={String(Math.floor(s.start))} aria-label={`Play from ${s.startLabel}`}>{s.startLabel}</button>
              <p>{s.text}</p>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}

export function sinceYear(site: Site, first: string | null): string {
  return first ? showYear(first, site.podcast.timezone) : '';
}
