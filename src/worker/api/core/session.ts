/** Session info for the admin shell (/api/auth/me) and login/setup responses. */
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { first } from '../../lib/db';
import { getPodcast, thumbKey } from '../../lib/podcast';
import { mediaPath } from './episodes';
import { getAiSettings, isProviderId } from '../../integrations/ai';
import { getGoogleSignIn, isGoogleSignInOn } from '../../integrations/google-sign-in/service';
import { getVaultSettings } from '../../integrations/vault/client';

export const APP_VERSION = '1.0.0-alpha.1';

export interface SessionInfo {
  user: { id: number; username: string; email: string; role: 'admin' | 'editor' | 'report' } | null;
  podcast: { title: string; artwork_url: string | null; public_url: string; setup_completed: boolean } | null;
  needs_setup: boolean;
  /** Show "Sign in with Google" on the sign-in page. */
  google_sign_in: boolean;
  version: string;
  /** Optional integrations that are set up, so the console can hide what can't work (signed in only). */
  features: { ai: boolean; vault: boolean } | null;
}

/** Cheap checks (no decryption): a provider with a stored key; a stored Vault API key. */
async function features(db: D1Database): Promise<NonNullable<SessionInfo['features']>> {
  const [ai, vault] = await Promise.all([getAiSettings(db), getVaultSettings(db)]);
  return {
    ai: isProviderId(ai.provider) && !!ai[`${ai.provider}_api_key`],
    vault: !!vault.api_key_enc,
  };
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
    google_sign_in: isGoogleSignInOn(await getGoogleSignIn(c.env.DB)),
    version: APP_VERSION,
    features: user ? await features(c.env.DB) : null,
  };
}
