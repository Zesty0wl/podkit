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
| `src/worker/stats/` | User-agent classification, download counting rules, stats queries, `/api/stats` |
| `src/worker/site/` | Public website (server-rendered Hono JSX), embed player, oEmbed, theme presets |
| `src/worker/api/` | Admin JSON API: auth, episodes, podcast settings, users, uploads, jobs, activity, backup |
| `src/worker/integrations/` | `zen` (AI), `assemblyai`, `social` (Omnipost), `youtube`, `podcastindex`, `vault` |
| `src/worker/mcp/` | MCP server (`/mcp`, Streamable HTTP, JSON responses) and token admin API |
| `src/worker/jobs/` | `JobWorkflow` (one Workflow class, handler per job type), `startJob`, cron dispatch |
| `src/admin/` | Admin console: React 19 + Kumo + Tailwind 4, tiny router, lazy pages per feature |
| `public/static/` | Static public files served without the Worker (feed.xsl, player JS, site CSS, icons) |
| `migrations/` | D1 schema (`wrangler d1 migrations`) |
| `tools/migrate/` | Docker PodKit → Cloudflare migration (export script + importer) |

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
