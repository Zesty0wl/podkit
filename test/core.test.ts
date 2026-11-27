import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { hashPassword, verifyPassword, encryptString, decryptString } from '../src/worker/lib/crypto';
import { zonedParts, zonedToUtc } from '../src/worker/lib/time';
import { getPodcast } from '../src/worker/lib/podcast';

describe('core', () => {
  it('serves /health', async () => {
    const res = await exports.default.fetch('https://podkit.test/health');
    expect(res.status).toBe(200);
  });

  it('hashes and verifies passwords', async () => {
    const h = await hashPassword('correct horse');
    expect(await verifyPassword('correct horse', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
  });

  it('round-trips encrypted secrets', async () => {
    const c = await encryptString(env.SECRET_KEY, 'sk-test');
    expect(await decryptString(env.SECRET_KEY, c)).toBe('sk-test');
  });

  it('converts show-local times across DST', () => {
    expect(zonedToUtc('2026-07-01T14:00', 'Europe/London').toISOString()).toBe('2026-07-01T13:00:00.000Z');
    expect(zonedToUtc('2026-12-01T14:00', 'Europe/London').toISOString()).toBe('2026-12-01T14:00:00.000Z');
    expect(zonedParts(new Date('2026-07-01T23:30:00Z'), 'Europe/London').date).toBe('2026-07-02');
  });

  it('has a default podcast row', async () => {
    const p = await getPodcast(env.DB);
    expect(p.title).toBe('My Podcast');
    expect(p.theme.preset).toBe('default');
  });
});
