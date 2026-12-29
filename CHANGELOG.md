# Changelog

Notable changes to PodKit for Cloudflare Workers. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

To update a deployment, see "Updating an existing deployment" in the README. Changes that need a database migration say so.

## Unreleased

### Added

- **Episodes marked explicit automatically.** When a new transcript has strong language in it, PodKit turns on the episode's explicit label, which podcast apps ask for, and notes where in the activity log. It works for AssemblyAI, your own computer and uploaded files, in English. It never turns the label off, and leaves the show's own setting alone. On by default: turn it off under *AI & transcription*. Existing episodes are not checked. (2026-12-29)
- **Transcribe on your own Mac.** Under *AI & transcription*, turn on *Your own computer* to have episodes transcribed by a Mac you own, with no charge per episode. PodKit keeps the queue and the Mac collects work from it, so nothing on your network is opened up. It names the voices it knows from sample clips, skips long stretches of music, and holds back a transcript with gaps or repeated lines. *Transcribe automatically* queues any episode that has audio and no transcript. AssemblyAI still works, and you can choose per episode when both are set up. Setup: `tools/transcriber/README.md`. (2026-12-28)
- **Transcript upload links in MCP.** `create_transcript_upload` returns a private link, valid for 15 minutes and for one episode, that takes a WebVTT file by HTTP PUT. An AI assistant can now send a transcript file without typing it all out. (2026-12-28)
- **Sign in with Google, Apple or an emailed code. Needs migration 0008.** Admins choose which are on under *Users*, and can turn passwords off once they have signed in another way. Only people on the Users page can sign in. Everyone can connect accounts and see and sign out their devices on their *Account* page, and invites are emailed when email is on. All of it is off until you set it up. Started by [Chris Baldwin](https://github.com/chrisbaldwinmusic), who contributed Google sign-in. (2026-12-28)
- **A way back in.** `/admin/recover` lets whoever has the deployment's `SECRET_KEY` turn passwords back on and choose a new one. (2026-12-28)
- **Public download counts and episode stats (off by default).** Turn on *Download counts and stats* under *Website > Sections* to show each episode's downloads in the episode list and on the featured episode. The count opens a simple public page for that episode, for example for advertisers: downloads over time, growth against a typical episode, listening sources, podcast apps, devices, countries a short summary of the show, and a *Work with us* button for sponsors. The button emails the address in the feed unless *Sponsorship contact* sets another address or a web page. It uses the admin console's own queries, shares only totals, and caches them for up to 10 minutes. The page is linked only from the count, is hidden from search engines and the sitemap, and is a 404 while the setting is off. If YouTube is connected its views are included, and the YouTube privacy page says so while the setting is on; check that this suits your agreement with YouTube. (2026-12-23)
- **Footer links.** Every public page's footer links to PodKit on GitHub, with the GitHub logo, and carries the "Designed by bzwrd" credit. (2026-12-23)

### Changed

- **Riffology Vault album art is now off unless you ask for it.** It suits few shows, so its page, menu item, artwork picker and API only exist on deployments with `"vars": { "RIFFOLOGY_VAULT": "true" }` in their Wrangler config. Add that before updating if you use it; a saved key is kept either way. (2026-12-28)
- **Changing your email address** now needs a recent sign-in and, when PodKit can send email, a code from the new address. API tokens can no longer change an account's name, email or password. When an admin changes someone's email, that person is signed out and their connected accounts are removed. (2026-12-28)
- **YouTube privacy page.** While *Download counts and stats* is on, `/yt-privacy` says that view totals are published, what they include and who can see them. With the setting off, the wording is unchanged. (2026-12-23)

### Fixed

- **Speaker names after replacing a transcript over MCP.** `update_episode` kept the last transcript's speaker names, which could put them on the wrong people. They now come from the new file. (2026-12-28)
- **Transcribing over MCP when the website is on another address.** `transcribe_episode` gave AssemblyAI links on the show's public website, which failed if that address isn't served by PodKit. It now uses the address the request came to. (2026-12-28)
- **Website settings.** A long description no longer squashes the switch beside it. (2026-12-23)

### Changed

- **Listener privacy. Needs migration 0007.** Every download now has a listener ID such as `L-3f9a2c1e04b7`: a keyed hash of the IP address and app (user agent) made with the deployment's `SECRET_KEY`, which can't be turned back into an address. Raw IP addresses are deleted 24 hours after the request; each download keeps the listener ID, a coarse network (IPv4 /16 or the first three IPv6 parts) for the Networks view, and the country, city and network owner as before. Everyone, admins included, now sees listener IDs in the download log, the explorer, the bot and scraper check, MCP tools and AI reports; the masked form no longer shows the first three parts of the address. The download log search no longer matches IP addresses, and typing a listener ID into it shows that listener. Backups no longer include IP addresses. (2026-11-30)
- **"Listeners" now counts distinct listener IDs**, that is distinct IP address and app pairs, instead of distinct IP addresses, so listener figures may rise slightly where one address uses more than one app. Downloads are de-duplicated by listener ID; as before, that means once per episode, IP address and app each day. The bot and scraper check and the AI evidence brief now describe listeners rather than IP addresses. MCP analytics tools report `listeners` instead of `unique_ips`, and `get_download_log` takes a listener ID as `listener`. (2026-11-30)

### Added

- **Show IP address, for admins, within 24 hours.** In the download log, an admin signed in to the console can open a request from the last 24 hours and choose *Show IP address*, for example to look into misuse or exclude a scraper. Every reveal is written to the activity log with the admin, the listener ID and the episode (never the address). MCP's `get_download_log` with `include_full_ips` (admin tokens) adds addresses from the last 24 hours and is recorded the same way. (2026-11-30)
- **Privacy backfill.** After migration 0007, the 5-minute scheduled task starts a `privacy_backfill` job that gives past downloads listener IDs and networks, computed from their stored addresses, then deletes addresses older than 24 hours. It works through about 2,500 rows per step and takes a few minutes for 100,000 rows; listener counts for older days are too low until it finishes, and the download log shows how many rows are left. Imported Docker rows and restored backups are handled the same way. (2026-11-30)

### Fixed

- **Transcription of long episodes.** AssemblyAI now fetches the episode audio from a private, signed link that expires after 48 hours, instead of PodKit uploading the file to it. AssemblyAI's upload endpoint answered HTTP 413 for a 2-hour, 289 MB episode. The link is served straight from R2, supports range requests, works for drafts and isn't counted as a download. Uploading is still used when the admin runs on a local address that AssemblyAI can't reach. (2026-11-30)

### Changed

- **Checking speakers after transcription.** A new transcript now opens by itself with a "check who's who" prompt above the text, a one-tap button to swap the two speakers, and "Names look right" to dismiss it. A transcript that finished while you were elsewhere opens this way the next time you visit the episode, once per transcript. (2026-11-30)
- **Clearer publishing.** The Publish step shows a status badge (Published, Scheduled, Draft or Archived). After you publish, schedule, archive or move an episode to drafts, a banner stays on screen saying what happened, and an "Open episode page" link appears once the episode is live. A live episode with nothing changed no longer shows a greyed-out button that looked as if it still needed pressing. (2026-11-30)

## 1.0.0-alpha.1 (2026-11-27)

The first release of PodKit rewritten for Cloudflare Workers (Hono, D1, R2, Workflows, Images and Cron), replacing the Docker/Flask version, which is now [podkit-docker](https://github.com/Zesty0wl/podkit-docker).

### Added

- Podcast feed (a faithful port of the Docker feed, checked against the live feed), R2 media delivery and download counting with analytics dashboards.
- Admin console built with Kumo: setup and sign-in, users, show settings, episodes with resumable uploads and a step-based editor, backup and activity.
- Public website with one themeable design and presets, embed player, oEmbed, transcripts and SEO.
- MCP server (26 tools) and API tokens.
- Zen AI insights, an AI provider layer and AssemblyAI transcription with webhooks.
- Integrations: Omnipost social publishing, YouTube analytics, Podcast Index and Riffology Vault.
- Migration path from Docker PodKit: in-container exporter, resumable importer, feed verification and a runbook (MIGRATING.md).
- Legacy redirects for old URLs, such as a previous host's feed path.
- Hardening for public release: HTML sanitiser, restricted media keys, protected listener IPs, gated first-run setup, admin CSP, login and size limits; CI.

### Changed after the alpha (2026-11-27 to 2026-11-28)

- Admin redesign along HIG-aligned rules (DESIGN.md): System Settings-style groups, Octicons, a light/dark toggle, and redesigned analytics, integration, AI, episode and settings pages.
- Public site: a visitor light/dark switch, remembered per device and applied before first paint.
- App and bot detection uses all the OPAWG lists plus `lists/agents.json`, downloaded daily by every deployment, with an Apps and bots page to review them (migration 0006).
