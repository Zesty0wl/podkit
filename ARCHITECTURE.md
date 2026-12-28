# PodKit architecture

PodKit is podcast hosting that runs entirely on one Cloudflare account: a single Worker plus D1,
R2, Workflows, Images and Cron. One deployment hosts one show.

```
            listeners / podcast apps                     admins / AI agents
                     │                                          │
   /feed.xml  /media/*  /podcast  /episode/*       /admin/* (React SPA)   /mcp
                     │                                          │
              ┌──────┴──────────────── Worker (Hono) ───────────┴──────┐
              │ feed/  media/  site/      api/  stats/  integrations/  │
              │                     jobs/ (Workflows + Cron)           │
              └────┬──────────┬──────────┬───────────┬─────────────────┘
                   D1        R2       Images     Workflows
             (everything) (audio, art,  (thumbs)  (transcription, AI,
                           transcripts)            imports, social, YouTube)
```

## Layout

| Path | What |
|---|---|
| `src/worker/index.ts` | Entry: mounts routers, `scheduled` handler, exports `JobWorkflow` |
| `src/worker/lib/` | Shared: `db`, `auth`, `crypto`, `settings`, `podcast` (types/queries), `time`, `events`, `http` |
| `src/worker/feed/` | RSS/Podcasting 2.0 feed (`/feed.xml`) |
| `src/worker/media/` | `/media/*` and legacy `/cdn/*`: R2 delivery with ranges + download logging |
| `src/worker/stats/` | User-agent classification, app and bot lists (daily refresh), download counting rules, stats queries, `/api/stats` |
| `src/worker/site/` | Public website (server-rendered Hono JSX), embed player, oEmbed, theme presets |
| `src/worker/api/` | Admin JSON API: auth, episodes, podcast settings, users, uploads, jobs, activity, backup |
| `src/worker/integrations/` | `zen` (AI), `assemblyai`, `social` (Omnipost), `youtube`, `podcastindex`, `vault` |
| `src/worker/sign-in/` | Google, Apple and emailed codes: provider round trips, connected accounts, account and settings APIs, account emails |
| `src/worker/mcp/` | MCP server (`/mcp`, Streamable HTTP, JSON responses) and token admin API |
| `src/worker/jobs/` | `JobWorkflow` (one Workflow class, handler per job type), `startJob`, cron dispatch |
| `src/admin/` | Admin console: React 19 + Kumo + Tailwind 4, tiny router, lazy pages per feature |
| `public/static/` | Static public files served without the Worker (feed.xsl, player JS, site CSS, icons) |
| `migrations/` | D1 schema (`wrangler d1 migrations`) |
| `tools/migrate/` | Docker PodKit → Cloudflare migration (export script + importer) |
| `lists/agents.json` | PodKit's additions to the OPAWG app and bot lists, read daily by every deployment (see `lists/README.md`) |
| `tools/transcriber/` | Transcribes episodes on the owner's Mac; polls `/api/transcripts/local/*` for work |
| `tools/lists/` | Refreshes the built-in copy of the OPAWG lists (`npm run lists:snapshot`) |

## Conventions

- **Time**: store UTC ISO strings (`2026-11-27T12:00:00Z`). The show's IANA `podcast.timezone`
  (default Europe/London) is used for stats day buckets, schedules and display. Helpers in `lib/time.ts`.
- **Media keys**: R2 keys are paths relative to the bucket root. Key `K` is public at `/media/K`.
  Imported Docker media keep their filenames, so every existing enclosure URL keeps working.
- **Secrets** (third-party API keys, OAuth tokens) live inside `settings` documents as
  `{"$enc": ...}` (AES-GCM, key from `env.SECRET_KEY`). Use `sealSecret`/`openSecret`/`getSecret`;
  send `redactSecrets()` output to the browser, never plaintext.
- **Auth**: `loadUser` sets `c.var.user`; guard routes with `requireRole('report'|'editor'|'admin')`.
  Cookie writes are CSRF-checked by `sameOrigin`. API tokens (`pk_…`) use `Authorization: Bearer`.
- **Sign-in**: `createSession(c, userId, method)` is the only way in. Anything that changes how someone
  signs in (email, connected accounts, a first password) needs `requireSession` and `requireRecent`, which
  answers 403 with `code: "confirm_identity"`; the console then asks for proof and retries
  (`useConfirmIdentity`). Find users by `user_identities.subject`; an email address only matches the first
  time, and only when the provider runs that mailbox (`Profile.hosted`).
- **Background work**: anything that may outlive a request (AI calls, transcription, downloads,
  imports, publishing) is a job: `startJob(env, type, params)` creates a `jobs` row and a Workflow
  instance; the handler in `jobs/registry.ts` wraps side effects in `step.do()`. The UI polls
  `/api/jobs/:id`. External callbacks (e.g. AssemblyAI webhooks) resume a job with `sendJobEvent`.
