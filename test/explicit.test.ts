import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { hasStrongLanguage, markIfExplicit, strongLanguageTimes } from '../src/worker/lib/explicit';
import { getEpisode } from '../src/worker/lib/podcast';
import { setSetting } from '../src/worker/lib/settings';
import { issueToken, setMcpEnabled } from '../src/worker/mcp/tokens';
import { insertEpisode, sessionHeaders } from './zen-helpers';

const BASE = 'https://podkit.test';
const vtt = (...lines: string[]) =>
  `WEBVTT\n\n${lines.map((l, i) => `${i + 1}\n00:0${i}:00.000 --> 00:0${i}:30.000\n<v A Ann>${l}\n`).join('\n')}`;
const SWEARY = vtt('Welcome back.', 'That riff is fucking brilliant.', 'Holy shit.');
const explicit = async (id: number) => (await getEpisode(env.DB, id))!.explicit;

beforeEach(async () => {
  await setSetting(env.DB, 'ai_settings', {});
});

describe('strong language', () => {
  it.each(['Fucking hell', 'what the fuck', 'motherfuckers', 'bullshit', 'a shitty amp', 'you dickhead', 'an absolute bell end', 'bellends', 'bollocks', 'wankers', 'what a prick', 'oh f*** off', 'arsehole'])('finds "%s"', (t) => {
    expect(hasStrongLanguage(t)).toBe(true);
  });
  it.each([
    'Bruce Dickinson', 'Scunthorpe', 'Moby Dick by Led Zeppelin', 'Pussycat Dolls', 'Buzzcocks', 'cocktails', 'Fukuda', 'Fukushima', 'a scrap of paper', 'rehearse the bass',
    'Sex Pistols', 'bloody hell, that is crap', 'the bell ending', 'Matsushita', 'pricked my finger', 'swanky', 'a niggling doubt', 'snigger', 'mishit', 'five **stars**', 'chinks of light in the Czech night',
  ])('leaves "%s" alone', (t) => {
    expect(hasStrongLanguage(t)).toBe(false);
  });
  it('gives the times, and ignores speaker names', () => {
    expect(strongLanguageTimes(SWEARY)).toHaveLength(2);
    expect(strongLanguageTimes('WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\n<v A Shitty Steve>Hello.\n')).toEqual([]);
  });
});

describe('marking episodes', () => {
  it('turns the label on once, logs it, and never turns it off', async () => {
    const id = await insertEpisode({ title: 'Loud' });
    expect(await markIfExplicit(env, { id, title: 'Loud' }, vtt('All clean.'))).toBe(false);
    expect(await explicit(id)).toBe(false);
    expect(await markIfExplicit(env, { id, title: 'Loud' }, SWEARY)).toBe(true);
    expect(await explicit(id)).toBe(true);
    expect(await markIfExplicit(env, { id, title: 'Loud' }, SWEARY)).toBe(false);
    await markIfExplicit(env, { id, title: 'Loud' }, vtt('All clean.'));
    expect(await explicit(id)).toBe(true);
    const log = await env.DB.prepare(`SELECT message FROM events WHERE message LIKE 'Marked “Loud” explicit%'`).all<{ message: string }>();
    expect(log.results).toHaveLength(1);
    expect(log.results[0].message).toMatch(/and 1 other place$/);
  });

  it('checks uploads, but leaves a label someone turned off alone when speakers are edited', async () => {
    const h = await sessionHeaders('editor');
    const id = await insertEpisode({ audio_key: 'show/loud.mp3' });
    const up = await exports.default.fetch(`${BASE}/api/transcripts/${id}/vtt`, { method: 'PUT', headers: { ...h, 'Content-Type': 'text/vtt' }, body: SWEARY });
    expect(up.status).toBe(200);
    expect(await explicit(id)).toBe(true);
    await env.DB.prepare('UPDATE episodes SET explicit = 0 WHERE id = ?').bind(id).run();
    const ren = await exports.default.fetch(`${BASE}/api/transcripts/${id}/speakers`, { method: 'PUT', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ mapping: { A: 'Bo' } }) });
    expect(ren.status).toBe(200);
    expect(await explicit(id)).toBe(false);
  });

  it('checks transcripts sent over MCP unless a value is passed', async () => {
    await setMcpEnabled(env.DB, true);
    const name = `m-${crypto.randomUUID().slice(0, 8)}`;
    const u = await env.DB.prepare(`INSERT INTO users (username, email, role) VALUES (?, ?, 'editor') RETURNING id`).bind(name, `${name}@example.test`).first<{ id: number }>();
    const { token } = await issueToken(env.DB, u!.id, 'x', false);
    const update = (args: Record<string, unknown>) =>
      exports.default.fetch(`${BASE}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_episode', arguments: args } }),
      });
    const id = await insertEpisode();
    await update({ episode: String(id), transcript_vtt: SWEARY, explicit: false });
    expect(await explicit(id)).toBe(false);
    await update({ episode: String(id), transcript_vtt: SWEARY });
    expect(await explicit(id)).toBe(true);
  });

  it('can be switched off in settings', async () => {
    const h = { ...(await sessionHeaders('admin')), 'Content-Type': 'application/json' };
    const get = async () => ((await (await exports.default.fetch(`${BASE}/api/zen/settings`, { headers: h })).json()) as any).settings.auto_explicit;
    expect(await get()).toBe(true);
    const put = (v: unknown) => exports.default.fetch(`${BASE}/api/zen/settings`, { method: 'PUT', headers: h, body: JSON.stringify({ auto_explicit: v }) });
    expect((await put('no')).status).toBe(400);
    expect((await put(false)).status).toBe(200);
    expect(await get()).toBe(false);
    const id = await insertEpisode();
    expect(await markIfExplicit(env, { id, title: 'Quiet' }, SWEARY)).toBe(false);
    expect(await explicit(id)).toBe(false);
  });
});
