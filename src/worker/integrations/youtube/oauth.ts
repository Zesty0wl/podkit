/**
 * Root-mounted YouTube routes:
 *  - GET /admin/youtube/oauth/callback  Google OAuth redirect (kept at its Docker-era path,
 *    because Google OAuth clients are registered with it). `loadUser` already ran for /admin/*.
 *  - GET /yt-privacy                    public privacy policy for the OAuth consent screen.
 */
import { Hono } from 'hono';
import { html, raw } from 'hono/html';
import { CREDIT_CSS, CREDIT_URL, GITHUB_MARK_PATH, SOURCE_LABEL, SOURCE_URL } from '../../../shared/footer-links';
import { isOn, resolveTheme, type ThemeConfig } from '../../../shared/theme';
import type { AppEnv } from '../../types';
import { roleAtLeast } from '../../lib/auth';
import { sealSecret } from '../../lib/settings';
import { getPodcast, mediaUrl, publicOrigin } from '../../lib/podcast';
import { logEvent } from '../../lib/events';
import { startJob } from '../../jobs/queue';
import {
  AUTH_CHECK_INTERVAL_HOURS,
  AUTH_LOST_PURGE_DAYS,
  CALLBACK_PATH,
  SYNC_INTERVAL_HOURS,
  YouTubeClient,
  exchangeCode,
  getYouTubeSettings,
  saveYouTubeSettings,
  syncJobInFlight,
} from './service';
import { verifyState } from './state';

export const oauthRoutes = new Hono<AppEnv>();

const back = (params: Record<string, string>) => `/admin/youtube?${new URLSearchParams(params)}`;

oauthRoutes.get(CALLBACK_PATH, async (c) => {
  const user = c.var.user;
  const url = new URL(c.req.url);
  if (!user) return c.redirect(`/admin/login?next=${encodeURIComponent(url.pathname + url.search)}`);
  if (!roleAtLeast(user.role, 'admin')) return c.redirect(back({ error: 'Only an administrator can connect YouTube.' }));
  if (!(await verifyState(c.env, c.req.query('state'), user.id))) {
    return c.redirect(back({ error: 'YouTube connection failed: the sign-in session expired. Try again.' }));
  }
  const denied = c.req.query('error');
  if (denied) return c.redirect(back({ error: `YouTube connection cancelled: ${denied}` }));

  const db = c.env.DB;
  const yt = await getYouTubeSettings(db);
  try {
    const refreshToken = await exchangeCode(c.env, yt, c.req.query('code') ?? '', `${url.origin}${CALLBACK_PATH}`);
    yt.refresh_token_enc = await sealSecret(c.env, refreshToken);
    const channel = await new YouTubeClient(c.env, yt).getChannel();
    Object.assign(yt, { channel_id: channel.id, channel_title: channel.title, last_error: '', enabled: true });
    delete yt.auth_lost_at;
    await saveYouTubeSettings(db, yt);
    await logEvent(db, 'youtube', `Connected to YouTube channel ${channel.title}`, { userId: user.id });
    // The video list and views are imported by the background sync.
    if (!(await syncJobInFlight(db))) await startJob(c.env, 'youtube_sync', {}, { userId: user.id, message: 'First YouTube sync' });
    return c.redirect(back({ connected: channel.title }));
  } catch (err) {
    return c.redirect(back({ error: `YouTube connection failed: ${err instanceof Error ? err.message : String(err)}` }));
  }
});

/** Bump when the policy text changes. */
export const PRIVACY_LAST_UPDATED = '27 November 2026';
/** The same, for the wording used while download counts and stats are public (`show_downloads`). */
export const PUBLIC_STATS_PRIVACY_LAST_UPDATED = '23 December 2026';

