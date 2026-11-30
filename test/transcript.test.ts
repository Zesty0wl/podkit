import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { buildTranscriptionPayload } from '../src/worker/integrations/assemblyai/client';
import { boostTerms, correctVtt, keyterms, LEGACY_RIFFOLOGY_GLOSSARY, normaliseGlossary } from '../src/worker/integrations/assemblyai/glossary';
import { formatTimestamp, parseVtt, renameSpeakers, stripFillers, swapSpeakers, transcriptToVtt } from '../src/worker/integrations/assemblyai/vtt';
import { audioUrl, transcriptKeyFor, verifyAudioSignature, webhookSignature, webhookUrl } from '../src/worker/integrations/assemblyai/service';
import { transcribeJob } from '../src/worker/integrations/assemblyai/jobs';
import { transcriptWebhookRoutes } from '../src/worker/integrations/assemblyai/api';
import { expectedDoneAt, transcriptCron } from '../src/worker/integrations/assemblyai/cron';
import { sealSecret, setSetting } from '../src/worker/lib/settings';
import { fakeStep, insertEpisode, json, noProgress, sessionHeaders } from './zen-helpers';

const BASE = 'https://podkit.test';

afterEach(() => {
  vi.unstubAllGlobals();
});

const SAMPLE_VTT = `WEBVTT

1
00:00:00.000 --> 00:00:05.123
<v A Chris>Hello everyone, welcome to Riffology.

2
00:00:05.200 --> 00:00:08.000
<v A Chris>Today it's Kill 'Em All.

3
00:01:02.500 --> 00:01:05.000
<v B Neil>Thanks <b>Chris</b>.
`;

describe('transcript text', () => {
  it('strips fillers and tidies punctuation', () => {
    expect(stripFillers('I mean, uh, um, the album')).toBe('I mean, the album');
    expect(stripFillers('Um, so the album')).toBe('So the album');
    expect(stripFillers("I've got, um, right now, yeah, uh.")).toBe("I've got, right now, yeah.");
    expect(stripFillers('Uh.')).toBe('');
    expect(stripFillers('Yeah, uh-huh. Hummus is a drum hum.')).toBe('Yeah, uh-huh. Hummus is a drum hum.');
    expect(stripFillers('The Umbrella Academy, erm, yes')).toBe('The Umbrella Academy, yes');
  });

  it('builds VTT from utterances with lettered speaker names', () => {
    const vtt = transcriptToVtt(
      {
        utterances: [
          { start: 0, end: 5123, text: 'Um, hello everyone.', speaker: 'A' },
          { start: 5200, end: 8000, text: 'Uh.', speaker: 'B' },
          { start: 3_725_004, end: 3_726_000, text: 'Bye <now>', speaker: 'C' },
        ],
      },
      ['Chris', 'Neil'],
    );
    expect(vtt).toBe('WEBVTT\n\n1\n00:00:00.000 --> 00:00:05.123\n<v A Chris>Hello everyone.\n\n2\n01:02:05.004 --> 01:02:06.000\n<v C Speaker C>Bye now\n');
    expect(formatTimestamp(3_725_004)).toBe('01:02:05.004');
  });

  it('falls back to word chunks and then timed sentences', () => {
    const words = transcriptToVtt({ words: [{ text: 'One', start: 0, end: 100 }, { text: 'um', start: 100, end: 200 }, { text: 'two.', start: 200, end: 300 }, { text: 'Three', start: 400, end: 500 }] });
    expect(words).toContain('00:00:00.000 --> 00:00:00.300\nOne two.');
    expect(words).toContain('00:00:00.400 --> 00:00:00.500\nThree');
    const text = transcriptToVtt({ text: 'First. Second!', audio_duration: 10 });
    expect(text).toContain('00:00:05.000 --> 00:00:10.000\nSecond!');
  });

  it('parses VTT into cues, speaker turns and speakers', () => {
    const p = parseVtt(SAMPLE_VTT.replace(/\n/g, '\r\n'));
    expect(p.cue_count).toBe(3);
    expect(p.speakers).toEqual({ A: 'Chris', B: 'Neil' });
    expect(p.segments).toHaveLength(2);
    expect(p.segments[0]).toMatchObject({ start: 0, start_label: '0:00', speaker: 'Chris', text: "Hello everyone, welcome to Riffology. Today it's Kill 'Em All." });
    expect(p.cues[2]).toMatchObject({ start: 62.5, start_label: '1:02', speaker_letter: 'B', text: 'Thanks Chris.' });
    expect(parseVtt(SAMPLE_VTT, { B: 'Lynsey' }).cues[2].speaker).toBe('Lynsey');
  });

  it('swaps and renames speakers by letter', () => {
    const s = swapSpeakers(SAMPLE_VTT, 'a', 'B');
    expect(s.message).toBe('Swapped: A is now Neil, B is now Chris');
    expect(s.content).toContain('<v A Neil>Hello');
    expect(s.content).toContain('<v B Chris>Thanks');
    expect(() => swapSpeakers(SAMPLE_VTT, 'A', 'A')).toThrow(/itself/);
    expect(() => swapSpeakers(SAMPLE_VTT, 'C', 'D')).toThrow(/Found: A, B/);
    const r = renameSpeakers(SAMPLE_VTT, { B: 'Lynsey <x>' });
    expect(r).toContain('<v B Lynsey x>Thanks');
    expect(r).toContain('<v A Chris>Hello');
  });
});

