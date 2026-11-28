# PodKit

**Podcast hosting that runs entirely on your own Cloudflare account.** One Worker serves your RSS
feed, audio, public website and admin console. D1 holds the data, R2 holds the media, and
Workflows run the background jobs. There are no servers to maintain, and listeners download from
Cloudflare's network.

- **A standards-compliant feed** at `/feed.xml`: Apple Podcasts and Spotify tags, Podcasting 2.0
  (GUID, transcripts, persons, soundbites, location, funding, locked), OP3 and Podtrac prefixes,
  scheduled publishing, feed redirects and `itunes:new-feed-url` for moving hosts.
- **Fast media delivery** from R2, with range requests for seeking.
- **Listener analytics** built in:
  - IAB-style counting of unique downloads, with app recognition and bot filtering from the
    OPAWG podcast lists plus PodKit's own additions, both updated daily from GitHub. The *Apps and
    bots* page shows when they were last checked and can re-apply new lists to past downloads.
  - Platforms and devices, countries and cities.
  - Launch curves, an episode heat table and a stats explorer.
  - Optional YouTube views counted alongside the audio downloads.
- **A themeable public website** with a show page, episode pages with searchable transcripts, an
  embeddable player, oEmbed, SEO and structured data, and optional Remark42 comments and privacy-friendly
  analytics. One design is restyled by theme tokens; presets are included.
- **An admin console:**
  - Episode editor with resumable uploads of any size.
  - Show settings and distribution links.
  - Users with admin, editor and reporter roles.
  - Activity log and backups.
- **Optional integrations:**
  - **AI insights ("Zen")**: performance reports and episode recommendations from your stats, plus
    AI-written show notes. Works with Anthropic or OpenAI keys.
  - **Transcription** with AssemblyAI: speaker labels, a glossary, and VTT output.
  - **Social publishing** to Bluesky, X, Threads, Facebook and Instagram through an Omnipost
    instance (a self-hosted social publishing service), with a back-catalogue autopilot.
  - **Podcast Index** registration, with update pings when episodes go live.
  - **An MCP server** at `/mcp`, so AI assistants can query analytics and manage episodes using scoped API tokens.

One deployment hosts one show. To run several shows, deploy one Worker per show, each with its own D1 database and R2 bucket.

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
| Transcription | *AI & transcription* | An AssemblyAI API key |
| Social media | *Social media* | An Omnipost instance and API token |
| YouTube views | *YouTube* | A Google Cloud OAuth client with the YouTube Data and Analytics APIs enabled. Use the redirect URI shown on the page. |
| Podcast Index | *Podcast Index* | A free API key from podcastindex.org |
| MCP server | *MCP server* | Nothing; create a token there |
| Riffology Vault album art | `/admin/vault` (listed in the sidebar once a key is saved) | A Vault API key |

API keys are encrypted at rest with your `SECRET_KEY`, and the console never shows them in full again.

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
