/**
 * PodKit Worker entry point.
 *
 * Public:  /, /podcast, /episode/:slug, /embed/:slug, /oembed, /feed.xml, /media/*, /cdn/*, /yt-privacy
 * Admin:   /admin/* (React console, static) backed by /api/*
 * Agents:  /mcp (Model Context Protocol, bearer tokens)
 */
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from './types';
import { loadUser, sameOrigin } from './lib/auth';
import { feedRoutes } from './feed/routes';
import { mediaRoutes } from './media/routes';
import { siteRoutes } from './site/routes';
import { apiRoutes } from './api';
import { mcpRoutes } from './mcp/routes';
import { oauthRoutes } from './integrations/youtube/oauth';
import { signInRoutes } from './sign-in/routes';
import { runScheduled } from './jobs/cron';
import { transcriptAudioRoutes, transcriptUploadRoutes, transcriptWebhookRoutes } from './integrations/assemblyai/api';
import { adminShell } from './lib/admin-shell';

export { JobWorkflow } from './jobs/workflow';

const app = new Hono<AppEnv>();

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    const status = err.status;
    if (c.req.path.startsWith('/api/') || c.req.path === '/mcp') {
      // A machine-readable reason, for errors the console handles itself.
      const code = (err.cause as { code?: string } | undefined)?.code;
      return c.json({ error: err.message || 'Error', ...(code ? { code } : {}) }, status);
    }
    return err.getResponse();
  }
  console.error(JSON.stringify({ source: 'worker', message: 'unhandled error', path: c.req.path, error: String(err), stack: (err as Error).stack }));
  if (c.req.path.startsWith('/api/')) return c.json({ error: 'Internal error' }, 500);
  return c.text('Something went wrong.', 500);
});

app.get('/health', (c) => c.json({ ok: true }));

// Listener-facing routes: no auth, no cookies read.
app.route('/', feedRoutes);
app.route('/', mediaRoutes);

// Third-party webhooks and signed links: authenticated by their own HMAC signature, not cookies, so they sit
// before the session/CSRF middleware.
app.route('/api/transcripts/webhook', transcriptWebhookRoutes);
app.route('/api/transcripts/audio', transcriptAudioRoutes);
app.route('/api/transcripts/upload', transcriptUploadRoutes);

// Everything below may need the signed-in user.
app.use('/api/*', loadUser, sameOrigin);
app.use('/mcp', loadUser);
app.use('/admin/*', loadUser);

app.route('/api', apiRoutes);
app.route('/', mcpRoutes);
// Kept at its Docker-era path so existing Google OAuth clients keep working.
app.route('/', oauthRoutes);
app.route('/', signInRoutes);

// Admin console (single-page app). Client-side routes all load the same shell (lib/admin-shell.ts).
app.get('/admin', adminShell);
app.get('/admin/*', adminShell);
app.get('/login', (c) => c.redirect('/admin/login'));
app.get('/setup', (c) => c.redirect('/admin/setup'));
app.get('/setup/*', (c) => c.redirect('/admin/setup'));

// Public website last: it owns "/" and the catch-all 404 page.
app.route('/', siteRoutes);

export default {
  fetch: app.fetch,
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduled(controller, env, ctx));
  },
} satisfies ExportedHandler<Env>;