describe('glossary and AssemblyAI request', () => {
  it('corrects spoken text only, never timestamps or speaker names', () => {
    const vtt = 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\n<v A Rifology Fan>Welcome to Rifology, KILLER MALL time\n';
    const r = correctVtt(vtt, LEGACY_RIFFOLOGY_GLOSSARY);
    expect(r.changes).toBe(2);
    expect(r.content).toContain("<v A Rifology Fan>Welcome to Riffology, Kill 'Em All time");
    expect(correctVtt('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nMegadeth Peacetals\n', LEGACY_RIFFOLOGY_GLOSSARY).content).toContain('Megadeth Peace Sells');
    expect(correctVtt('Rifologyst', LEGACY_RIFFOLOGY_GLOSSARY).changes).toBe(0);
  });

  it('builds the transcript request like Docker PodKit did', () => {
    const p = buildTranscriptionPayload({ audioUrl: 'https://x/a.mp3', speakerCount: 2, glossary: LEGACY_RIFFOLOGY_GLOSSARY, webhookUrl: 'https://show.example/api/transcripts/webhook/j?sig=s' });
    expect(p).toMatchObject({
      audio_url: 'https://x/a.mp3',
      speech_models: ['assemblyai-stt-3-7', 'universal-2'],
      speaker_labels: true,
      punctuate: true,
      format_text: true,
      disfluencies: false,
      speakers_expected: 2,
      webhook_url: 'https://show.example/api/transcripts/webhook/j?sig=s',
    });
    expect(p.keyterms_prompt).toContain('Riffology');
    expect(p.keyterms_prompt).toContain("Kill 'Em All");
    for (const k of ['speech_model', 'word_boost', 'boost_param', 'auto_chapters']) expect(p).not.toHaveProperty(k);
    const q = buildTranscriptionPayload({ audioUrl: 'u', speechModels: ['some-newer-model'] });
    expect(q.speech_models).toEqual(['some-newer-model']);
    expect(q).not.toHaveProperty('speakers_expected');
    expect(q).not.toHaveProperty('keyterms_prompt');
  });

  it('keeps keyterms within AssemblyAI limits', () => {
    const out = keyterms(['one two three four five six seven', 'ok', ...Array(1200).fill('w')]);
    expect(out).not.toContain('one two three four five six seven');
    expect(out.reduce((n, t) => n + t.split(' ').length, 0)).toBe(1000);
    expect(boostTerms({ corrections: [{ from: 'a', to: 'Riffology' }], boost_terms: ['riffology', 'Tool'] })).toEqual(['riffology', 'Tool']);
    expect(normaliseGlossary({ corrections: [{ from: ' x ', to: 'y' }, { from: 'same', to: 'same' }, { nope: 1 }], boost_terms: ['', ' T '] })).toEqual({
      corrections: [{ from: 'x', to: 'y' }],
      boost_terms: ['T'],
    });
  });

  it('names transcripts after the audio file and signs webhooks', async () => {
    expect(transcriptKeyFor({ audio_key: 'riff-97-sepultura-chaos-ad.mp3', slug: 's', transcript_key: null })).toBe('riff-97-sepultura-chaos-ad.vtt');
    expect(transcriptKeyFor({ audio_key: 'episodes/2026/ep1.m4a', slug: 's', transcript_key: null })).toBe('episodes/2026/ep1.vtt');
    // No audio to sit next to: a new key with an unguessable suffix.
    expect(transcriptKeyFor({ audio_key: null, slug: 'my-slug', transcript_key: null })).toMatch(/^transcripts\/my-slug-[a-z2-9]{10}\.vtt$/);
    expect(transcriptKeyFor({ audio_key: 'a.mp3', slug: 's', transcript_key: 'kept.vtt' })).toBe('kept.vtt');
    const url = await webhookUrl(env.SECRET_KEY, 'https://riffology.co', 'job-1');
    expect(url).toBe(`https://riffology.co/api/transcripts/webhook/job-1?sig=${await webhookSignature(env.SECRET_KEY, 'job-1')}`);
    expect(await webhookUrl(env.SECRET_KEY, 'http://localhost:5173', 'job-1')).toBeNull();
  });
});

