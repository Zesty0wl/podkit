# Moving a Docker PodKit show to Cloudflare

This runbook moves a running Docker PodKit (Flask) show to PodKit on Cloudflare. Podcast apps keep the
same feed, the same episode GUIDs and the same enclosure URLs, so nothing is downloaded again, and the
public URLs keep working throughout.

The migration has three parts:

1. **Export** (`tools/migrate/export.py`). Runs inside the old container and writes a bundle directory
   into the data volume. It only reads the show's data.
2. **Import** (`npm run podkit-import`). Runs on any machine with Node 22 and pushes the bundle and the
   media files to the new Worker over HTTPS. Re-running it is safe, and it resumes where it stopped.
3. **Cut-over**. Points the public paths at the Worker, catches up the last few minutes of downloads
   with a small delta export, then locks the import.

Allow about an hour of hands-on time. Most of the elapsed time is the media upload: 18 GB for
Riffology, which takes about 25 minutes at 100 Mbit/s upload and 2 hours at 20 Mbit/s.

## Contents

- [Before you start](#before-you-start)
- [1. Create the Cloudflare side](#1-create-the-cloudflare-side)
- [2. Export from the old container](#2-export-from-the-old-container)
- [3. Import](#3-import)
- [4. Verify](#4-verify)
- [5. Cut-over](#5-cut-over)
- [6. Catch up and lock](#6-catch-up-and-lock)
- [7. After the move](#7-after-the-move)
- [Known instances](#known-instances)
- [What is not migrated](#what-is-not-migrated)
- [How times are converted](#how-times-are-converted)
- [Bundle format](#bundle-format)
- [Troubleshooting](#troubleshooting)

## Before you start

- **A Workers Paid plan.** The free D1 allowance is 100,000 rows written per day. Riffology's download
  history alone is larger than that, and the importer's batches assume the paid limit of 1,000 queries per
  request.
- **Node 22 or later** and a checkout of this repository with `npm ci` already run.
- **A shell on the Docker host** that can run `docker exec` against the show's container.
- **The public hostname's zone on Cloudflare.** riffology.co already is. For a dedicated podcast hostname
  (such as `podcast.example.com`), its zone must be on Cloudflare before you can add a Custom Domain.

Every command below is meant to be copied and pasted. Replace the values in angle brackets, such as
`<container>`, with your own. The examples use Riffology.

The bundle holds **plaintext API keys and listeners' IP addresses**. Copy it only over SSH, keep it
out of git (`.gitignore` already excludes `podkit-export*/`), and delete it once the migration is done.

## 1. Create the Cloudflare side

Each show gets its own Worker, D1 database and R2 bucket.

```sh
cd podkit
npx wrangler login
npx wrangler d1 create podkit-riffology           # note the database_id it prints
npx wrangler r2 bucket create podkit-riffology-media
```

Copy `wrangler.jsonc` to a per-show file such as `wrangler.riffology.jsonc` (files named
`wrangler.*.jsonc` are git-ignored, so keep a copy somewhere private) and select it for every command in
this shell:

```sh
cp wrangler.jsonc wrangler.riffology.jsonc
export PODKIT_CONFIG=wrangler.riffology.jsonc
```

Then edit the copy:

- `"name": "podkit-riffology"`
- `d1_databases[0]`: `"database_name": "podkit-riffology"` and `"database_id": "<id from above>"`
- `r2_buckets[0]`: `"bucket_name": "podkit-riffology-media"`
- `workflows[0]`: `"name": "podkit-riffology-jobs"`

Set the secret key in **your own terminal**. Without a TTY, `wrangler secret put` stores an empty value.

```sh
openssl rand -hex 32           # copy the output into your password manager first
npm run secret:put             # uses $PODKIT_CONFIG
```

`SECRET_KEY` encrypts every stored API key and signs sessions. If you lose it, all integrations must be
set up again.

Create the tables and deploy:

```sh
npm run db:migrate
npm run deploy                 # prints https://podkit-riffology.<account>.workers.dev
```

Open `https://podkit-riffology.<account>.workers.dev/admin/setup` and create the admin account. The form
asks for the deployment secret key: paste the `SECRET_KEY` you just generated. Only someone who deployed the
Worker knows it, so nobody else can claim the new instance first. **Use the same email address as your
account on the old instance.** The import then merges the old account into this one, so your existing MCP
tokens keep working and belong to you. Passwords need at least 10 characters.

Then go to **MCP server** (`/admin/mcp`), create an API token that is **not** read-only, and keep it in
your shell:

```sh
export PODKIT_URL=https://podkit-riffology.<account>.workers.dev
export PODKIT_TOKEN=pk_...     # an environment variable keeps it out of your shell history
npm run podkit-import -- status
```

`status` should report `"empty": true` and `"schema": {"ok": true}`.

## 2. Export from the old container

On the Docker host, from a checkout of this repository (or copy `tools/migrate/export.py` there):

```sh
docker exec -i <container> python - --out /var/lib/podkit/podkit-export < tools/migrate/export.py
```

The script runs with the container's own Python 3.11, duckdb and cryptography. It reads
`APP_SECRET_KEY` and `TZ` from the container's environment, decrypts the stored API keys, and
writes the bundle to `podkit-data/podkit-export/` on the host. It prints a summary like this:

```
PodKit export (full) of "Riffology: Iconic Rock Albums Podcast" -> /var/lib/podkit/podkit-export
  app 0.5.4, schema 21, time zone Europe/London (zoneinfo)
  episodes                 97
  downloads_media          ...
  media: 1,234 files, 18.02 GB (1,234 hashed, 0 reused from the last export)
  secrets exported: ai_settings.anthropic_api_key, youtube.client_secret, ...
  not migrated: cloudflare settings (not needed on Cloudflare)
```

Read every `WARNING`:

- **"Could not decrypt …"** means `APP_SECRET_KEY` in the container does not match the key that
  encrypted the value. That secret is skipped; enter it again in the new admin after the import.
- **"Episode N is scheduled for …"** lists episodes that have not gone live yet. They are released at
  the same moment as on the old instance, but their pubDate is written in true UTC (see
  [How times are converted](#how-times-are-converted)).
- **"Referenced media file is missing"** means the old feed already pointed at a file that does not exist.

Useful options:

| Option | Use |
|---|---|
| `--no-hash` | Skip the SHA-256 of each media file (faster; the importer then compares sizes only). |
| `--no-media` | Skip the media list (data only). |
| `--since <ISO time>` | Delta export, used in step 6. |
| `--timezone <IANA zone>` | Only needed if the container did not run with `TZ=Europe/London`. |
| `--no-secrets` | Don't decrypt anything. |

Running the export again into the same directory is quick: file hashes are reused for unchanged files.

## 3. Import

Copy the bundle to the machine that will run the importer:

```sh
rsync -av --partial <server>:<path>/podkit-data/podkit-export/ ~/podkit-export-riffology/
```

The importer also needs the media files. There are two ways to provide them:

- **Copy them** next to the bundle (`rsync` resumes too):
  ```sh
  rsync -av --partial <server>:<path>/podkit-data/media/ ~/podkit-export-riffology/media/
  ```
- **Run the importer on the Docker host itself** (Node 22 plus this repository) and point it at the live
  media folder with `--media-dir <path>/podkit-data/media`. This avoids an 18 GB copy.

Then run the import:

```sh
npm run podkit-import -- import ~/podkit-export-riffology
```

The importer works through these steps:

1. **Preflight.** Checks that the target is empty or already holds this show, that its schema is
   current, and that every bundle file matches its checksum.
2. **Data.** Imports the show, settings, users, API tokens, episodes, AI history, YouTube videos, social
   posts and downloads, in batches that fit D1's limits. Every write is an upsert, so running the import
   again changes nothing. Download rows carry their old DuckDB id, and rows already imported are skipped.
3. **Media.** Lists what R2 already has and skips files of the same size and SHA-256. Small files go up
   in one request. Larger files use 32 MiB R2 multipart parts, 4 files at a time, with a progress bar.
   If the upload stops (Ctrl-C, network, laptop lid), **run the same command again**: finished files
   are skipped, and partly uploaded files resume from their last part, which is recorded in
   `.import-state.json` in the bundle.
4. **Password links.** Old password hashes cannot be checked on Workers, so imported users have no
   password. The first run prints a one-time link for each of them, valid for 7 days. Send each person
   only their own link. `npm run podkit-import -- invites` makes fresh links; the earlier ones then
   stop working. Your own account keeps the password you set in step 1.
5. **Finish.** Links download rows to episodes, lists any media the episodes refer to that R2 lacks,
   and lists scheduled episodes.

Imported download rows arrive with their IP addresses and no listener ID. Within five minutes of the
import, the Worker's scheduled privacy scrub gives them listener IDs (a larger import starts the
`privacy_backfill` job) and deletes every address older than 24 hours, as for any other download
(see "Listener privacy" in the README).

What the data import does on the way:

- **Secrets** are encrypted again with this Worker's `SECRET_KEY` and stored as `{"$enc": …}`, never
  in plaintext. They use the field names each integration reads:
  - The AI keys lose the `_enc` suffix: `ai_settings.anthropic_api_key`, `ai_settings.openai_api_key`,
    `ai_settings.assemblyai_api_key`.
  - These keep their old names: `social_settings.omnipost.api_token_enc`, `youtube.client_secret_enc`,
    `youtube.refresh_token_enc`, `vault.api_key_enc`.
  - The flat `podcastindex_api_key`, `podcastindex_api_secret` and `podcastindex_feed_id` become one
    `podcastindex` document (`{api_key, api_secret, feed_id}`, with both keys encrypted).
    `podcastindex_last_ping` stays a row of its own.
- **Settings** keep their old top-level keys, one row each (for example `distribution_apple_url`,
  `analytics_qwa_site`, `itunes_show_id`, `ai_settings`, `youtube` (including `row_format`), `mcp`).
  Leftover native X/Bluesky credentials (`social_settings.x`, `.bluesky`) are not imported.
- **Dropped settings.** The `cloudflare` settings (cache purging) are not imported, because nothing caches
  in front of the Worker. Their zone and domain are reported.
- **Paused integrations.** Omnipost publishing, the social back-catalogue autopilot and YouTube view
  imports are **paused** in the new instance, so the old and new instance can't both post or sync. Step 6
  switches them back on.
- **Website theme.** `website_theme` becomes `podcast.theme = legacyThemeConfig(website_theme)`
  (`src/shared/theme.ts`). For Riffology this also restores the masthead, navigation, footer and Remark42
  comments. The theme is left alone if you have already restyled the site in the new admin.
- **Artwork versions.** The old feed added `?v=<file mtime>` to artwork URLs. The import keeps those
  numbers (`episodes.meta.artwork_version` and the `feed` setting) so every artwork URL stays the same.
- **Transcript glossary.** For Riffology (old theme `riffology`), the corrections that lived in the old
  code (`app/transcript_glossary.py`) are written to the `transcript_glossary` setting, taken from
  `LEGACY_RIFFOLOGY_GLOSSARY` in `src/worker/integrations/assemblyai/glossary.ts`. Use `--glossary` or
  `--no-glossary` to override this. Other shows get no glossary.
- **Speaker names.** Old transcripts stored speaker names as a list (`names: ["Chris", "Neil"]` for
  speakers A and B). They become `transcript_speakers.mapping` (`{A: "Chris", B: "Neil"}`).
- **MCP tokens.** Both apps store the SHA-256 hex of the raw token, so existing MCP clients keep working.

Re-running `import` is always safe. Use `data <bundle>` or `media <bundle>` to repeat one half.

## 4. Verify

Compare the new feed with the live one, item by item:

```sh
npm run podkit-import -- verify --old-feed https://riffology.co/feed.xml ~/podkit-export-riffology
```

The new feed is read from `$PODKIT_URL/feed.xml`. Its links already use the show's public base URL
(`https://riffology.co`), so the two feeds should be identical. `verify` compares the channel title,
`podcast:guid`, the `<itunes:image>` and `<image>` URLs (including `?v=`) and `itunes:new-feed-url`. For
every episode, it compares the GUID, title, enclosure URL, enclosure length, pubDate and artwork URL.
Given the bundle, it also checks that every media file is in R2 with the right size.

**Any ERROR line blocks the cut-over.** Notes are informational only, for example the same pubDate
written in a different format.

Also look over the new admin: Episodes, Analytics (the history should match the old dashboard), Website
(open `$PODKIT_URL/podcast`), Users, and Integrations. Enter any secret that could not be decrypted.

## 5. Cut-over

Leading up to the cut-over:

- **Freeze content** on the old instance: no new episodes or edits.
- **Run a final sync.** Run the export (step 2) and `npm run podkit-import -- import <bundle>` again, and
  note the time you started the export. Both runs are quick now: unchanged media is skipped and download
  rows already imported are skipped. Run `verify` once more.

### Shows on part of another site's domain (Riffology)

On riffology.co, only these paths belong to PodKit: `/feed.xml`, `/media/*`, `/cdn/*`, `/podcast*`,
`/episode/*`, `/embed/*`, `/oembed`, `/static/*` and `/yt-privacy`. The public footer links to
`/yt-privacy` when YouTube is connected. The rest of the domain is a separate website. Use **Worker
routes** for exactly those paths. Add them to `wrangler.jsonc`:

```jsonc
"routes": [
  { "pattern": "riffology.co/feed.xml", "zone_name": "riffology.co" },
  { "pattern": "riffology.co/media/*", "zone_name": "riffology.co" },
  { "pattern": "riffology.co/cdn/*", "zone_name": "riffology.co" },
  { "pattern": "riffology.co/podcast*", "zone_name": "riffology.co" },
  { "pattern": "riffology.co/episode/*", "zone_name": "riffology.co" },
  { "pattern": "riffology.co/embed/*", "zone_name": "riffology.co" },
  { "pattern": "riffology.co/oembed*", "zone_name": "riffology.co" },
  { "pattern": "riffology.co/static/*", "zone_name": "riffology.co" },
  { "pattern": "riffology.co/yt-privacy", "zone_name": "riffology.co" }
],
```

The admin console needs a hostname of its own, because the website owns `/admin` and `/assets` on
riffology.co. Give the console the old admin hostname as a **Custom Domain**, so that bookmarks and the
YouTube OAuth redirect stay the same:

```jsonc
  { "pattern": "podkit.riffology.co", "custom_domain": true }
```

A Custom Domain can only be created when no DNS record exists for that name. In the dashboard
(**riffology.co → DNS**), delete the existing `podkit` record that points at the Docker host, then
deploy straight away:

```sh
npm run deploy
```

Routes take effect at Cloudflare's edge within seconds. Because riffology.co is already proxied, there
is no DNS propagation and no gap in service. Requests in flight finish on the old container; new ones
reach the Worker.

### Shows on a dedicated hostname (podcast.example.com)

When the whole hostname belongs to PodKit (as with `podcast.sonicboom.org.uk` and
`podcast.circularity.org`), use a **Custom Domain** for it, and no routes:

```jsonc
"routes": [{ "pattern": "podcast.example.com", "custom_domain": true }],
```

Delete the hostname's existing DNS record, then run `npm run deploy` at once. The admin console is then
at `https://podcast.example.com/admin`.

### Right after switching

```sh
curl -sI https://riffology.co/feed.xml | grep -i -E 'server|cf-ray|etag'     # served by the Worker
curl -sI https://riffology.co/media/<an episode>.mp3 | head -5                 # 200, Accept-Ranges
```

Then, on the **old** admin, switch off social posting (Omnipost and the back-catalogue autopilot) and the
YouTube view import, so the old instance stops acting on its own. Reach the old admin on the Docker host's
local port, for example `http://<server>:5021`, because its hostname now points at the Worker.

## 6. Catch up and lock

Until the switch, the old container kept counting downloads. Export the rows that changed since the
final sync started, then import them:

```sh
docker exec -i <container> python - --since <final sync export time, e.g. 2026-12-01T09:00:00Z> \
  --out /var/lib/podkit/podkit-export-delta < tools/migrate/export.py
rsync -av <server>:<path>/podkit-data/podkit-export-delta/ ~/podkit-export-riffology-delta/
npm run podkit-import -- import ~/podkit-export-riffology-delta
```

A delta bundle contains these rows:

- **Download rows.** Rows already imported are skipped automatically, so an early `--since` is harmless.
- **Social posts and YouTube videos** changed since `--since`.
- **YouTube view rows** for the last 15 days, which replace the earlier copies.

Once the old container's `downloads.log` has stopped growing, the move is complete. Lock the import:

```sh
npm run podkit-import -- finish --lock
```

`finish --lock` does two things:

- It switches the paused integrations back to how the old instance had them, so the new instance takes
  over social posting and the hourly YouTube sync.
- It closes `/api/import` on this deployment for good.

You can then delete the import API token on the MCP page.

## 7. After the move

- **Keep the old container for a week.** Leave it untouched, unreachable from the public hostnames, as a
  fallback. To roll back, remove the routes or Custom Domain and recreate the old DNS record.
- **YouTube.** If the admin hostname changed (for example from `podkit.riffology.co` to a `workers.dev`
  address), add the callback URL shown on the new YouTube page to the OAuth client's redirect URIs in
  Google Cloud Console. If the hostname stayed the same, nothing changes there.
- **The consent screen's privacy-policy URL** (Google Cloud Console → OAuth consent screen) must point
  at whichever host now serves `/yt-privacy`: `https://riffology.co/yt-privacy` with the routes above,
  or `https://<podcast hostname>/yt-privacy` for a Custom Domain show. Open it once to check it loads.
- **AssemblyAI** needs nothing. Its webhook URL is sent with each transcription request.
- **Podcast Index** pings and **Omnipost** keep their stored keys, so test each one from its admin page.
- **Remove the old cache setup.** Delete the old `PodKit:` cache rules in the riffology.co zone (**Caching
  → Cache Rules**) and revoke the Cloudflare API token the old app used for cache purging.
- **Decommission.** After a week:
  ```sh
  docker compose -f <path>/docker-compose.yml down
  tar -C <path> -czf podkit-riffology-final.tar.gz podkit-data   # keep this archive somewhere safe
  ```
  Then delete the export bundles (`podkit-data/podkit-export*` and your local copies), because they
  contain secrets.

## Known instances

| Show | Old version | Hostname | Cut-over |
|---|---|---|---|
| Riffology | 0.5.4, schema 21 | riffology.co (paths) + podkit.riffology.co (admin) | Worker routes + Custom Domain |
| Sonic Boom | 0.1.62, schema 12 | podcast.sonicboom.org.uk | Custom Domain |
| Circularity | 0.1.62, schema 12 | podcast.circularity.org | Custom Domain |

**Current version (0.5.x, schema 21).** Everything above applies: social posts, MCP API tokens, YouTube
videos and views, Vault and Podcast Index settings.

**Older 0.1.x (schema 12).** These versions have no `social_post`, `api_token` or `youtube_video` tables
and fewer podcast columns (`guid`, `podcast_type`, feed redirect). The exporter detects which tables and
columns exist, so those parts of the bundle are simply empty. Points to check:

- The AssemblyAI key may live only in the container's `.env` (`ASSEMBLYAI_API_KEY`). The exporter picks
  it up from the environment.
- Episodes without a stored GUID get the permalink the old feed used (`<base_url>/episode/<slug>`), so
  their GUIDs don't change.
- Sonic Boom's feed sends enclosures through OP3 (`https://op3.dev/e/…`). The `op3_enabled`/`op3_prefix`
  settings are imported, and `verify` compares the full prefixed URLs.
- No MCP tokens exist, so nothing needs revoking.
- Without a riffology theme, no transcript glossary is seeded.
- The time conventions below were confirmed in the 0.5.4 source and the Riffology data. For 0.1.x,
  `verify` is the check: compare each pubDate, and look at the hourly chart around a recent episode's
  release.

## What is not migrated

| Item | Why |
|---|---|
| `GeoLite2-City.mmdb` | Cloudflare provides each request's country, region, city and network. |
| `downloads.log`, `logs/`, container logs | Every counted request is already in DuckDB and imported. The new app logs to its Activity page and Workers Logs. |
| `backups/` | Old SQLite backups. Keep them with the final archive; the new admin has its own backups. |
| `stats.db`, `download_log` table | Earlier stats stores, replaced by DuckDB. |
| DuckDB caches (`episode_stats_cache`, `daily_stats_cache`, `episode_guid_map`, `log_position`) | Derived data; the new stats are computed from `downloads`. |
| `op3_history.json` | A local cache of OP3 figures; the data itself lives at op3.dev. |
| Password hashes and sessions | Werkzeug hashes can't be checked on Workers. Users set a new password from their link and sign in again. |
| `cloudflare` settings (cache rules, purge token) | Nothing caches in front of the Worker, so there is nothing to purge. |
| Secrets the export could not decrypt | Listed in the export warnings. Enter them again in the admin. |

## How times are converted

PodKit on Cloudflare stores UTC (`2026-11-27T12:00:00Z`) and uses `podcast.timezone` for day buckets
and display. The old container ran with `TZ=Europe/London`, and the old code mixed `datetime.utcnow()`
and `datetime.now()`. Each field was checked against the 0.5.4 source and the Riffology data:

| Field | Old meaning | Evidence | Import |
|---|---|---|---|
| `created_at`, `updated_at`, `user.last_login`, `api_token.last_used_at`, `zen_*`, podcast timestamps | UTC | Model defaults and writers use `datetime.utcnow()` (`models.py`, `blueprints/mcp.py:98`, `routes.py:318`) | as is, plus `Z` |
| `episode.published_at` | **Mixed.** "Publish now" writes `utcnow()` (`routes.py:1137`); scheduling stores the London wall-clock time typed in the form or MCP (`routes.py:1141`, `mcp_tools._parse_datetime`); the scheduler releases at local time (`scheduler.py:61`, `datetime.now()`). Riffology's 05:00 episodes have `updated_at` 04:00:38 UTC (BST), so they went live at 05:00 London. | The feed always printed the stored value as `+0000` (`podcast_feed/utils.py`); live feed: DB `2026-10-19 05:00:00` → `<pubDate>Mon, 19 Oct 2026 05:00:00 +0000` | **Already live: as is, plus `Z`**, so every pubDate podcast apps have seen stays identical. **Still scheduled: London → UTC**, so the episode goes live at the same moment the old scheduler would have released it (its first pubDate then reads true UTC, e.g. 04:00 +0000 in summer). |
| `social_post.scheduled_at`, `posted_at` | London local, "same as episode.published_at" (model comment); the composer copies `episode.published_at` into `scheduled_at` (`blueprints/social.py:335`) | The due check uses `datetime.now()` (`social_service.py:1032`); `posted_at = datetime.now()` (`:895`) | London → UTC, the same rule as still-scheduled episodes, so a post and its episode still go out together at the moment the old app would have sent them |
| `youtube_video.published_at` | UTC | From the YouTube API, `Z` stripped (`youtube_service._parse_iso`) | as is |
| `youtube` settings `last_sync_at`, `last_error_at`, `last_auth_check_at`, `auth_lost_at` | London local | `datetime.now().isoformat()` (`youtube_service.py:517,572`) | London → UTC |
| DuckDB `downloads.timestamp`, `date`, `hour` | **London local** | Log lines are written with `datetime.now()` but labelled `+0000` (`routes.py:2270,2338`). The parsers drop the offset without converting (`stats_processor.py:124`, `stats_parser.py:56`). In the sample, `hour`/`date` always equal the timestamp's own hour and date, and the first downloads of the 05:00 BST (04:00 UTC) releases appear at 05:06–05:07, minutes after go-live. | London → UTC. `date`/`hour` are recomputed in `podcast.timezone` (the same values). In the autumn hour that occurs twice, rows are told apart by insert order: a jump back in time means the clocks have gone back. |
| YouTube view rows | Synthetic: YouTube reports whole days (US Pacific), and the old app spread each day's views over 24 local hours, one row per view | `youtube_service.build_view_rows` | One row per view: `source: "youtube"`, `views: 1`, `filename` `youtube:<video id>` as before (the new YouTube sync replaces rows by that name and date range). `date`/`hour` are kept, and `ts` is converted London → UTC. |

The exporter uses Python's `zoneinfo` where the tz database is available. On a bare `python:alpine`
image without `tzdata`, it falls back to a built-in UK rule (summer time from 01:00 UTC on the last
Sunday of March to 01:00 UTC on the last Sunday of October). `tools/migrate/test_export.py` checks the
fallback against `zoneinfo` every 30 minutes over three years.

## Bundle format

Format version 1. One directory:

| File | Contents |
|---|---|
| `manifest.json` | `format` (`podkit-export`), `format_version`, `kind` (`full`/`delta`), `created_at`, `since`, `youtube_from`, `source` (`app_version`, `schema_version`, `timezone`), `show` (`title`, `base_url`, `guid`), `counts`, `dropped_settings`, `secret_names`, `warnings`, `files` (SHA-256, bytes and rows of every other file) |
| `podcast.json` | The show in the new column names, plus `website_theme`, `artwork_version` and `timezone` |
| `settings.json` | `settings` (old documents with `*_enc` fields removed), `secrets` (`[{path, name, value}]`, **plaintext**), `dropped` |
| `episodes.jsonl` | One episode per line: same `id`, GUID, slug and media keys, plus `meta.artwork_version` |
| `users.jsonl` | `id`, `username`, `email`, `role`, `is_active`, `last_login_at`, `created_at`, `created_by` (no password hashes) |
| `api_tokens.jsonl` | `token_hash` (SHA-256 hex of the raw `pk_…` token), `token_prefix`, `user_id`, `read_only`, `revoked`, … |
| `zen_responses.jsonl`, `zen_prompts.jsonl`, `social_posts.jsonl`, `youtube_videos.jsonl` | Rows in the new column names, times in UTC |
| `downloads.jsonl.gz` | Media rows in DuckDB id order (`lid` = old id, used to skip rows already imported), then YouTube rows (`source: "youtube"`, `views: 1`, `filename: "youtube:<video id>"`) |
| `media.jsonl` | `key` (path under `media/`, which becomes the R2 key), `size`, `mtime`, `sha256`, `content_type`, `referenced` |

A delta bundle has only `manifest.json`, `downloads.jsonl.gz`, `social_posts.jsonl` and
`youtube_videos.jsonl`.

The server side is `/api/import` (`src/worker/api/import.ts`). It accepts admin API tokens only (never a
browser session) and is closed for good by `finish --lock`.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Could not open stats_duckdb.db read-only` | The app was writing stats at that moment. Run the export again. |
| `The target already has a show … that does not match` | You are pointing at the wrong Worker. Use `--force` only when you really mean to merge. |
| A media upload fails part-way | Run the same command again: it resumes. If R2 has expired the multipart upload (after about a week), the file starts again automatically. |
| `verify` shows `?v=` differences | The artwork file's modification time changed after the export (for example, it was copied without `-a`). Export again from the original data. |
| A user lost their link | `npm run podkit-import -- invites` (before locking), or **Users → Send reset link** in the admin. |
| `410 Import is locked` | The import is finished. Make further changes in the admin console. |

To test the exporter (Python 3.11 with duckdb 1.1.3 and cryptography, as in the image):

```sh
uv venv --python 3.11 .venv-migrate && VIRTUAL_ENV=.venv-migrate uv pip install duckdb==1.1.3 cryptography
.venv-migrate/bin/python -m unittest tools/migrate/test_export.py -v
```

`test/import.test.ts` covers the import API with the bundle in `test/fixtures/import/`, which the real
exporter produced: `python tools/migrate/test_export.py --make-fixture test/fixtures/import`.