oauthRoutes.get('/yt-privacy', async (c) => {
  const db = c.env.DB;
  const yt = await getYouTubeSettings(db);
  if (!yt.client_id) return c.notFound();
  const podcast = await getPodcast(db);
  // The policy must describe what this site does: public stats include YouTube views.
  const publicStats = isOn(resolveTheme(podcast.theme as ThemeConfig), 'show_downloads');
  const origin = publicOrigin(podcast, c.req.url);
  const home = `${origin}/`;
  const art = mediaUrl(origin, podcast.artwork_key);
  const lang = (podcast.language || 'en').slice(0, 2);
  const title = podcast.title;
  const contact = podcast.email
    ? html`email <a href="mailto:${podcast.email}">${podcast.email}</a>`
    : html`use the contact details on <a href="${home}">${title}</a>`;

  const page = html`<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>YouTube Data Privacy Policy · ${title}</title>
<meta name="description" content="How ${title} uses YouTube API Services and the YouTube data it accesses.">
<link rel="canonical" href="${origin}/yt-privacy">
${art ? html`<link rel="icon" href="${art}">` : ''}
<style>
:root { --bg:#fafaf9; --surface:#fff; --text:#1c1917; --muted:#57534e; --border:#e7e5e4; --accent:#b91c1c; color-scheme: light dark; }
@media (prefers-color-scheme: dark) { :root { --bg:#0c0a09; --surface:#1c1917; --text:#f5f5f4; --muted:#a8a29e; --border:#292524; --accent:#f87171; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--text); font:16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
main { max-width:46rem; margin:0 auto; padding:2.5rem 1rem 4rem; }
header { display:flex; align-items:center; gap:1rem; margin-bottom:2rem; }
header img { width:64px; height:64px; border-radius:10px; flex-shrink:0; }
header a { color:inherit; text-decoration:none; font-weight:600; }
h1 { font-size:1.9rem; line-height:1.25; margin:0 0 .5rem; }
h2 { font-size:1.2rem; margin:2.25rem 0 .5rem; }
.meta { color:var(--muted); margin:0 0 1.5rem; }
.summary { background:var(--surface); border:1px solid var(--border); border-radius:8px; padding:1rem 1.25rem; }
.summary p { margin:0; }
ul { padding-left:1.25rem; }
li { margin:.35rem 0; }
a { color:var(--accent); }
a:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
code { font-size:.9em; background:var(--surface); border:1px solid var(--border); border-radius:4px; padding:.05rem .3rem; word-break:break-all; }
footer { margin-top:3rem; padding-top:1.25rem; border-top:1px solid var(--border); color:var(--muted); font-size:.9rem; }
${raw(CREDIT_CSS)}
</style>
</head>
<body>
<main>
<header>
${art ? html`<img src="${art}" alt="">` : ''}
<a href="${home}">${title}</a>
</header>

<h1>YouTube Data Privacy Policy</h1>
<p class="meta">Last updated ${publicStats ? PUBLIC_STATS_PRIVACY_LAST_UPDATED : PRIVACY_LAST_UPDATED}</p>

<div class="summary">
<p>${title} uses <strong>YouTube API Services</strong> to bring view counts from its own YouTube channel into its
${publicStats ? 'podcast statistics, and publishes totals from them on this website' : 'private podcast statistics'}. Only the podcast's team connects a YouTube account. Listeners and website visitors are never asked
to sign in with Google, and no YouTube data about them is collected.</p>
</div>

<h2>Who we are</h2>
<p>This website and its podcast analytics are run by ${podcast.author || title} using PodKit, podcast hosting
software. In this policy, "we" means the team behind ${title}.</p>

<h2>YouTube API Services</h2>
<p>When the channel owner connects YouTube, we use YouTube API Services under the
<a href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>. Google's handling of your information is
described in the <a href="https://policies.google.com/privacy">Google Privacy Policy</a>.</p>

<h2>What we access</h2>
<p>Signing in with Google grants two read-only permissions:</p>
<ul>
<li><code>youtube.readonly</code>: the channel's ID and name, and the list of its uploaded videos (video ID, title,
publish date and length).</li>
<li><code>yt-analytics.readonly</code>: daily view counts for each video, split by device type (mobile, computer,
tablet, TV, games console), and each video's views by country.</li>
</ul>
<p>We do not access or store email addresses, comments, subscriber lists, watch history, personal information about
viewers, or anything outside these two permissions. We cannot upload, edit or delete anything on the channel.</p>

<h2>How we use it</h2>
<ul>
<li>We match videos to podcast episodes and count each YouTube view alongside the episode's podcast downloads, so
the team can see an episode's total audience in one place.</li>
<li>View counts are refreshed every ${SYNC_INTERVAL_HOURS} hours.</li>
${publicStats
    ? html`<li>We publish view totals on this website, so that listeners, and potential sponsors or partners, can see how popular
the show is.</li>
<li>YouTube data is used only for these statistics. It is not used to target or serve advertisements, not sold, and not
used to train AI models.</li>`
    : html`<li>YouTube data is used only for these statistics. It is not used for advertising, not sold, and not used to train
AI models.</li>`}
</ul>

<h2>Who can see it</h2>
<ul>
${publicStats
    ? html`<li><strong>Anyone can see totals</strong> on our podcast page and each episode's stats page: an episode's downloads and
YouTube views added together, how many of them were YouTube views, how they changed over time and the types of device
used, plus the same totals for the whole show.</li>
<li>Everything else, including figures for individual videos and YouTube views by country, is visible only to the podcast
team's signed-in PodKit users.</li>`
    : html`<li>The statistics are visible only to the podcast team's signed-in PodKit users.</li>`}
<li>The team may connect its own AI assistant to PodKit (through the Model Context Protocol) to ask questions about
the podcast's statistics. The assistant receives the same view counts, only in answer to the team's own requests.</li>
<li>${publicStats ? 'Apart from those published totals, we' : 'We'} do not share YouTube data with anyone else. We do not let third
parties serve content or advertisements using it.</li>
</ul>

<h2>Storage and security</h2>
<ul>
<li>The data is stored in the podcast's PodKit database on Cloudflare, which runs this website, and is sent only over
encrypted HTTPS connections.</li>
<li>The Google access token is stored encrypted. Changing settings or viewing
${publicStats ? 'anything beyond the published totals' : 'the data'} requires a PodKit administrator or team account.</li>
<li>PodKit re-confirms with Google at least every ${AUTH_CHECK_INTERVAL_HOURS} hours that it is still allowed to
access the channel, and refreshes the video details at the same time.</li>
</ul>

<h2>Keeping and deleting data</h2>
<ul>
<li>We keep YouTube data only while the channel remains connected.</li>
<li><strong>Disconnecting in PodKit</strong> revokes our Google access and immediately deletes all stored YouTube
data: the video list and every imported view count.</li>
<li><strong>You can also revoke access at any time</strong> from your Google Account's
<a href="https://myaccount.google.com/connections">third-party connections</a> page (also reachable through
<a href="https://security.google.com/settings/security/permissions">Google security settings</a>). Once PodKit sees
that access is gone, it deletes the stored YouTube data within ${AUTH_LOST_PURGE_DAYS} days.</li>
<li>Backups made while the channel was connected may contain copies of this data until those backups are
deleted.</li>
</ul>

<h2>Google API Services User Data Policy</h2>
<p>Our use and transfer of information received from Google APIs follows the
<a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>,
including the Limited Use requirements.</p>

<h2>Contact</h2>
<p>For questions or complaints about this policy or our use of YouTube data, ${contact}. We'll reply as soon as we
can.</p>

<h2>Changes</h2>
<p>If we change how we use YouTube data, we'll update this page and the date at the top.</p>

<footer>
<p><a href="${home}">${raw('&larr;')} ${title}</a> · <a href="${SOURCE_URL}" rel="noopener"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" style="vertical-align:-.15em"><path fill="currentColor" d="${GITHUB_MARK_PATH}"/></svg> ${SOURCE_LABEL}</a></p>
<p><a class="bzwrd-credit" href="${CREDIT_URL}" rel="noopener" aria-label="Designed by bzwrd">Designed by <span class="bzwrd-credit__wm">bzwrd<span class="bzwrd-credit__caret" aria-hidden="true"></span></span></a></p>
</footer>
</main>
</body>
</html>`;
  return c.html(page, 200, { 'Cache-Control': 'public, max-age=3600' });
});
