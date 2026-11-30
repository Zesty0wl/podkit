/**
 * Listener privacy: the scrub that fills listener IDs and deletes IPs after 24 hours, the
 * privacy_backfill job, the cron hand-off, imported and restored rows, and backups.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { all, first } from '../src/worker/lib/db';
import { importDownloads } from '../src/worker/api/import/records';
import { createBackup } from '../src/worker/api/core/backup';
import { listenerHash } from '../src/worker/stats/privacy';
import { BACKFILL_JOB, CRON_FILL_LIMIT, FILL_BATCH, blankOldIps, fillListeners, privacyBackfillJob, scrubAll, scrubCron } from '../src/worker/stats/scrub';
import { fakeStep, noProgress } from './zen-helpers';

const NOW = new Date();
const iso = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

type Dl = { id: number; ts: string; ip: string; listener: string; network: string; user_agent: string; source: string };
const rows = () => all<Dl>(env.DB, 'SELECT id, ts, ip, listener, network, user_agent, source FROM downloads ORDER BY id');

/** Insert rows the way an import or a pre-0007 database has them: IP, no listener ID. */
async function seed(list: { hoursAgo: number; ip: string; ua?: string; source?: 'media' | 'youtube' }[]) {
  const stmts = list.map((r) =>
    env.DB.prepare(`INSERT INTO downloads (ts, date, hour, ip, user_agent, is_unique, source, views) VALUES (?, ?, 0, ?, ?, 1, ?, 1)`).bind(
      iso(r.hoursAgo),
      iso(r.hoursAgo).slice(0, 10),
      r.ip,
      r.ua ?? 'Overcast/3',
      r.source ?? 'media',
    ),
  );
  for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
}

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('DELETE FROM downloads'), env.DB.prepare('DELETE FROM jobs'), env.DB.prepare(`DELETE FROM events`)]);
});

describe('privacy scrub', () => {
  it('fills listener IDs from the stored IP before deleting IPs older than 24 hours', async () => {
    await seed([
      { hoursAgo: 72, ip: '86.25.116.47' },
      { hoursAgo: 25, ip: '2a02:c7c:1234:5::1', ua: 'Spotify/9' },
      { hoursAgo: 23, ip: '81.2.69.160' },
      { hoursAgo: 1, ip: '81.2.69.160', ua: 'Spotify/9' },
      { hoursAgo: 48, ip: 'youtube', ua: 'YouTube', source: 'youtube' },
    ]);
    // Rows without a listener ID are never blanked: the ID must come from the real address.
    expect(await blankOldIps(env.DB, NOW)).toBe(0);
    expect(await scrubAll(env.DB, env.SECRET_KEY, NOW)).toEqual({ filled: 5, blanked: 2 });
    const r = await rows();
    expect(r[0]).toMatchObject({ ip: '', listener: await listenerHash('86.25.116.47', 'Overcast/3', env.SECRET_KEY), network: '86.25' });
    expect(r[1]).toMatchObject({ ip: '', listener: await listenerHash('2a02:c7c:1234:5::1', 'Spotify/9', env.SECRET_KEY), network: '2a02:c7c:1234' });
    // Newer than 24 hours: the IP stays (for an audited reveal), with its listener ID.
    expect(r[2]).toMatchObject({ ip: '81.2.69.160', listener: await listenerHash('81.2.69.160', 'Overcast/3', env.SECRET_KEY), network: '81.2' });
    expect(r[3]).toMatchObject({ ip: '81.2.69.160', listener: await listenerHash('81.2.69.160', 'Spotify/9', env.SECRET_KEY) });
    // YouTube rows have no listener of their own and no address.
    expect(r[4]).toMatchObject({ ip: '', listener: 'youtube', network: '' });
    // Once the 24 hours pass, the next run deletes the rest.
    expect(await blankOldIps(env.DB, new Date(NOW.getTime() + 24 * 3600_000))).toBe(2);
    expect((await rows()).every((x) => x.ip === '')).toBe(true);
    // Nothing left to do: running again changes nothing.
    expect(await scrubAll(env.DB, env.SECRET_KEY, NOW)).toEqual({ filled: 0, blanked: 0 });
  });

  it('works in bounded batches', async () => {
    await seed(Array.from({ length: 30 }, (_, i) => ({ hoursAgo: 48, ip: `198.51.100.${i}` })));
    expect(await fillListeners(env.DB, env.SECRET_KEY, 10)).toBe(10);
    expect(await blankOldIps(env.DB, NOW, 4)).toBe(4);
    const r = await rows();
    expect(r.filter((x) => x.listener).length).toBe(10);
    expect(r.filter((x) => !x.ip).length).toBe(4);
    expect(r.filter((x) => !x.ip).every((x) => x.listener)).toBe(true);
  });
});

