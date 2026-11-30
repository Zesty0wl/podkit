# Changelog

Notable changes to PodKit for Cloudflare Workers. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

To update a deployment, see "Updating an existing deployment" in the README. Changes that need a database migration say so.

## Unreleased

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
