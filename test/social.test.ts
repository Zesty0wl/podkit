import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { all, first, run } from '../src/worker/lib/db';
import { sha256Hex } from '../src/worker/lib/crypto';
import { sealSecret, setSetting } from '../src/worker/lib/settings';
import {
  PLATFORM_LIMITS,
  buildSocialDrafts,
  effectiveLength,
  fallbackSocialText,
  fitToLimit,
  isArchiveEpisode,
  normaliseDashes,
  stripEmoji,
  stripHtml,
} from '../src/worker/integrations/social/copy';
import { formatPrompt } from '../src/worker/integrations/social/prompts';
import { generateSocialBundle, generateSocialText, type SocialAi } from '../src/worker/integrations/social/ai';
import { OmnipostApiError, OmnipostClient, OmnipostTransportError } from '../src/worker/integrations/social/omnipost';
import {
  backfillSlotDue,
  dueSocialPostIds,
  nextDefaultSlot,
  pickBackfillEpisode,
  processSocialPost,
  recoverStaleClaims,
  socialPublishProgress,
  type SocialSettings,
} from '../src/worker/integrations/social/service';

const BASE = 'https://podkit.test';
const realFetch = globalThis.fetch;
afterEach(async () => {
  await settleJobs();
  globalThis.fetch = realFetch;
});
afterAll(settleJobs);