describe('transcription job', () => {
  it('gives AssemblyAI a signed audio link, submits with a webhook, waits and saves the VTT next to the audio', async () => {
    await setSetting(env.DB, 'ai_settings', { assemblyai_api_key: await sealSecret(env, 'aai-key') });
    await setSetting(env.DB, 'transcript_glossary', LEGACY_RIFFOLOGY_GLOSSARY);
    const id = await insertEpisode({ audio_key: 'riff100-test.mp3', title: 'RIFF100 - Test - Album' });
    await env.MEDIA.put('riff100-test.mp3', new Uint8Array(2048));
    await env.DB.prepare(`UPDATE episodes SET transcript_job_id = 'job-t1', transcript_job_status = 'queued' WHERE id = ?`).bind(id).run();
    await env.DB.prepare(`INSERT INTO transcriptions (job_id, episode_id, status, speakers) VALUES ('job-t1', ?, 'queued', '["Chris","Neil"]')`).bind(id).run();

    const calls: { url: string; method: string; body?: unknown; auth: string | null }[] = [];
    let polls = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const auth = new Headers(init.headers).get('authorization');
      if (url.endsWith('/v2/upload')) {
        const bytes = await new Response(init.body).arrayBuffer();
        calls.push({ url, method, body: bytes.byteLength, auth });
        return json({ upload_url: 'https://cdn.assemblyai.com/upload/abc' });
      }
      if (url.endsWith('/v2/transcript') && method === 'POST') {
        calls.push({ url, method, body: JSON.parse(String(init.body)), auth });
        return json({ id: 'tr_123', status: 'queued' });
      }
      if (url.endsWith('/v2/transcript/tr_123')) {
        polls++;
        calls.push({ url, method, auth });
        return json({
          id: 'tr_123',
          status: 'completed',
          text: 'Welcome to Rifology. Thanks.',
          speech_model_used: 'assemblyai-stt-3-7',
          audio_duration: 3600,
          utterances: [
            { start: 0, end: 2000, text: 'Um, welcome to Rifology.', speaker: 'A' },
            { start: 2100, end: 3000, text: 'Thanks.', speaker: 'B' },
          ],
          words: [{ text: 'Welcome', confidence: 0.9 }, { text: 'Thanks.', confidence: 0.7 }],
        });
      }
      return json({ error: `unexpected ${method} ${url}` }, 500);
    });

    const step = fakeStep();
    const result = (await transcribeJob({ env, jobId: 'job-t1', params: { episode_id: id, speakers: ['Chris', 'Neil'], origin: 'https://riffology.co' }, step, progress: noProgress })) as Record<string, unknown>;

    expect(step.names.slice(0, 5)).toEqual(['upload audio', 'submit to AssemblyAI', 'record submission', 'wait for transcript 0', 'check status 0']);
    // No upload: /v2/upload answers 413 for long episodes, so AssemblyAI fetches a signed link.
    expect(calls.some((c) => c.url.endsWith('/v2/upload'))).toBe(false);
    const submitted = calls[0].body as Record<string, unknown>;
    expect(calls[0]).toMatchObject({ url: 'https://api.assemblyai.com/v2/transcript', auth: 'aai-key' });
    expect(submitted).toMatchObject({ speakers_expected: 2, speaker_labels: true });
    expect(String(submitted.audio_url)).toMatch(/^https:\/\/riffology\.co\/api\/transcripts\/audio\/job-t1\?exp=\d+&sig=/);
    expect(String(submitted.webhook_url)).toMatch(/^https:\/\/riffology\.co\/api\/transcripts\/webhook\/job-t1\?sig=/);
    expect(polls).toBe(2);

    expect(result).toMatchObject({ transcript_key: 'riff100-test.vtt', speech_model: 'assemblyai-stt-3-7', speakers: { A: 'Chris', B: 'Neil' }, glossary_fixes: 1, confidence: 0.8 });
    const vtt = await (await env.MEDIA.get('riff100-test.vtt'))!.text();
    expect(vtt).toContain('<v A Chris>Welcome to Riffology.');
    expect(vtt).toContain('<v B Neil>Thanks.');
    const ep = await env.DB.prepare('SELECT transcript_key, transcript_job_status, transcript_speakers FROM episodes WHERE id = ?').bind(id).first<Record<string, string>>();
    expect(ep).toMatchObject({ transcript_key: 'riff100-test.vtt', transcript_job_status: 'completed' });
    expect(JSON.parse(ep!.transcript_speakers)).toMatchObject({ detected: ['A', 'B'], mapping: { A: 'Chris', B: 'Neil' }, utterance_count: 2 });
    const t = await env.DB.prepare(`SELECT * FROM transcriptions WHERE job_id = 'job-t1'`).first<Record<string, unknown>>();
    expect(t).toMatchObject({ status: 'completed', provider_id: 'tr_123', speech_model: 'assemblyai-stt-3-7', audio_seconds: 3600 });
  });

  it('uploads the audio when the admin origin is not public', async () => {
    await setSetting(env.DB, 'ai_settings', { assemblyai_api_key: await sealSecret(env, 'aai-key') });
    const id = await insertEpisode({ audio_key: 'local.mp3' });
    await env.MEDIA.put('local.mp3', new Uint8Array(512));
    const seen: { url: string; bytes?: number; audioUrl?: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/v2/upload')) {
        seen.push({ url, bytes: (await new Response(init.body).arrayBuffer()).byteLength });
        return json({ upload_url: 'https://cdn.assemblyai.com/upload/local' });
      }
      if ((init.method ?? 'GET') === 'POST') {
        seen.push({ url, audioUrl: (JSON.parse(String(init.body)) as { audio_url: string }).audio_url });
        return json({ id: 'tr_l' });
      }
      return json({ id: 'tr_l', status: 'error', error: 'stop here' });
    });
    await expect(transcribeJob({ env, jobId: 'job-l', params: { episode_id: id, speakers: [], origin: 'http://localhost:5173' }, step: fakeStep(), progress: noProgress })).rejects.toThrow(/stop here/);
    expect(seen[0]).toMatchObject({ url: 'https://api.assemblyai.com/v2/upload', bytes: 512 });
    expect(seen[1]).toMatchObject({ audioUrl: 'https://cdn.assemblyai.com/upload/local' });
  });

  it('serves the audio to AssemblyAI only with a valid, unexpired signature', async () => {
    const id = await insertEpisode({ audio_key: 'link.mp3' });
    const bytes = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);
    await env.MEDIA.put('link.mp3', bytes, { httpMetadata: { contentType: 'audio/mpeg' } });
    await env.DB.prepare(`INSERT INTO jobs (id, type, status, episode_id) VALUES ('job-a1', 'transcribe', 'running', ?), ('job-a2', 'zen', 'running', ?)`).bind(id, id).run();

    const link = (await audioUrl(env.SECRET_KEY, 'https://show.example', 'job-a1'))!;
    expect(link).toMatch(/^https:\/\/show\.example\/api\/transcripts\/audio\/job-a1\?exp=\d+&sig=/);

    const full = await exports.default.fetch(link);
    expect(full.status).toBe(200);
    expect(full.headers.get('content-length')).toBe('1000');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(bytes);

    const part = await exports.default.fetch(link, { headers: { range: 'bytes=10-19' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 10-19/1000');
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(10, 20));

    const head = await exports.default.fetch(link, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('1000');

    // Tampered, missing, expired, other job, wrong job type.
    expect((await exports.default.fetch(link.replace(/sig=.*/, 'sig=nope'))).status).toBe(403);
    expect((await exports.default.fetch(`${BASE}/api/transcripts/audio/job-a1`)).status).toBe(403);
    const old = (await audioUrl(env.SECRET_KEY, 'https://show.example', 'job-a1', Date.now() - 49 * 3600_000))!;
    expect((await exports.default.fetch(old)).status).toBe(403);
    expect(await verifyAudioSignature(env.SECRET_KEY, 'job-a1', new URL(old).searchParams.get('exp'), new URL(old).searchParams.get('sig'))).toBe(false);
    expect((await exports.default.fetch(link.replace('job-a1', 'job-a2'))).status).toBe(403);
    const other = (await audioUrl(env.SECRET_KEY, 'https://show.example', 'job-a2'))!;
    expect((await exports.default.fetch(other)).status).toBe(404);
    expect(await audioUrl(env.SECRET_KEY, 'http://localhost:5173', 'job-a1')).toBeNull();

    // Not counted as a download.
    const downloads = await env.DB.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'downloads'`).first<{ n: number }>();
    if (downloads?.n) {
      const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM downloads WHERE episode_id = ?').bind(id).first<{ n: number }>();
      expect(n?.n).toBe(0);
    }
  });

  it('records AssemblyAI errors on the episode without retrying', async () => {
    await setSetting(env.DB, 'ai_settings', { assemblyai_api_key: await sealSecret(env, 'aai-key') });
    const id = await insertEpisode({ audio_key: 'err.mp3' });
    await env.MEDIA.put('err.mp3', new Uint8Array(16));
    await env.DB.prepare(`UPDATE episodes SET transcript_job_id = 'job-t2', transcript_job_status = 'queued' WHERE id = ?`).bind(id).run();
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/v2/upload')) return json({ upload_url: 'u' });
      if ((init.method ?? 'GET') === 'POST') return json({ id: 'tr_err' });
      return json({ id: 'tr_err', status: 'error', error: 'Audio file is corrupt' });
    });
    await expect(transcribeJob({ env, jobId: 'job-t2', params: { episode_id: id, speakers: [] }, step: fakeStep(), progress: noProgress })).rejects.toThrow(/Audio file is corrupt/);
    const ep = await env.DB.prepare('SELECT transcript_job_status FROM episodes WHERE id = ?').bind(id).first<{ transcript_job_status: string }>();
    expect(ep?.transcript_job_status).toBe('error');
    const t = await env.DB.prepare(`SELECT status, error FROM transcriptions WHERE job_id = 'job-t2'`).first<{ status: string; error: string }>();
    expect(t).toMatchObject({ status: 'error', error: 'AssemblyAI error: Audio file is corrupt' });
  });

  it('applies the glossary to stored transcripts', async () => {
    await setSetting(env.DB, 'transcript_glossary', { corrections: [{ from: 'Samology', to: 'Riffology' }], boost_terms: [] });
    await insertEpisode({ transcript_key: 'g1.vtt' });
    await env.MEDIA.put('g1.vtt', 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\n<v A X>This is Samology\n');
    const r = (await transcribeJob({ env, jobId: 'job-g', params: { action: 'apply_glossary' }, step: fakeStep(), progress: noProgress })) as { corrections: number; files_changed: number };
    expect(r.files_changed).toBeGreaterThanOrEqual(1);
    expect(await (await env.MEDIA.get('g1.vtt'))!.text()).toContain('This is Riffology');
  });
});

describe('AssemblyAI webhook and cron fallback', () => {
  it('only accepts signed callbacks for known jobs', async () => {
    const id = await insertEpisode();
    await env.DB.prepare(`INSERT INTO transcriptions (job_id, episode_id, provider_id, status) VALUES ('job-w', ?, 'tr_w', 'processing')`).bind(id).run();
    const sig = await webhookSignature(env.SECRET_KEY, 'job-w');
    const post = (path: string, body: unknown) =>
      transcriptWebhookRoutes.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, env);
    expect((await post('/job-w?sig=wrong', { transcript_id: 'tr_w', status: 'completed' })).status).toBe(403);
    expect((await post(`/job-other?sig=${sig}`, {})).status).toBe(403);
    expect((await post(`/job-w?sig=${sig}`, { transcript_id: 'tr_other', status: 'completed' })).status).toBe(400);
    const ok = await post(`/job-w?sig=${sig}`, { transcript_id: 'tr_w', status: 'completed' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
  });

  it('polls overdue transcriptions and tidies up finished jobs', async () => {
    expect(expectedDoneAt('2026-11-27T12:00:00Z', 3600)).toBe(Date.parse('2026-11-27T12:00:00Z') + 600_000 + 3600 * 333);
    await setSetting(env.DB, 'ai_settings', { assemblyai_api_key: await sealSecret(env, 'aai-key') });
    const id = await insertEpisode();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO jobs (id, type, status) VALUES ('job-c1', 'transcribe', 'running'), ('job-c2', 'transcribe', 'cancelled')`),
      env.DB.prepare(`INSERT INTO transcriptions (job_id, episode_id, provider_id, status, submitted_at, audio_seconds) VALUES ('job-c1', ?, 'tr_c1', 'processing', '2026-11-27T10:00:00Z', 600)`).bind(id),
      env.DB.prepare(`INSERT INTO transcriptions (job_id, episode_id, provider_id, status, submitted_at) VALUES ('job-c2', ?, 'tr_c2', 'processing', '2026-11-27T10:00:00Z')`).bind(id),
    ]);
    const polled: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      polled.push(url);
      return json({ id: 'tr_c1', status: 'processing' });
    });
    await transcriptCron(env, new Date('2026-11-27T12:00:00Z'));
    expect(polled).toEqual(['https://api.assemblyai.com/v2/transcript/tr_c1']);
    const rows = await env.DB.prepare(`SELECT job_id, status, last_checked_at FROM transcriptions WHERE job_id IN ('job-c1','job-c2') ORDER BY job_id`).all<Record<string, string>>();
    expect(rows.results).toMatchObject([
      { job_id: 'job-c1', status: 'processing', last_checked_at: '2026-11-27T12:00:00Z' },
      { job_id: 'job-c2', status: 'cancelled' },
    ]);
    // Checked a minute ago: not polled again.
    await transcriptCron(env, new Date('2026-11-27T12:01:00Z'));
    expect(polled).toHaveLength(1);
  });
});

