# PodKit

**Podcast hosting that runs entirely on your own Cloudflare account.** One Worker serves your RSS
feed, audio, public website and admin console. D1 holds the data, R2 holds the media, and
Workflows run the background jobs. There are no servers to maintain, and listeners download from
Cloudflare's network.

![The PodKit dashboard: downloads for the last 30 days, a daily chart with episode releases marked, and a "Worth knowing" list of spikes, dips and trends](docs/screenshots/dashboard.webp)

[Features](#features) · [Screenshots](#screenshots) · [What it costs](#what-it-costs) · [Deploy](#deploy)

## Features

- **A standards-compliant feed** at `/feed.xml`: Apple Podcasts and Spotify tags, Podcasting 2.0
  (GUID, transcripts, persons, soundbites, location, funding, locked), OP3 and Podtrac prefixes,
  scheduled publishing, feed redirects and `itunes:new-feed-url` for moving hosts.
- **Fast media delivery** from R2, with range requests for seeking.
- **Listener analytics** built in:
  - IAB-style counting of unique downloads, with app recognition and bot filtering from the
    OPAWG podcast lists plus PodKit's own additions, both updated daily from GitHub. The *Apps and
    bots* page shows when they were last checked and can re-apply new lists to past downloads.
  - Platforms and devices, countries and cities.
  - Listeners counted by a pseudonymous listener ID; listener IP addresses are deleted after 24 hours
    (see [Listener privacy](#listener-privacy)).
  - Launch curves, an episode heat table and a stats explorer.
  - Optional YouTube views counted alongside the audio downloads.
- **A themeable public website** with a show page, episode pages with searchable transcripts, an
  embeddable player, oEmbed, SEO and structured data, and optional Remark42 comments and privacy-friendly
  analytics. One design is restyled by theme tokens; presets are included.
- **Public download counts** (optional, off by default): each episode's downloads in the episode list,
  opening a simple stats page that advertisers can view. Turn it on under *Website > Sections*.
- **An admin console:**
  - Episode editor with resumable uploads of any size.
  - Show settings and distribution links.
  - Users with admin, editor and reporter roles.
  - Activity log and backups.
- **Optional integrations:**
  - **AI insights ("Zen")**: performance reports and episode recommendations from your stats, plus
    AI-written show notes. Works with Anthropic or OpenAI keys.
  - **Transcription** with AssemblyAI, or free on your own Mac: speaker labels, a glossary, and VTT output.
  - **Social publishing** to Bluesky, X, Threads, Facebook and Instagram through an Omnipost
    instance (a self-hosted social publishing service), with a back-catalogue autopilot.
  - **Podcast Index** registration, with update pings when episodes go live.
  - **An MCP server** at `/mcp`, so AI assistants can query analytics and manage episodes using scoped API tokens.

One deployment hosts one show. To run several shows, deploy one Worker per show, each with its own D1 database and R2 bucket.

## Screenshots

These are from [Riffology](https://riffology.co/podcast), a podcast about classic rock albums that runs on PodKit.

### Your show's website

| Show page | Episode page |
| --- | --- |
| ![Show page with artwork, description, and links to Apple Podcasts, Spotify and other apps](docs/screenshots/show-page.webp) | ![Episode page with a player, download, subscribe, share and embed buttons, and show notes](docs/screenshots/episode-page.webp) |

**Themes with a live preview.** Start from a preset, fine-tune it, and check it on desktop and phone, in light and dark.

![Website settings: theme presets beside a live preview of the show page](docs/screenshots/website-themes.webp)

### Analytics

**Know your audience.** Countries, apps, devices and episodes, for any period.

![Analytics: a world map and ranked lists of countries, episodes, apps and device types](docs/screenshots/audience.webp)

**Compare launches.** See how a new episode is doing against your typical release, hour by hour.

![Episode launches: a new episode's cumulative downloads against the typical release, above a table of every episode](docs/screenshots/launches.webp)

**Share the numbers.** Optional public stats pages show sponsors how popular each episode is.

![Public episode stats page with total, first 24 hours, first 7 days and last 7 days, and a chart of downloads per day](docs/screenshots/public-stats.webp)

### Publishing and insights

**Step-by-step episode editor.** Artwork, audio, transcript, show notes and publishing in one place.

![Episode editor with steps for title and artwork, audio, transcript and notes, details and publish](docs/screenshots/episode-editor.webp)

**Zen insights.** Optional AI reports that explain your downloads and suggest what to record next.

![Zen insights: a summary of the latest report with typical and best episode figures](docs/screenshots/zen-insights.webp)

## What it costs

PodKit fits comfortably in Cloudflare's **Workers Paid** plan ($5 a month), which covers Workflows and
D1 limits that suit a busy show. R2 storage is $0.015 per GB-month after the first 10 GB, and R2 has
**no egress fees**, so popular episodes don't cost more to serve. A show with 20 GB of audio and a few
thousand downloads a day typically costs the base $5 plus a few pence.

## Deploy

You need Node 22+, a Cloudflare account and, for a custom hostname, a zone on Cloudflare.

```sh
git clone https://github.com/Zesty0wl/podkit.git
cd podkit
npm ci

# Per-show config (git-ignored). Edit the name, database id, bucket name and workflow name.
cp wrangler.jsonc wrangler.myshow.jsonc
export PODKIT_CONFIG=wrangler.myshow.jsonc

npx wrangler login
npx wrangler d1 create podkit-myshow          # put the printed database_id in your config
npx wrangler r2 bucket create podkit-myshow-media

openssl rand -hex 32                          # save this somewhere safe: you need it once more below
npm run secret:put                            # paste it; it encrypts stored API keys and signs sessions

npm run db:migrate
npm run deploy
```

Open `https://<worker>.<account>.workers.dev/admin`. The first visit creates the admin account. It
asks for the `SECRET_KEY` you just set, which proves you deployed this Worker, so nobody who finds
the address first can claim it. Then you can start a new show or **import an existing one from its
RSS feed** (any host: Buzzsprout, Libsyn, Podbean and so on). The import keeps your episodes' GUIDs
and publish dates.

Then:

1. Add a **Custom Domain** (for example `podcast.example.com`) to the Worker in the Cloudflare dashboard.
2. Set the **public URL** under *Show settings*. The feed and every link use it.
3. Submit `https://podcast.example.com/feed.xml` to Apple Podcasts, Spotify and the rest, or use
   `itunes:new-feed-url` and the feed redirect to move an existing show.

If your podcast lives on part of another site's domain (for example `example.com/podcast`), add Worker
routes for just the podcast paths instead. [MIGRATING.md](MIGRATING.md#5-cut-over) lists them.

## Updating

```sh
git pull
npm ci
export PODKIT_CONFIG=wrangler.myshow.jsonc
npm run db:migrate      # applies any new database migrations; safe to run when there are none
npm run deploy
```

Run the migration before deploying: new code may expect new tables. Then reload any admin console
tabs that were open, because they keep running the version they loaded until they're reloaded.

`npm run db:migrate` runs `wrangler d1 migrations apply DB --remote` against the database in your
`PODKIT_CONFIG` file, applying each file in `migrations/` that the database hasn't seen yet, in order.
[CHANGELOG.md](CHANGELOG.md) says which releases add a migration and whether anything runs afterwards
(for example the listener-privacy backfill after migration 0007).

## Listener privacy

PodKit keeps as little about listeners as the stats need.

- **Listener IDs.** Each download is stored with a listener ID such as `L-3f9a2c1e04b7`: a keyed
  hash (HMAC-SHA256 with your `SECRET_KEY`) of the IP address and the app's user agent. The same
  device and app keep the same ID, so downloads are de-duplicated by it and *Listeners* counts
  distinct IDs, but nobody can turn an ID back into an address without the key.
- **IP addresses are deleted after 24 hours.** The raw address is kept for a day so an admin can look
  into misuse, then a scheduled task blanks it. Each download also keeps a coarse network (the first
  two parts of an IPv4 address, the first three of IPv6) for the *Networks* view, plus the country,
  region, city and network owner that Cloudflare reports.
- **Nobody sees addresses by default, admins included.** The download log, explorer, bot and scraper
  check, MCP tools and AI reports show listener IDs. An admin signed in to the console can open a
  request from the last 24 hours in the download log and choose *Show IP address*; each time, the
  activity log records who did it, for which listener and episode (not the address). For MCP, an
  admin token's `get_download_log` with `include_full_ips` adds addresses from the last 24 hours and is
  recorded the same way.
- **Backups never include IP addresses**, and imported or restored rows get listener IDs (and lose
  any address older than a day) within minutes.

Changing `SECRET_KEY` gives every listener a new ID from then on, so listener counts that span the
change count returning listeners twice. Keep the key for the life of the show.

## App and bot detection

Every download is matched against two lists to work out which app it came from and whether it's a bot.
Bots are recorded but never counted.

- **[OPAWG's podcast user-agent lists](https://github.com/opawg/user-agents-v2)**: the podcast
  industry's shared lists of apps, bots, HTTP libraries and devices.
- **PodKit's additions** in [`lists/agents.json`](lists/agents.json): bots OPAWG doesn't list yet,
  scraper networks, and how OPAWG's app names map onto PodKit's platform names.

Each deployment downloads both from GitHub once a day and checks them before use. A list that fails
the checks (broken patterns, a sudden drop in entries, or a change that would turn well-known apps like
Apple Podcasts or Spotify into bots) is ignored, and the previous one stays in use. Copies built into
the Worker cover the first start and any GitHub outage.

The *Apps and bots* page under *System* shows when each list was last checked and changed, any
failed check, and the user agents still counted as *Other*. When the lists change, an admin can
preview the effect on past downloads and then re-check them, so history follows the same rules.
[lists/README.md](lists/README.md) explains how to add a bot or app.

## Moving from Docker PodKit

Earlier versions of PodKit ran as a Docker container. [MIGRATING.md](MIGRATING.md) is a step-by-step
runbook:

- An export script runs inside the old container.
- A resumable importer pushes the data and media to the new Worker.
- A verify step proves the new feed matches the old one item by item.
- The cut-over loses no downloads and triggers no re-downloads in podcast apps.

## Integrations

| Integration | Where to set it up | What you need |
|---|---|---|
| AI insights and show notes | *AI & transcription* | An Anthropic or OpenAI API key |
| Transcription with AssemblyAI | *AI & transcription* | An AssemblyAI API key |
| Transcription on your own Mac | *AI & transcription* | A Mac with Apple silicon and oMLX: see [tools/transcriber](tools/transcriber/README.md) |
| Social media | *Social media* | An Omnipost instance and API token |
| YouTube views | *YouTube* | A Google Cloud OAuth client with the YouTube Data and Analytics APIs enabled. Use the redirect URI shown on the page. |
| Sign-in with email, Apple or Google | *Users* | See [Signing in](#signing-in). |
| Podcast Index | *Podcast Index* | A free API key from podcastindex.org |
| MCP server | *MCP server* | Nothing; create a token there |

API keys are encrypted at rest with your `SECRET_KEY`, and the console never shows them in full again.

### Signing in

PodKit starts with passwords. Under *Users*, an admin can also turn on emailed codes, Apple and Google, in
any combination, and then turn passwords off. Whichever you choose, only people on the *Users* page can
sign in: signing in never creates an account.

- **Emailed codes** send a six-digit code and a link, which work once and last 15 minutes. PodKit then
  emails invites too. Set up a domain for
  [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/),
  uncomment `send_email` in your Wrangler config and deploy, then enter the sender address under *Users*.
  Emailing anyone needs the Workers Paid plan; on the free plan Cloudflare only delivers to addresses you
  have verified in your account.
- **Google** needs an OAuth client of type Web application, with the redirect URI shown on the page.
- **Apple** needs a paid Apple Developer membership: a Services ID with Sign in with Apple turned on, the
  domain and return URL shown on the page, and a key with Sign in with Apple turned on. It only works over
  https.

The first time someone uses Google or Apple, PodKit matches the email address, but only when Google or
Apple runs that mailbox (Gmail, Google Workspace or iCloud). Everyone else, including people using Hide My
Email, connects the account from their invite or their *Account* page. After that PodKit goes by the
account itself, so later changes of email address don't matter.

Suspending someone's Google or Apple account doesn't end a session that is already open. Deactivate them
on the *Users* page to shut everything off straight away.

**Locked out?** Open `/admin/recover` and enter the deployment's `SECRET_KEY` and an admin's email address.
It turns passwords back on and lets you choose a new one.

To connect an AI assistant to the MCP server:

```sh
claude mcp add --transport http podkit https://podcast.example.com/mcp \
  --header "Authorization: Bearer pk_..."
```

Tokens act as the user they belong to: reporters get analytics tools, editors also get episode tools,
and admins also get settings tools. A read-only token is limited to analytics. Managing users, MCP
tokens and backup restores always needs an admin signed in to the console; tokens can't do those.
Tokens survive password changes and resets, so revoke them on the *MCP server* page if one may have
leaked.

## Development

```sh
npm ci
echo "SECRET_KEY=$(openssl rand -hex 32)" > .dev.vars
npm run db:migrate:local
npm run dev          # http://localhost:5173/admin
npm test             # Workers-runtime tests (Vitest)
npm run typecheck
```

[ARCHITECTURE.md](ARCHITECTURE.md) explains the layout, conventions and design decisions.

## Licence

MIT. See [LICENSE](LICENSE).