/** Let background publishing jobs finish before the test's fetch stub (or the file) goes away. */
async function settleJobs() {
  for (let i = 0; i < 100; i++) {
    const busy = await first<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued', 'running')`);
    if (!busy?.n) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

const podcast = { title: 'Test Podcast', description: 'A podcast about music.', base_url: 'https://example.com' };
const episode = { title: 'Test Episode', description: 'A supported episode fact.', episode_number: 12, slug: 'test-episode', published_at: null };
const EP_URL = 'https://example.com/episode/test-episode';
const ALL = ['twitter', 'bluesky', 'threads', 'facebook', 'instagram'];

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function publishedPayload(accountId: string, reply?: { status: string; error?: string | null }) {
  return {
    success: true,
    post: {
      id: 'remote-1',
      status: 'published',
      platforms: [
        {
          accountId,
          status: 'published',
          platformUrl: 'https://bsky.app/post/main',
          error: null,
          firstReply: reply ? { status: reply.status, platformUrl: null, error: reply.error ?? null } : null,
        },
      ],
    },
  };
}

describe('social copy', () => {
  it('counts X links as 23 characters', () => {
    expect(effectiveLength('twitter', 'hi https://example.com/a/very/long/path/that/goes/on')).toBe(3 + 23);
    expect(effectiveLength('bluesky', 'héllo')).toBe(5);
  });

  it('trims the hook and keeps the closing line whole', () => {
    const hook = 'Word '.repeat(80).trim() + '.';
    const tail = 'New Test Podcast episode: we remember it.';
    const out = fitToLimit('twitter', `${hook}\n\n${tail}`);
    expect(effectiveLength('twitter', out)).toBeLessThanOrEqual(280);
    expect(out.endsWith(tail)).toBe(true);
  });

  it('strips emoji and em dashes', () => {
    expect(stripEmoji('Great 🎸 album 🔥')).toBe('Great album');
    expect(normaliseDashes('One — two–three')).toBe('One, two-three');
  });

  it('flattens HTML lists into lines', () => {
    expect(stripHtml('<p>Intro &amp; more</p><ul><li>One</li><li>Two</li></ul>')).toBe('Intro & more\n\n- One\n\n- Two');
  });

  it('formats prompts like str.format and rejects stray braces', () => {
    expect(formatPrompt('Hi {name} {{x}}', { name: 'there' })).toBe('Hi there {x}');
    expect(() => formatPrompt('Hi {missing}', {})).toThrow();
    expect(() => formatPrompt('Hi }', {})).toThrow();
  });

  it('adapts one shared draft to every platform', () => {
    const shared = 'One verified factual angle about this episode.\n\nNew Test Podcast episode: a concise reason to listen. #RemoveMe';
    const drafts = buildSocialDrafts(episode, podcast, ALL, shared);
    expect(Object.keys(drafts).sort()).toEqual([...ALL].sort());
    for (const [p, d] of Object.entries(drafts)) {
      expect(effectiveLength(p, d.text)).toBeLessThanOrEqual(PLATFORM_LIMITS[p]);
      expect(d.text).not.toContain('#RemoveMe');
      expect(d.text.split(EP_URL).length - 1).toBe(['threads', 'facebook', 'instagram'].includes(p) ? 1 : 0);
    }
    expect(drafts.bluesky.comment).toBe(`Listen to the full episode: ${EP_URL}`);
  });

  it('normalises transport from a previously adapted draft', () => {
    const source = `One already verified draft. #OldTag\n\nListen to the full episode: ${EP_URL}`;
    for (const [p, d] of Object.entries(buildSocialDrafts(episode, podcast, ALL, source))) {
      expect(d.text).not.toContain('#OldTag');
      expect(d.text.split(EP_URL).length - 1).toBe(['threads', 'facebook', 'instagram'].includes(p) ? 1 : 0);
    }
  });

  it('frames old episodes as archive re-shares', () => {
    const now = new Date('2026-08-18T12:00:00Z');
    expect(isArchiveEpisode({ published_at: '2026-08-16T12:00:00Z' }, now)).toBe(false);
    expect(isArchiveEpisode({ published_at: '2026-08-10T12:00:00Z' }, now)).toBe(true);
    const old = { ...episode, published_at: '2020-01-01T00:00:00Z' };
    const drafts = buildSocialDrafts(old, { ...podcast, title: 'Test Podcast: Music' }, ['twitter'], 'A verified angle.\n\nNew Test Podcast episode: a reason to revisit it.');
    expect(drafts.twitter.text).toContain('From the Test Podcast archive:');
    expect(fallbackSocialText(old, podcast, 'facebook')).toBe(`From the Test Podcast archive: Episode 12: Test Episode.\n\nListen to the full episode: ${EP_URL}`);
  });
});

describe('social AI generation', () => {
  it('generates and fact-checks once, then adapts for every platform', async () => {
    const calls: string[] = [];
    const ai: SocialAi = {
      async generate(system, user) {
        if (system.startsWith('You are a strict fact checker')) {
          calls.push('check');
          return 'OK';
        }
        calls.push(user.split('\n')[0]);
        return '"One verified factual angle — with a dash. 🎸\n\nNew Test Podcast episode: a concise reason to listen. https://spam.example"';
      },
    };
    const r = await generateSocialBundle(ai, episode, podcast, ALL);
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(calls).toEqual(['Platform: social media', 'check']);
    expect(r.drafts.twitter.text).toBe('One verified factual angle, with a dash.\n\nNew Test Podcast episode: a concise reason to listen.');
    expect(r.drafts.facebook.text).toContain(EP_URL);
    expect(r.drafts.twitter.text).not.toContain('spam.example');
  });

  it('regenerates once when the fact check flags a problem', async () => {
    let n = 0;
    const ai: SocialAi = {
      async generate(system) {
        if (system.startsWith('You are a strict fact checker')) return n++ === 0 ? 'Invented a connection' : 'OK';
        return n === 0 ? 'Bad hook.\n\nNew Test Podcast episode: x.' : 'Good hook.\n\nNew Test Podcast episode: x.';
      },
    };
    const r = await generateSocialText(ai, episode, podcast, 'shared');
    expect(r).toMatchObject({ success: true, text: 'Good hook.\n\nNew Test Podcast episode: x.' });
    expect('warning' in r && r.warning).toBeFalsy();
  });

  it('turns an overloaded provider into a friendly retryable result', async () => {
    const ai: SocialAi = {
      async generate() {
        throw Object.assign(new Error('overloaded_error request_id=abc'), { status: 529 });
      },
    };
    const r = await generateSocialText(ai, episode, podcast, 'twitter');
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.retryable).toBe(true);
    expect(r.message).toContain('temporarily overloaded');
    expect(r.message).not.toContain('529');
    expect(r.message).not.toContain('request_id');
  });

  it('reports a missing provider', async () => {
    const r = await generateSocialBundle(null, episode, podcast, ['twitter']);
    expect(r).toMatchObject({ success: false });
  });
});

describe('Omnipost client', () => {
  it('normalises the URL and parses the exact account result', async () => {
    let seen: Request | null = null;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen = new Request(input, init);
      return jsonResponse(201, publishedPayload('account-1', { status: 'failed', error: 'Reply timed out' }));
    }) as typeof fetch;
    const client = new OmnipostClient('http://omnipost:3000', 'omni_test', fetcher);
    const r = await client.publish({ content: 'New episode', accountId: 'account-1', idempotencyKey: 'podkit:one:1:1', firstReply: 'Listen: x' });
    expect(client.baseUrl).toBe('http://omnipost:3000/api/v1');
    expect(r.published).toBe(true);
    expect(r.firstReplyStatus).toBe('failed');
    expect(r.firstReplyError).toBe('Reply timed out');
    expect(seen!.url).toBe('http://omnipost:3000/api/v1/post');
    expect(seen!.headers.get('Idempotency-Key')).toBe('podkit:one:1:1');
    const form = await seen!.formData();
    expect(form.get('platforms')).toBe('["account-1"]');
    expect(form.get('firstReply')).toBe('Listen: x');
  });

  it('keeps a confirmed platform failure', async () => {
    const fetcher = (async () =>
      jsonResponse(201, {
        success: true,
        post: { id: 'p2', status: 'failed', platforms: [{ accountId: 'account-1', status: 'failed', platformUrl: null, error: 'Credentials revoked', firstReply: null }] },
      })) as unknown as typeof fetch;
    const r = await new OmnipostClient('http://o', 't', fetcher).publish({ content: 'x', accountId: 'account-1', idempotencyKey: 'k' });
    expect(r.published).toBe(false);
    expect(r.platformError).toBe('Credentials revoked');
  });

  it('separates unknown outcomes from confirmed errors', async () => {
    const down = (async () => {
      throw new Error('read timeout');
    }) as unknown as typeof fetch;
    await expect(new OmnipostClient('http://o', 't', down).publish({ content: 'x', accountId: 'a', idempotencyKey: 'k' })).rejects.toBeInstanceOf(OmnipostTransportError);
    const denied = (async () => jsonResponse(401, { error: 'Invalid token', message: 'The provided API token is not valid' })) as unknown as typeof fetch;
    const err = await new OmnipostClient('http://o', 't', denied).getAccounts().catch((e) => e);
    expect(err).toBeInstanceOf(OmnipostApiError);
    expect(err.statusCode).toBe(401);
    expect(err.message).toContain('not valid');
  });
});