describe('privacy_backfill job', () => {
  it('backfills a large history, YouTube rows included, a batch per step, and can run again safely', async () => {
    const media = Array.from({ length: FILL_BATCH * 2 + 300 }, (_, i) => ({ hoursAgo: 30 + (i % 500), ip: `10.${(i >> 8) & 255}.${i & 255}.1`, ua: `App/${i % 7}` }));
    const youtube = Array.from({ length: 400 }, (_, i) => ({ hoursAgo: 30 + i, ip: 'youtube', ua: 'YouTube', source: 'youtube' as const }));
    const fresh = Array.from({ length: 20 }, (_, i) => ({ hoursAgo: 2, ip: `81.2.69.${i}` }));
    await seed([...media, ...youtube, ...fresh]);
    const total = media.length + youtube.length + fresh.length;

    const step = fakeStep();
    const result = await privacyBackfillJob({ env, jobId: 'job-1', params: { user_id: 0 }, step, progress: noProgress });
    expect(result).toEqual({ filled: total, blanked: media.length });
    expect(step.names[0]).toBe('count');
    expect(step.names.filter((n) => n.startsWith('batch ')).length).toBeGreaterThanOrEqual(Math.ceil(total / FILL_BATCH));
    expect(step.names.at(-1)).toBe('record');

    const r = await rows();
    expect(r.every((x) => x.listener !== '')).toBe(true);
    expect(r.filter((x) => x.source === 'youtube').every((x) => x.listener === 'youtube' && x.ip === '')).toBe(true);
    expect(r.filter((x) => x.ts < iso(24)).every((x) => x.ip === '')).toBe(true);
    expect(r.filter((x) => x.ts > iso(24)).every((x) => x.ip !== '')).toBe(true);
    // IDs were computed from the real addresses before they were deleted.
    const sample = r.find((x) => x.source === 'media' && x.ts < iso(24))!;
    const i = r.indexOf(sample);
    expect(sample.listener).toBe(await listenerHash(media[i].ip, media[i].ua, env.SECRET_KEY));
    expect(sample.network).toBe(media[i].ip.split('.').slice(0, 2).join('.'));

    const ev = await first<{ message: string }>(env.DB, `SELECT message FROM events WHERE source = 'privacy'`);
    expect(ev!.message).toContain('Added listener IDs');
    // Idempotent: a second run (or a resumed one) finds nothing to do.
    expect(await privacyBackfillJob({ env, jobId: 'job-2', params: {}, step: fakeStep(), progress: noProgress })).toEqual({ filled: 0, blanked: 0 });
  }, 60_000);

  it('gives imported Docker rows listener IDs (no importer change needed)', async () => {
    const res = await importDownloads(env, [
      { lid: 1, ts: iso(100), date: iso(100).slice(0, 10), hour: 3, ip: '86.25.116.47', user_agent: 'Overcast/3', source: 'media', is_unique: 1 },
      { lid: 2, ts: iso(1), date: iso(1).slice(0, 10), hour: 3, ip: '81.2.69.160', user_agent: 'Overcast/3', source: 'media', is_unique: 1 },
      { ts: iso(100), date: iso(100).slice(0, 10), hour: 0, ip: 'youtube', user_agent: 'YouTube', source: 'youtube', is_unique: 1, views: 4 },
    ]);
    expect(res.written).toBe(3);
    expect((await rows()).every((x) => x.listener === '')).toBe(true);
    await scrubAll(env.DB, env.SECRET_KEY, NOW);
    const r = await rows();
    expect(r.map((x) => [x.ip, x.listener === '' ? '' : x.listener === 'youtube' ? 'youtube' : 'id'])).toEqual([
      ['', 'id'],
      ['81.2.69.160', 'id'],
      ['', 'youtube'],
    ]);
  });
});

describe('scrub cron', () => {
  function withJobs() {
    const created: { id: string; params: unknown }[] = [];
    const jobs = { create: async (o: { id: string; params: unknown }) => (created.push(o), { id: o.id }) };
    return { env: { ...env, JOBS: jobs } as unknown as Env, created };
  }

  it('handles a small backlog itself and blanks expired IPs', async () => {
    await seed([{ hoursAgo: 30, ip: '86.25.116.47' }, { hoursAgo: 1, ip: '86.25.116.48' }]);
    const { env: e, created } = withJobs();
    await scrubCron(e, NOW);
    expect(created).toHaveLength(0);
    expect((await rows()).map((x) => [x.ip, !!x.listener])).toEqual([['', true], ['86.25.116.48', true]]);
  });

  it('hands a large backlog to the backfill job, once', async () => {
    await seed(Array.from({ length: CRON_FILL_LIMIT + 5 }, (_, i) => ({ hoursAgo: 30, ip: `10.0.${i >> 8}.${i & 255}` })));
    const { env: e, created } = withJobs();
    await scrubCron(e, NOW);
    await scrubCron(e, NOW);
    expect(created).toHaveLength(1);
    const job = await first<{ type: string; status: string }>(env.DB, 'SELECT type, status FROM jobs');
    expect(job).toMatchObject({ type: BACKFILL_JOB, status: 'queued' });
    // The cron left the rows to the job: none were blanked without a listener ID.
    expect((await rows()).every((x) => x.ip !== '' && x.listener === '')).toBe(true);
  });
});

describe('backups', () => {
  it('never carry IP addresses', async () => {
    await seed([{ hoursAgo: 1, ip: '81.2.69.160' }, { hoursAgo: 30, ip: '86.25.116.47' }]);
    await scrubAll(env.DB, env.SECRET_KEY, NOW);
    const b = await createBackup(env, { includeDownloads: true, includeEvents: false, label: 'privacy-test' });
    const obj = await env.MEDIA.get(b.key);
    const text = await new Response(obj!.body.pipeThrough(new DecompressionStream('gzip'))).text();
    const dl = text.split('\n').filter((l) => l.includes('"t":"downloads"')).map((l) => JSON.parse(l).r);
    expect(dl).toHaveLength(2);
    expect(dl.every((r) => r.ip === '' && /^[0-9a-f]{12}$/.test(r.listener))).toBe(true);
    expect(text).not.toContain('81.2.69.160');
    await env.MEDIA.delete(b.key);
  });
});
