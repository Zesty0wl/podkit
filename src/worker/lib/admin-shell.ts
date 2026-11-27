/** The admin console's HTML shell and its Content-Security-Policy. */
import type { Context } from 'hono';
import type { AppEnv } from '../types';
import { sha256Base64 } from '../site/headers';

/**
 * CSP for the admin console. Scripts only from our own origin (plus the hash of any inline script
 * in the shell: none in a build, Vite's React Refresh preamble under `vite dev`). Base UI (inside
 * Kumo) inserts small <style> elements and ECharts tooltips use style attributes, so inline styles
 * are allowed, but never inline scripts. Images and audio may come from other https origins
 * (artwork on a custom domain, Vault covers, social avatars, show-notes images in the preview).
 */
export async function adminCsp(html: string): Promise<string> {
  const inline = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const hashes = await Promise.all(inline.map(async (s) => `'sha256-${await sha256Base64(s)}'`));
  const dev = html.includes('/@vite/client');
  return [
    "default-src 'self'",
    `script-src 'self'${hashes.map((h) => ` ${h}`).join('')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    "font-src 'self' data:",
    `connect-src 'self'${dev ? ' ws: wss:' : ''}`,
    "frame-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
}

/** /admin and /admin/*: the SPA shell, never cached, with the CSP above. */
export async function adminShell(c: Context<AppEnv>) {
  const res = await c.env.ASSETS.fetch(new URL('/admin/index.html', c.req.url));
  const html = await res.text();
  const headers = new Headers(res.headers);
  headers.delete('Content-Length');
  headers.set('Cache-Control', 'no-store');
  headers.set('Content-Security-Policy', await adminCsp(html));
  headers.set('X-Frame-Options', 'SAMEORIGIN');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'same-origin');
  return new Response(html, { status: res.status, headers });
}