// ---------------------------------------------------------------------------
// Outbox, cron and API (D1)
// ---------------------------------------------------------------------------

const settings: SocialSettings = {
  default_day: 1,
  default_time: '14:00',
  omnipost: {
    enabled: true,
    api_url: 'http://omnipost:3000/api/v1',
    installation_id: 'install-1',
    selected_accounts: { twitter: 'account-1', bluesky: 'account-2' },
    accounts_cache: [
      { id: 'account-1', platform: 'twitter', accountName: '@test' },
      { id: 'account-2', platform: 'bluesky', accountName: 'test.bsky' },
    ],
  },
};
let token = '';

async function saveSettings(patch: Partial<SocialSettings> = {}, omni: Record<string, unknown> = {}) {
  await setSetting(env.DB, 'social_settings', {
    ...settings,
    ...patch,
    omnipost: { ...settings.omnipost, api_token_enc: await sealSecret(env, 'omni_secret'), ...omni },
  });
}

async function addPost(fields: Record<string, string | number | null>): Promise<number> {
  const cols = { episode_id: 1, platform: 'twitter', text: 'Test', status: 'scheduled', scheduled_at: '2026-01-01T00:00:00Z', omnipost_account_id: 'account-1', ...fields };
  const keys = Object.keys(cols);
  const r = await run(env.DB, `INSERT INTO social_posts (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...Object.values(cols));
  return Number(r.meta.last_row_id);
}

function api(path: string, init: RequestInit & { json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(init.json);
  }
  return exports.default.fetch(`${BASE}${path}`, { ...init, headers, body });
}

beforeAll(async () => {
  await run(env.DB, `UPDATE podcast SET title = 'Test Podcast', base_url = 'https://example.com' WHERE id = 1`);
  await run(
    env.DB,
    `INSERT INTO episodes (id, title, slug, guid, status, published_at) VALUES
      (1, 'Live Episode', 'live-episode', 'g1', 'published', '2026-11-20T07:00:00Z'),
      (2, 'Draft Episode', 'draft-episode', 'g2', 'draft', NULL),
      (3, 'Old Episode', 'old-episode', 'g3', 'published', '2025-01-01T07:00:00Z'),
      (4, 'Older Episode', 'older-episode', 'g4', 'published', '2024-01-01T07:00:00Z')`,
  );
  const u = await run(env.DB, `INSERT INTO users (username, email, role) VALUES ('ed', 'ed@example.com', 'editor')`);
  token = 'pk_socialtest0123456789';
  await run(env.DB, 'INSERT INTO api_tokens (user_id, name, token_hash, token_prefix) VALUES (?, ?, ?, ?)', Number(u.meta.last_row_id), 't', await sha256Hex(token), 'pk_social');
  await saveSettings();
});

describe('social outbox', () => {
  it('publishes with a stable idempotency key and keeps a reply warning', async () => {
    const id = await addPost({ platform: 'bluesky', omnipost_account_id: 'account-2', comment_text: 'Listen: x', include_artwork: 0 });
    let key = '';
    const client = new OmnipostClient('http://o', 't', (async (_u: RequestInfo | URL, init?: RequestInit) => {
      key = new Headers(init?.headers).get('Idempotency-Key') ?? '';
      return jsonResponse(201, publishedPayload('account-2', { status: 'failed', error: 'Reply timed out' }));
    }) as typeof fetch);
    expect(await processSocialPost(env, id, { deps: { client } })).toBe(true);
    const row = await first<Record<string, unknown>>(env.DB, 'SELECT * FROM social_posts WHERE id = ?', id);
    expect(key).toBe(`podkit:install-1:${id}:1`);
    expect(row).toMatchObject({ status: 'posted', omnipost_post_id: 'remote-1', error: 'Reply timed out', post_url: 'https://bsky.app/post/main' });
    // A second pass cannot claim it again.
    expect(await processSocialPost(env, id, { deps: { client } })).toBe(false);
  });

  it('keeps an unknown outcome scheduled with the same attempt', async () => {
    const id = await addPost({ publish_attempt: 4, include_artwork: 0 });
    const client = new OmnipostClient('http://o', 't', (async () => {
      throw new Error('read timeout');
    }) as unknown as typeof fetch);
    expect(await processSocialPost(env, id, { deps: { client } })).toBe(false);
    const row = await first<Record<string, unknown>>(env.DB, 'SELECT * FROM social_posts WHERE id = ?', id);
    expect(row?.status).toBe('scheduled');
    expect(row?.publish_attempt).toBe(4);
    expect(String(row?.error)).toContain('retrying safely');
  });

  it('waits while publishing is paused and never posts before the episode is live', async () => {
    const client = { publish: vi.fn() } as unknown as OmnipostClient;
    const notLive = await addPost({ episode_id: 2, include_artwork: 0 });
    expect(await processSocialPost(env, notLive, { deps: { client } })).toBe(false);
    expect((await first<{ status: string }>(env.DB, 'SELECT status FROM social_posts WHERE id = ?', notLive))?.status).toBe('scheduled');
    expect(await dueSocialPostIds(env.DB, new Date('2026-12-01T00:00:00Z'))).not.toContain(notLive);

    await saveSettings({}, { enabled: false });
    const paused = await addPost({ include_artwork: 0 });
    expect(await processSocialPost(env, paused, { deps: { client } })).toBe(false);
    const row = await first<{ status: string; error: string }>(env.DB, 'SELECT status, error FROM social_posts WHERE id = ?', paused);
    expect(row?.status).toBe('scheduled');
    expect(row?.error).toContain('paused');
    expect(client.publish).not.toHaveBeenCalled();
    await saveSettings();
    await run(env.DB, `UPDATE social_posts SET status = 'cancelled' WHERE id IN (?, ?)`, notLive, paused);
  });

  it('requeues interrupted claims', async () => {
    const id = await addPost({ status: 'publishing' });
    await run(env.DB, `UPDATE social_posts SET updated_at = '2026-01-01T00:00:00Z' WHERE id = ?`, id);
    expect(await recoverStaleClaims(env.DB, new Date('2026-01-01T00:30:00Z'))).toBeGreaterThanOrEqual(1);
    expect((await first<{ status: string }>(env.DB, 'SELECT status FROM social_posts WHERE id = ?', id))?.status).toBe('scheduled');
    await run(env.DB, `UPDATE social_posts SET status = 'cancelled' WHERE id = ?`, id);
  });

  it('describes publishing progress per platform', () => {
    const r = socialPublishProgress([
      { id: 1, platform: 'twitter', status: 'posted', error: '', post_url: 'https://x' },
      { id: 2, platform: 'bluesky', status: 'publishing', error: '', post_url: '' },
      { id: 3, platform: 'instagram', status: 'scheduled', error: '', post_url: '' },
      { id: 4, platform: 'threads', status: 'failed', error: 'Provider rejected the post', post_url: '' },
    ]);
    expect(r).toMatchObject({ complete: false, completed: 2, total: 4, failed: 1, warnings: 0 });
    expect(r.posts.map((p) => p.detail)).toEqual(['Posted', 'Publishing now', 'Waiting to publish', 'Provider rejected the post']);
  });
});

describe('social schedule and autopilot', () => {
  it('finds the next default slot in the show time zone', () => {
    // Tuesday 14:00 London; 2026-07-06 is a Monday.
    expect(nextDefaultSlot(settings, 'Europe/London', new Date('2026-07-06T10:00:00Z')).toISOString()).toBe('2026-07-07T13:00:00.000Z');
    expect(nextDefaultSlot(settings, 'Europe/London', new Date('2026-12-08T15:00:00Z')).toISOString()).toBe('2026-12-15T14:00:00.000Z');
  });

  it('picks the oldest never-featured back-catalogue episode, then the least recent', async () => {
    const now = new Date('2026-12-01T12:00:00Z');
    expect((await pickBackfillEpisode(env.DB, now))?.id).toBe(4);
    const a = await addPost({ episode_id: 4, source: 'backfill', status: 'posted', posted_at: '2026-11-01T00:00:00Z' });
    expect((await pickBackfillEpisode(env.DB, now))?.id).toBe(3);
    const b = await addPost({ episode_id: 3, source: 'backfill', status: 'posted', posted_at: '2026-11-08T00:00:00Z' });
    // Episode 1 (2026-11-20) is not back catalogue yet; 4 was featured longest ago.
    expect((await pickBackfillEpisode(env.DB, now))?.id).toBe(4);
    await run(env.DB, 'DELETE FROM social_posts WHERE id IN (?, ?)', a, b);
  });

  it('only fills the slot in its window and stands down for new episodes', async () => {
    const on = { ...settings, backfill_enabled: true, omnipost: { ...settings.omnipost, api_token_enc: 'plain' } };
    // Tuesday 2026-12-15 14:00 London = 14:00Z; episode 1 went out 2026-11-20 (> 7 days before).
    const due = await backfillSlotDue(env.DB, on, 'Europe/London', new Date('2026-12-15T14:30:00Z'));
    expect(due).toEqual({ slot: new Date('2026-12-15T14:00:00.000Z') });
    expect(await backfillSlotDue(env.DB, on, 'Europe/London', new Date('2026-12-15T18:00:00Z'))).toMatchObject({ skip: 'not in slot window' });
    expect(await backfillSlotDue(env.DB, on, 'Europe/London', new Date('2026-11-24T14:30:00Z'))).toMatchObject({ skip: 'new episode this week' });
    expect(await backfillSlotDue(env.DB, settings, 'Europe/London', new Date('2026-12-15T14:30:00Z'))).toMatchObject({ skip: 'disabled' });
  });
});

describe('social API', () => {
  it('returns the composer state for an episode', async () => {
    const res = await api('/api/social/episodes/1');
    expect(res.status).toBe(200);
    const d = (await res.json()) as { platforms: { id: string; handle: string }[]; episode_link: string; publish_batch_id: string };
    expect(d.platforms.map((p) => p.id)).toEqual(['twitter', 'bluesky']);
    expect(d.platforms[0].handle).toBe('@test');
    expect(d.episode_link).toBe('https://example.com/episode/live-episode');
    expect(d.publish_batch_id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('queues Post now once per batch and replays it', async () => {
    const keys: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url.startsWith('http://omnipost:3000/')) {
        keys.push(req.headers.get('Idempotency-Key') ?? '');
        return jsonResponse(201, publishedPayload('account-1'));
      }
      return realFetch(input, init);
    }) as typeof fetch;
    const before = (await first<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM social_posts'))!.n;
    const body = { mode: 'now', publish_batch_id: '12345678123456781234567812345678', posts: [{ platform: 'twitter', text: 'A test social post' }] };
    const res = await api('/api/social/episodes/1/posts', { method: 'POST', json: body });
    expect(res.status).toBe(200);
    const first1 = (await res.json()) as { post_ids: number[]; job_id: string };
    expect(first1.post_ids).toHaveLength(1);
    expect(first1.job_id).toBeTruthy();

    const replay = await api('/api/social/episodes/1/posts', { method: 'POST', json: body });
    const r2 = (await replay.json()) as { replayed: boolean; post_ids: number[] };
    expect(r2.replayed).toBe(true);
    expect(r2.post_ids).toEqual(first1.post_ids);
    expect((await first<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM social_posts'))!.n).toBe(before + 1);

    const mismatch = await api('/api/social/episodes/1/posts', { method: 'POST', json: { ...body, posts: [{ platform: 'bluesky' }] } });
    expect(mismatch.status).toBe(400);

    const invalid = await api('/api/social/episodes/1/posts', { method: 'POST', json: { ...body, mode: 'invalid', publish_batch_id: '87654321876543218765432187654321' } });
    expect(invalid.status).toBe(400);
    expect((await first<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM social_posts'))!.n).toBe(before + 1);

    const status = await api('/api/social/publish-status', { method: 'POST', json: { post_ids: first1.post_ids } });
    expect(status.status).toBe(200);
    const s = (await status.json()) as { total: number; posts: { platform: string }[] };
    expect(s.total).toBe(1);
    expect(s.posts[0].platform).toBe('twitter');

    // The background job publishes it through Omnipost with the row's idempotency key.
    for (let i = 0; i < 100; i++) {
      const row = await first<{ status: string }>(env.DB, 'SELECT status FROM social_posts WHERE id = ?', first1.post_ids[0]);
      if (row?.status === 'posted') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const row = await first<{ status: string }>(env.DB, 'SELECT status FROM social_posts WHERE id = ?', first1.post_ids[0]);
    expect(row?.status).toBe('posted'); expect(keys).toContain(`podkit:install-1:${first1.post_ids[0]}:1`);
  });

  it('schedules posts in the show time zone', async () => {
    const res = await api('/api/social/episodes/1/posts', {
      method: 'POST',
      json: { mode: 'schedule', scheduled_at: '2026-12-15T14:00', posts: [{ platform: 'bluesky', text: 'Later', comment: 'Link: x' }] },
    });
    expect(res.status).toBe(200);
    const d = (await res.json()) as { post_ids: number[]; scheduled_at: string };
    expect(d.scheduled_at).toBe('2026-12-15T14:00:00Z');
    const row = await first<Record<string, unknown>>(env.DB, 'SELECT * FROM social_posts WHERE id = ?', d.post_ids[0]);
    expect(row).toMatchObject({ status: 'scheduled', comment_text: 'Link: x', omnipost_account_id: 'account-2', publish_batch_id: null });

    const cancel = await api(`/api/social/posts/${d.post_ids[0]}/cancel`, { method: 'POST' });
    expect(cancel.status).toBe(200);
    expect((await api(`/api/social/posts/${d.post_ids[0]}/cancel`, { method: 'POST' })).status).toBe(409);
    expect((await api(`/api/social/posts/${d.post_ids[0]}`, { method: 'DELETE' })).status).toBe(200);
  });

  it('retries a failed post with a new attempt number', async () => {
    const id = await addPost({ status: 'failed', error: 'Rejected', publish_attempt: 1, include_artwork: 0 });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url.startsWith('http://omnipost:3000/')) return jsonResponse(201, publishedPayload('account-1'));
      return realFetch(input, init);
    }) as typeof fetch;
    const res = await api(`/api/social/posts/${id}/retry`, { method: 'POST' });
    expect(res.status).toBe(200);
    const row = await first<{ publish_attempt: number }>(env.DB, 'SELECT publish_attempt FROM social_posts WHERE id = ?', id);
    expect(row?.publish_attempt).toBe(2);
  });

  it('falls back to template drafts without an AI provider', async () => {
    const res = await api('/api/social/episodes/1/generate', { method: 'POST', json: { platforms: ['twitter', 'bluesky'] } });
    expect(res.status).toBe(200);
    const d = (await res.json()) as { success: boolean; drafts: Record<string, { text: string; warning?: string; comment?: string }> };
    expect(d.success).toBe(true);
    expect(d.drafts.twitter.text).toContain('Live Episode');
    expect(d.drafts.twitter.warning).toContain('AI unavailable');
    expect(d.drafts.bluesky.comment).toContain('https://example.com/episode/live-episode');
    const bad = await api('/api/social/episodes/1/generate', { method: 'POST', json: { platforms: ['instagram'] } });
    expect(bad.status).toBe(400);
  });

  it('keeps settings secrets out of responses and refuses to enable without a connection', async () => {
    const admin = await run(env.DB, `INSERT INTO users (username, email, role) VALUES ('ad', 'ad@example.com', 'admin')`);
    const adminToken = 'pk_socialadmin0123456789';
    await run(env.DB, 'INSERT INTO api_tokens (user_id, name, token_hash, token_prefix) VALUES (?, ?, ?, ?)', Number(admin.meta.last_row_id), 'a', await sha256Hex(adminToken), 'pk_social');
    globalThis.fetch = (async () => {
      throw new Error('connection refused');
    }) as unknown as typeof fetch;
    const res = await exports.default.fetch(`${BASE}/api/social/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_url: 'http://omnipost:3000', api_token: 'omni_new_secret', enabled: true, default_day: 3, default_time: '9:5', selected_accounts: { twitter: 'account-1' } }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('omni_new_secret');
    const d = JSON.parse(text) as { warnings: string[]; omnipost: { enabled: boolean; token: { set: boolean; hint: string } }; default_time: string };
    expect(d.omnipost.enabled).toBe(false);
    expect(d.omnipost.token).toEqual({ set: true, hint: '…cret' });
    expect(d.default_time).toBe('09:05');
    expect(d.warnings.join(' ')).toContain('connection test failed');
    // Editors cannot see settings.
    expect((await api('/api/social/settings')).status).toBe(403);
    await saveSettings();
  });

  it('lists every post for an episode', async () => {
    const rows = await all(env.DB, 'SELECT id FROM social_posts WHERE episode_id = 1');
    const res = await api('/api/social/episodes/1');
    const d = (await res.json()) as { posts: unknown[] };
    expect(d.posts.length).toBe(rows.length);
  });
});