- **Activity log**: `logEvent(db, source, message, {level, data})` for anything an admin would want
  to see later.
- **Errors**: throw `HTTPException` (helpers in `lib/http.ts`); `/api/*` gets `{error}` JSON.
- **Admin pages** are default-exported components under `src/admin/pages/<feature>/`, registered
  in `src/admin/routes.tsx`. Use `api` (`lib/api.ts`), `useApi`/`useJob` (`lib/hooks.ts`) and
  `Link`/`navigate`/`useParams` (`lib/router.tsx`). UI is Kumo; import components individually
  (`@cloudflare/kumo/components/<name>`). Dark mode is `data-mode="dark"` on `<html>`.
- **No per-request global state**; every promise is awaited or passed to `ctx.waitUntil`.

## Feeds are sacred

The feed generator is a faithful port of Docker PodKit's `podcast_feed` package. Episode GUIDs,
enclosure URLs and element order must not change for a migrated show, or podcast apps will
re-download or duplicate episodes. `test/feed.test.ts` compares output with a real feed.

## Listener privacy

`stats/privacy.ts` and `stats/scrub.ts`, from migration 0007.

- **Listener ID** (`downloads.listener`): `HMAC-SHA256(key = "podkit:" + SECRET_KEY,
  "listener:" + ip + "\n" + user_agent)`, first 12 hex characters, shown as `L-…`. Set by
  `recordDownload` at ingest. YouTube rows use the value `youtube` and have no IP. De-duplication
  (`INSERT_SQL` in `counting.ts`) and re-classification count once per episode, listener and day, and
  every "Listeners" figure is `COUNT(DISTINCT listener)`. Indexed as `(listener, episode_id, date)`.
- **Network** (`downloads.network`): IPv4 /16 (`86.25`) or the first three IPv6 hextets, stored at
  ingest for the Networks view and the bot and scraper check, so no query reads `ip`.
- **Raw IP** (`downloads.ip`): kept for 24 hours (`IP_RETENTION_HOURS`) for excluded-IP and
  blocked-network checks at ingest and the audited reveal, then blanked. The partial index
  `idx_downloads_ip_held` covers only rows that still hold one.
- **Scrub**: the 5-minute cron (`privacy-scrub`) fills listener and network for rows that lack them
  (imports, restores, rows from before 0007), up to 1,000 per run, and blanks IPs older than 24 hours
  (only on rows that already have a listener ID, 5,000 per run). A bigger backlog starts the
  `privacy_backfill` job instead: 2,500 rows per durable step, selected by state, so a repeated or
  resumed step is harmless.
- **Reveal**: `POST /api/stats/downloads/:id/ip` (admin, console session only) returns a held IP and
  writes a `privacy` activity-log entry with the admin, listener ID and episode; 410 after 24 hours.
  MCP's `get_download_log` with `include_full_ips` (admin tokens) does the same for rows under 24 hours
  old. Nothing else returns an address, and backups write `ip` as an empty string.

## App and bot detection

Each download's user agent is classified when it is recorded (`stats/classify.ts`): which app or
platform it came from, the device, and whether it is a bot (bots are stored but never counted).
Two lists drive it, matched in OPAWG's recommended order (bots, then apps):

- **OPAWG's podcast user-agent lists** (github.com/opawg/user-agents-v2): bots, apps, HTTP
  libraries (those OPAWG marks as bots) and devices.
- **PodKit's additions** (`lists/agents.json` on the main branch): bots OPAWG doesn't list yet, extra
  bot keywords, scraper networks, and the mapping from OPAWG app names to PodKit platform keys, so
  `Apple Podcasts` stays `apple` and history groups the same. Apps OPAWG knows that aren't mapped
  get a key made from their name (`Fountain` → `fountain`).

Rules carried over from Docker PodKit fill the gaps (generic players, browsers, the
CFNetwork/Dalvik catch-alls).

`stats/agent-lists.ts` downloads both lists once a day from the hourly cron (raw GitHub, then
jsDelivr). A download is only stored if it parses, its patterns compile, entries match their own
examples, no list shrinks by more than 30%, and a set of well-known listener apps still classify as
listeners (`CANARIES`). Otherwise the previous lists stay in use and the failure shows on the admin
*Apps and bots* page and in the activity log; it is retried after 6 hours. Accepted lists live in the
`agent_lists` table; each isolate compiles them once and looks for a new version every five minutes.
The Worker carries built-in copies for first start and outages.

Past downloads keep their raw user agent, so `stats/reclassify.ts` can apply new lists to history.
It changes past totals, so the admin page previews the effect and an admin starts the
`reclassify_downloads` job explicitly.

When you find a new bot or app, prefer a pull request to OPAWG so every podcast host benefits; add
it to `lists/agents.json` meanwhile (and remove it once OPAWG has it).