describe('/api/transcripts', () => {
  it('serves status, content, speaker edits and VTT upload/download', async () => {
    const h = await sessionHeaders('editor');
    const id = await insertEpisode({ audio_key: 'show/ep-x.mp3', slug: 'ep-x' });

    const status = (await (await exports.default.fetch(`${BASE}/api/transcripts/${id}`, { headers: h })).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ has_transcript: false, has_audio: true, status: 'none' });

    const form = new FormData();
    form.append('file', new File([SAMPLE_VTT], 'x.vtt', { type: 'text/vtt' }));
    const up = await exports.default.fetch(`${BASE}/api/transcripts/${id}/vtt`, { method: 'PUT', headers: h, body: form });
    expect(up.status).toBe(200);
    expect(await up.json()).toMatchObject({ transcript_key: 'show/ep-x.vtt', cue_count: 3 });

    const bad = await exports.default.fetch(`${BASE}/api/transcripts/${id}/vtt`, { method: 'PUT', headers: { ...h, 'Content-Type': 'text/plain' }, body: 'not a transcript' });
    expect(bad.status).toBe(400);

    const content = (await (await exports.default.fetch(`${BASE}/api/transcripts/${id}/content`, { headers: h })).json()) as { speakers: Record<string, string>; segments: unknown[] };
    expect(content.speakers).toEqual({ A: 'Chris', B: 'Neil' });
    expect(content.segments).toHaveLength(2);

    const sw = await exports.default.fetch(`${BASE}/api/transcripts/${id}/swap`, { method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: 'A', to: 'B' }) });
    expect(((await sw.json()) as { message: string }).message).toBe('Swapped: A is now Neil, B is now Chris');

    const ren = await exports.default.fetch(`${BASE}/api/transcripts/${id}/speakers`, { method: 'PUT', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ mapping: { A: 'Lynsey' } }) });
    expect(((await ren.json()) as { speakers: { mapping: Record<string, string> } }).speakers.mapping).toEqual({ A: 'Lynsey', B: 'Chris' });

    const dl = await exports.default.fetch(`${BASE}/api/transcripts/${id}/vtt`, { headers: h });
    expect(dl.headers.get('Content-Type')).toContain('text/vtt');
    expect(dl.headers.get('Content-Disposition')).toContain('ep-x.vtt');
    expect(await dl.text()).toContain('<v A Lynsey>Hello everyone');

    expect((await exports.default.fetch(`${BASE}/api/transcripts/${id}/vtt`, { method: 'DELETE', headers: h })).status).toBe(200);
    expect(await env.MEDIA.get('show/ep-x.vtt')).toBeNull();
    expect((await exports.default.fetch(`${BASE}/api/transcripts/${id}/content`, { headers: h })).status).toBe(404);
  });

  it('refuses to start without AssemblyAI or audio, and guards the glossary', async () => {
    await setSetting(env.DB, 'ai_settings', {});
    const editor = { ...(await sessionHeaders('editor')), 'Content-Type': 'application/json' };
    const id = await insertEpisode({ audio_key: 'a.mp3' });
    const r = await exports.default.fetch(`${BASE}/api/transcripts/${id}/start`, { method: 'POST', headers: editor, body: JSON.stringify({ speakers: ['A'] }) });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(/AssemblyAI is not configured/);
    await setSetting(env.DB, 'ai_settings', { assemblyai_api_key: await sealSecret(env, 'k') });
    const noAudio = await insertEpisode();
    expect((await exports.default.fetch(`${BASE}/api/transcripts/${noAudio}/start`, { method: 'POST', headers: editor, body: '{}' })).status).toBe(400);
    expect((await exports.default.fetch(`${BASE}/api/transcripts/999999`, { headers: editor })).status).toBe(404);

    expect((await exports.default.fetch(`${BASE}/api/transcripts/glossary`, { method: 'PUT', headers: editor, body: '{}' })).status).toBe(403);
    const admin = { ...(await sessionHeaders('admin')), 'Content-Type': 'application/json' };
    const g = await exports.default.fetch(`${BASE}/api/transcripts/glossary`, { method: 'PUT', headers: admin, body: JSON.stringify({ corrections: [{ from: 'Samology', to: 'Riffology' }], boost_terms: ['Tool'] }) });
    expect(await g.json()).toEqual({ corrections: [{ from: 'Samology', to: 'Riffology' }], boost_terms: ['Tool'] });
    expect(await (await exports.default.fetch(`${BASE}/api/transcripts/glossary`, { headers: editor })).json()).toMatchObject({ boost_terms: ['Tool'] });
  });
});
