/** Session info for the admin shell (/api/auth/me) and login/setup responses. */
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { first } from '../../lib/db';
import { getPodcast, thumbKey } from '../../lib/podcast';
import { mediaPath } from './episodes';

export const APP_VERSION = '1.0.0-alpha.1';

export interface SessionInfo {
  user: { id: number; username: string; email: string; role: 'admin' | 'editor' | 'report' } | null;
  podcast: { title: string; artwork_url: string | null; public_url: string; setup_completed: boolean } | null;
  needs_setup: boolean;
  version: string;
}

export async function needsFirstAdmin(db: D1Database): Promise<boolean> {
  const r = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM users');
  return (r?.n ?? 0) === 0;
}

export async function sessionInfo(c: Context<AppEnv>, user = c.var.user): Promise<SessionInfo> {
  const needs = await needsFirstAdmin(c.env.DB);
  let podcast: SessionInfo['podcast'] = null;
  if (user) {
    const p = await getPodcast(c.env.DB);
    let art: string | null = null;
    if (p.artwork_key) {
      // Imported artwork may not have a thumbnail yet.
      const hasThumb = await c.env.MEDIA.head(thumbKey(p.artwork_key)).catch(() => null);
      art = mediaPath(hasThumb ? thumbKey(p.artwork_key) : p.artwork_key);
    }
    podcast = {
      title: p.title,
      artwork_url: art,
      public_url: (p.base_url || '').replace(/\/+$/, '') || new URL(c.req.url).origin,
      setup_completed: p.setup_completed,
    };
  }
  return {
    user: user ? { id: user.id, username: user.username, email: user.email, role: user.role } : null,
    podcast,
    needs_setup: needs,
    version: APP_VERSION,
  };
}
