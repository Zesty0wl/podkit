import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { issueToken, setMcpEnabled } from '../src/worker/mcp/tokens';
import { claimLocal } from '../src/worker/integrations/assemblyai/local';
import { transcriptCron } from '../src/worker/integrations/assemblyai/cron';
import { uploadUrl } from '../src/worker/integrations/assemblyai/service';
import { getEpisode } from '../src/worker/lib/podcast';
import { run } from '../src/worker/lib/db';
import { sealSecret, setSetting } from '../src/worker/lib/settings';
import { insertEpisode, sessionHeaders } from './zen-helpers';

const BASE = 'https://podkit.test';
const vtt = (a: string, b: string) => `WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\n<v A ${a}>Welcome to Samology.\n\n2\n00:00:02.000 --> 00:00:04.000\n<v B ${b}>Hello.\n`;

async function user(role: 'admin' | 'editor' | 'report') {
  const name = `w-${crypto.randomUUID().slice(0, 8)}`;
  const r = await run(env.DB, 'INSERT INTO users (username, email, role) VALUES (?, ?, ?)', name, `${name}@example.test`, role);
  const id = Number(r.meta.last_row_id);
  return { id, token: (await issueToken(env.DB, id, 'worker', false)).token };
}
const call = (token: string | null, method: string, path: string, body?: unknown) =>
  exports.default.fetch(BASE + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': typeof body === 'string' ? 'text/vtt' : 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
const claim = async (token: string) => ((await (await call(token, 'POST', '/api/transcripts/local/claim', { worker: 'Test Mac' })).json()) as { work: any }).work;
async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const r = await call(token, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return ((await r.json()) as any).result as { isError: boolean; structuredContent: any; content: { text: string }[] };
}

beforeEach(async () => {
  await env.DB.batch(['transcriptions', 'jobs', 'episodes'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  await setSetting(env.DB, 'ai_settings', {});
  await setSetting(env.DB, 'local_transcription', { enabled: true, auto: false });
  await setMcpEnabled(env.DB, true);
});

describe('transcribing on your own computer', () => {
  it('queues, hands out, reports progress and saves, with names and glossary from the new file', async () => {
    const { token } = await user('editor');
    await env.MEDIA.put('show/loc.mp3', 'audio-bytes');
    await env.MEDIA.put('show/loc.vtt', vtt('Old', 'Names'));
    await setSetting(env.DB, 'transcript_glossary', { corrections: [{ from: 'Samology', to: 'Riffology' }], boost_terms: [] });
    const id = await insertEpisode({ audio_key: 'show/loc.mp3', transcript_key: 'show/loc.vtt', transcript_speakers: JSON.stringify({ mapping: { A: 'Old', B: 'Names' } }) });

    const start = await call(token, 'POST', `/api/transcripts/${id}/start`, { speakers: ['Ann', 'Bo'] });
    expect(start.status).toBe(202);
    expect(await start.json()).toMatchObject({ provider: 'local', status: 'queued' });
    expect((await call(token, 'POST', `/api/transcripts/${id}/start`, {})).status).toBe(409);

    const work = await claim(token);
    expect(work).toMatchObject({ episode: { id }, speakers: ['Ann', 'Bo'] });
    expect(await claim(token)).toBeNull();
    const audio = await exports.default.fetch(work.audio_url);
    expect(await audio.text()).toBe('audio-bytes');

    const base = `/api/transcripts/local/${work.job_id}`;
    expect((await call(token, 'POST', `${base}/progress`, { claim: work.claim, progress: 0.5, message: 'Part 3 of 6' })).status).toBe(200);
    expect((await call(token, 'POST', `${base}/progress`, { claim: 'someone-else', progress: 0.5 })).status).toBe(409);
    const status = (await (await call(token, 'GET', `/api/transcripts/${id}`)).json()) as any;
    expect(status).toMatchObject({ local: true, configured: false, status: 'processing', job: { status: 'running', progress: 0.5, message: 'Part 3 of 6' }, last: { provider: 'local' } });

    expect((await call(token, 'PUT', `${base}/vtt?claim=${work.claim}`, 'WEBVTT\n')).status).toBe(400);
    const done = await call(token, 'PUT', `${base}/vtt?claim=${work.claim}&model=nemotron`, vtt('Ann', 'Bo'));
    expect(done.status).toBe(200);
    const ep = (await getEpisode(env.DB, id))!;
    expect(ep.transcript_job_status).toBe('completed');
    expect(ep.transcript_speakers).toMatchObject({ mapping: { A: 'Ann', B: 'Bo' }, speech_model: 'nemotron' });
    expect(await (await env.MEDIA.get(ep.transcript_key!))!.text()).toContain('<v A Ann>Welcome to Riffology.');
    expect((await call(token, 'PUT', `${base}/vtt?claim=${work.claim}`, vtt('Late', 'Copy'))).status).toBe(409);
  });

  it('drops cancelled work, records failures, and lets quiet claims be taken over', async () => {
    const { token } = await user('editor');
    const id = await insertEpisode({ audio_key: 'a.mp3' });
    await call(token, 'POST', `/api/transcripts/${id}/start`, {});
    const first = await claim(token);
    await call(token, 'POST', `/api/transcripts/${id}/cancel`, {});
    expect((await call(token, 'POST', `/api/transcripts/local/${first.job_id}/progress`, { claim: first.claim })).status).toBe(409);
    expect(await claim(token)).toBeNull();

    await call(token, 'POST', `/api/transcripts/${id}/start`, {});
    const quiet = await claim(token);
    const later = new Date(Date.now() + 31 * 60_000);
    const taken = await claimLocal(env, { origin: BASE, worker: 'Second', now: later });
    expect(taken!.job_id).toBe(quiet.job_id);
    expect((await call(token, 'PUT', `/api/transcripts/local/${quiet.job_id}/vtt?claim=${quiet.claim}`, vtt('A', 'B'))).status).toBe(409);
    expect((await call(token, 'POST', `/api/transcripts/local/${taken!.job_id}/fail`, { claim: taken!.claim, error: 'Out of memory' })).status).toBe(200);
    expect(await (await call(token, 'GET', `/api/transcripts/${id}`)).json()).toMatchObject({ status: 'error', last: { error: 'Out of memory' } });
  });

  it('queues episodes by itself only when automatic, once each, newest first', async () => {
    const { token } = await user('editor');
    const old = await insertEpisode({ audio_key: 'old.mp3', created_at: '2026-01-01T00:00:00Z' });
    const fresh = await insertEpisode({ audio_key: 'new.mp3', status: 'draft', created_at: '2026-12-01T00:00:00Z' });
    await insertEpisode({ audio_key: 'has.mp3', transcript_key: 'has.vtt' });
    await insertEpisode({ audio_key: 'gone.mp3', status: 'archived' });
    await insertEpisode();
    expect(await claim(token)).toBeNull();
    await setSetting(env.DB, 'local_transcription', { enabled: true, auto: true });
    const a = await claim(token);
    expect(a.episode.id).toBe(fresh);
    await call(token, 'POST', `/api/transcripts/local/${a.job_id}/fail`, { claim: a.claim, error: 'x' });
    expect((await claim(token)).episode.id).toBe(old);
    expect(await claim(token)).toBeNull();
    await setSetting(env.DB, 'local_transcription', { enabled: false, auto: true });
    expect((await call(token, 'POST', `/api/transcripts/${fresh}/start`, { provider: 'local' })).status).toBe(400);
  });

  it('is left alone by the AssemblyAI cron, and is closed to reporters and visitors', async () => {
    await setSetting(env.DB, 'ai_settings', { assemblyai_api_key: await sealSecret(env, 'k') });
    const { token } = await user('editor');
    const id = await insertEpisode({ audio_key: 'a.mp3' });
    await call(token, 'POST', `/api/transcripts/${id}/start`, { provider: 'local' });
    await claim(token);
    await transcriptCron(env, new Date(Date.now() + 86400_000)); // would call AssemblyAI (no network here) if it picked the row up
    expect(await (await call(token, 'GET', `/api/transcripts/${id}`)).json()).toMatchObject({ status: 'processing', last: { status: 'processing' } });

    const reporter = await user('report');
    for (const t of [reporter.token, null]) expect([401, 403]).toContain((await call(t, 'POST', '/api/transcripts/local/claim', {})).status);
    expect((await call(token, 'PUT', '/api/transcripts/local', { enabled: false })).status).toBe(403);
    const admin = { ...(await sessionHeaders('admin')), 'Content-Type': 'application/json' };
    const r = await exports.default.fetch(`${BASE}/api/transcripts/local`, { method: 'PUT', headers: admin, body: JSON.stringify({ auto: true }) });
    expect(await r.json()).toMatchObject({ enabled: true, auto: true, running: 1, seen: { worker: 'Test Mac' } });
  });
});

describe('transcripts over MCP', () => {
  it('gives an upload link that works without a token, for that episode only', async () => {
    const { token, id: uid } = await user('editor');
    const id = await insertEpisode({ audio_key: 'up.mp3' });
    const other = await insertEpisode({ audio_key: 'other.mp3' });
    const r = (await mcp(token, 'create_transcript_upload', { episode: id })).structuredContent;
    expect(r).toMatchObject({ episode_id: id, method: 'PUT', replaces_transcript: false });
    expect(r.upload_url.startsWith(`${BASE}/api/transcripts/upload/${id}?`)).toBe(true);
    const put = (url: string, body = vtt('Ann', 'Bo')) => exports.default.fetch(url, { method: 'PUT', headers: { 'Content-Type': 'text/vtt' }, body });

    expect((await put(r.upload_url.replace(`/upload/${id}`, `/upload/${other}`))).status).toBe(403);
    expect((await put(r.upload_url.replace(/sig=.*/, 'sig=nope'))).status).toBe(403);
    expect((await put((await uploadUrl(env.SECRET_KEY, BASE, id, uid, Date.now() - 16 * 60_000)).url)).status).toBe(403);
    expect((await put(r.upload_url, 'hello')).status).toBe(400);
    expect((await put(r.upload_url, 'WEBVTT\n')).status).toBe(400);
    expect((await getEpisode(env.DB, id))!.transcript_key).toBeNull();
    expect(await (await put(r.upload_url)).json()).toMatchObject({ ok: true, cue_count: 2 });
    expect((await getEpisode(env.DB, id))!.transcript_speakers).toMatchObject({ mapping: { A: 'Ann', B: 'Bo' } });

    await run(env.DB, 'UPDATE users SET is_active = 0 WHERE id = ?', uid);
    expect((await put(r.upload_url)).status).toBe(403);
  });

  it('update_episode takes speaker names from the new transcript', async () => {
    const { token } = await user('editor');
    await env.MEDIA.put('transcripts/was.vtt', vtt('Neil', 'Chris'));
    const id = await insertEpisode({ transcript_key: 'transcripts/was.vtt', transcript_speakers: JSON.stringify({ mapping: { A: 'Neil', B: 'Chris' } }) });
    expect((await mcp(token, 'update_episode', { episode: id, transcript_vtt: vtt('Chris', 'Neil') })).isError).toBe(false);
    expect((await getEpisode(env.DB, id))!.transcript_speakers).toMatchObject({ mapping: { A: 'Chris', B: 'Neil' } });
  });

  it('transcribe_episode can use your own computer', async () => {
    const { token } = await user('editor');
    const id = await insertEpisode({ audio_key: 'm.mp3' });
    expect((await mcp(token, 'transcribe_episode', { episode: id })).structuredContent).toMatchObject({ status: 'queued', provider: 'local' });
    expect((await claim(token)).audio_url).toMatch(/^https:\/\/podkit\.test\/api\/transcripts\/audio\//);
  });
});
