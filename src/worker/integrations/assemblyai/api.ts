/**
 * /api/transcripts: AssemblyAI transcription and transcript editing for episodes.
 *
 *   POST   /webhook/:jobId?sig=…        AssemblyAI callback (no session; HMAC-verified)
 *   GET    /audio/:jobId?exp=…&sig=…     the episode audio for AssemblyAI to fetch (no session; HMAC-verified, expiring)
 *   GET    /glossary                     editor     PUT /glossary (admin)
 *   POST   /glossary/apply               admin: re-apply corrections to all transcripts (job)
 *   GET    /:episodeId                   status, speakers, current job
 *   POST   /:episodeId/start             {speakers: ['Chris', 'Neil']} -> job
 *   POST   /:episodeId/cancel
 *   GET    /:episodeId/content           parsed transcript (cues, segments, speakers, raw)
 *   POST   /:episodeId/swap              {from: 'A', to: 'B'}
 *   PUT    /:episodeId/speakers          {mapping: {A: 'Neil'}}
 *   GET    /:episodeId/vtt               download     PUT (upload)     DELETE
 *   GET    /:episodeId/history           past transcription attempts
 */
import { Hono } from 'hono';
import type { AppEnv } from '../../types';
import { requireRole } from '../../lib/auth';
import { all, first, run } from '../../lib/db';
import { badRequest, conflict, jsonBody, notFound } from '../../lib/http';
import { logEvent } from '../../lib/events';
import { nowIso } from '../../lib/time';
import { setSetting } from '../../lib/settings';
import { getEpisode, mediaUrl, type Episode } from '../../lib/podcast';
import { cancelJob, getJob, sendJobEvent, startJob } from '../../jobs/queue';
import { getAssemblyAiKey } from './client';
import { getGlossary, GLOSSARY_KEY, normaliseGlossary } from './glossary';
import { loadVtt, saveVtt, speakerInfoFromVtt, verifyAudioSignature, verifyWebhookSignature, VTT_CONTENT_TYPE, type SpeakerInfo } from './service';
import { parseRange, resolveRange } from '../../media/range';
import { isVtt, parseVtt, renameSpeakers, swapSpeakers } from './vtt';

const MAX_VTT_BYTES = 5 * 1024 * 1024;

/**
 * The episode audio for one transcription job, for AssemblyAI to fetch. Mount it ahead of the
 * /api/* session + CSRF middleware (see index.ts). Served straight from R2 with Range support and
 * never logged as a download.
 */
export const transcriptAudioRoutes = new Hono<AppEnv>().on(['GET', 'HEAD'], '/:jobId', async (c) => {
  const jobId = c.req.param('jobId');
  if (!(await verifyAudioSignature(c.env.SECRET_KEY, jobId, c.req.query('exp'), c.req.query('sig')))) {
    return c.json({ error: 'Invalid or expired link' }, 403);
  }
  const job = await getJob(c.env.DB, jobId);
  if (!job || job.type !== 'transcribe' || !job.episode_id) return c.json({ error: 'Unknown job' }, 404);
  const ep = await getEpisode(c.env.DB, job.episode_id);
  if (!ep?.audio_key) return c.json({ error: 'No audio' }, 404);

  const head = await c.env.MEDIA.head(ep.audio_key);
  if (!head) return c.json({ error: 'No audio' }, 404);
  const size = head.size;
  const type = head.httpMetadata?.contentType || ep.audio_mime_type || 'audio/mpeg';
  const base = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'private, no-store', etag: head.httpEtag };

  const range = resolveRange(parseRange(c.req.header('range')), size);
  if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...base, 'content-range': `bytes */${size}` } });
  if (c.req.method === 'HEAD') {
    return new Response(null, { status: 200, headers: { ...base, 'content-length': String(size) } });
  }
  if (range) {
    const obj = await c.env.MEDIA.get(ep.audio_key, { range: { offset: range.start, length: range.end - range.start + 1 } });
    if (!obj) return c.json({ error: 'No audio' }, 404);
    return new Response(obj.body, {
      status: 206,
      headers: { ...base, 'content-length': String(range.end - range.start + 1), 'content-range': `bytes ${range.start}-${range.end}/${size}` },
    });
  }
  const obj = await c.env.MEDIA.get(ep.audio_key);
  if (!obj) return c.json({ error: 'No audio' }, 404);
  return new Response(obj.body, { status: 200, headers: { ...base, 'content-length': String(size) } });
});

/** AssemblyAI webhook. Mount it ahead of the /api/* session + CSRF middleware (see index.ts). */
export const transcriptWebhookRoutes = new Hono<AppEnv>().post('/:jobId', async (c) => {
  const jobId = c.req.param('jobId');
  if (!(await verifyWebhookSignature(c.env.SECRET_KEY, jobId, c.req.query('sig')))) {
    return c.json({ error: 'Invalid signature' }, 403);
  }
  let body: { transcript_id?: string; status?: string } = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Expected a JSON body' }, 400);
  }
  const row = await first<{ provider_id: string | null; status: string; episode_id: number }>(
    c.env.DB,
    'SELECT provider_id, status, episode_id FROM transcriptions WHERE job_id = ?',
    jobId,
  );
  if (!row) return c.json({ error: 'Unknown job' }, 404);
  if (row.provider_id && body.transcript_id && body.transcript_id !== row.provider_id) return c.json({ error: 'Transcript does not match this job' }, 400);
  const job = await getJob(c.env.DB, jobId);
  if ((row.status === 'processing' || row.status === 'queued') && job && (job.status === 'queued' || job.status === 'running')) {
    try {
      await sendJobEvent(c.env, jobId, 'transcript', { transcript_id: body.transcript_id ?? row.provider_id, status: body.status ?? 'unknown', via: 'webhook' });
    } catch (err) {
      // The job may have ended or been cancelled; AssemblyAI shouldn't retry because of that.
      console.warn(JSON.stringify({ source: 'transcripts', message: 'webhook could not resume job', jobId, error: String(err) }));
    }
    await logEvent(c.env.DB, 'transcripts', `AssemblyAI reported ${body.status ?? 'an update'} for episode ${row.episode_id}`, {
      level: 'debug',
      data: { jobId, transcriptId: body.transcript_id },
    });
  }
  return c.json({ ok: true });
});

async function episodeOr404(db: D1Database, idParam: string): Promise<Episode> {
  const ep = await getEpisode(db, Number(idParam));
  if (!ep) notFound('Episode not found');
  return ep;
}

const ACTIVE = new Set(['queued', 'processing']);

async function statusFor(env: Env, ep: Episode, requestUrl: string) {
  const job = ep.transcript_job_id ? await getJob(env.DB, ep.transcript_job_id) : null;
  const last = await first<Record<string, unknown>>(
    env.DB,
    'SELECT job_id, status, speakers, speech_model, audio_seconds, word_count, error, submitted_at, completed_at, created_at FROM transcriptions WHERE episode_id = ? ORDER BY created_at DESC LIMIT 1',
    ep.id,
  );
  const origin = new URL(requestUrl).origin;
  return {
    episode_id: ep.id,
    configured: !!(await getAssemblyAiKey(env)),
    has_audio: !!ep.audio_key,
    has_transcript: !!ep.transcript_key,
    transcript_key: ep.transcript_key,
    transcript_url: mediaUrl(origin, ep.transcript_key),
    status: ep.transcript_job_status || 'none',
    job_id: ep.transcript_job_id,
    job: job
      ? { id: job.id, status: job.status, progress: job.progress, message: job.message, error: job.error, result: job.result ? JSON.parse(job.result) : null }
      : null,
    speakers: ep.transcript_speakers as SpeakerInfo,
    last: last ? { ...last, speakers: JSON.parse(String(last.speakers || '[]')) } : null,
  };
}

async function readUpload(c: { req: { header: (n: string) => string | undefined; parseBody: () => Promise<Record<string, unknown>>; text: () => Promise<string> } }): Promise<string> {
  const type = c.req.header('Content-Type') ?? '';
  let text: string;
  if (type.includes('multipart/form-data')) {
    const form = await c.req.parseBody();
    const f = form.file;
    if (!(f instanceof File)) badRequest('Attach the transcript as "file"');
    if (f.size > MAX_VTT_BYTES) badRequest('Transcript is too large (5 MB at most)');
    text = await f.text();
  } else {
    text = await c.req.text();
    if (text.length > MAX_VTT_BYTES) badRequest('Transcript is too large (5 MB at most)');
  }
  text = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (!isVtt(text)) badRequest('That is not a WebVTT file (it must start with "WEBVTT")');
  return text;
}

export const transcriptApi = new Hono<AppEnv>()
  .route('/webhook', transcriptWebhookRoutes)

  // ---- Glossary ----
  .get('/glossary', requireRole('editor'), async (c) => c.json(await getGlossary(c.env.DB)))
  .put('/glossary', requireRole('admin'), async (c) => {
    const g = normaliseGlossary(await jsonBody(c.req));
    await setSetting(c.env.DB, GLOSSARY_KEY, g);
    await logEvent(c.env.DB, 'transcripts', `Updated the transcript glossary (${g.corrections.length} corrections, ${g.boost_terms.length} terms)`, { userId: c.var.user?.id });
    return c.json(g);
  })
  .post('/glossary/apply', requireRole('admin'), async (c) => {
    const jobId = await startJob(c.env, 'transcribe', { action: 'apply_glossary' }, { userId: c.var.user?.id, message: 'Queued' });
    return c.json({ job_id: jobId, status: 'queued' }, 202);
  })

  // ---- Per-episode ----
  .get('/:episodeId{[0-9]+}', requireRole('editor'), async (c) => {
    const ep = await episodeOr404(c.env.DB, c.req.param('episodeId'));
    return c.json(await statusFor(c.env, ep, c.req.url));
  })
  .get('/:episodeId{[0-9]+}/history', requireRole('editor'), async (c) => {
    const id = Number(c.req.param('episodeId'));
    const rows = await all<Record<string, unknown>>(c.env.DB, 'SELECT * FROM transcriptions WHERE episode_id = ? ORDER BY created_at DESC LIMIT 20', id);
    return c.json({ transcriptions: rows.map((r) => ({ ...r, speakers: JSON.parse(String(r.speakers || '[]')) })) });
  })
  .post('/:episodeId{[0-9]+}/start', requireRole('editor'), async (c) => {
    const ep = await episodeOr404(c.env.DB, c.req.param('episodeId'));
    if (!(await getAssemblyAiKey(c.env))) badRequest('AssemblyAI is not configured. Add an API key in AI & transcription settings.');
    if (!ep.audio_key) badRequest('Episode has no audio file');
    if (ep.transcript_job_id && ACTIVE.has(ep.transcript_job_status)) {
      const job = await getJob(c.env.DB, ep.transcript_job_id);
      if (job && (job.status === 'queued' || job.status === 'running')) conflict('Transcription already in progress');
    }
    const body = await jsonBody<{ speakers?: unknown }>(c.req);
    const names = (Array.isArray(body.speakers) ? body.speakers : [])
      .filter((s): s is string => typeof s === 'string')
      .map((s) => s.replace(/[<>]/g, '').trim().slice(0, 80))
      .filter(Boolean)
      .slice(0, 10);
    const origin = new URL(c.req.url).origin;
    const jobId = await startJob(c.env, 'transcribe', { episode_id: ep.id, speakers: names, origin }, { episodeId: ep.id, userId: c.var.user?.id, message: 'Queued' });
    await c.env.DB.batch([
      c.env.DB.prepare(`INSERT OR IGNORE INTO transcriptions (job_id, episode_id, status, speakers) VALUES (?, ?, 'queued', ?)`).bind(jobId, ep.id, JSON.stringify(names)),
      c.env.DB.prepare(`UPDATE episodes SET transcript_job_id = ?, transcript_job_status = 'queued', updated_at = ? WHERE id = ?`).bind(jobId, nowIso(), ep.id),
    ]);
    await logEvent(c.env.DB, 'transcripts', `Started transcription for "${ep.title}"`, { userId: c.var.user?.id, data: { jobId, speakers: names } });
    return c.json({ job_id: jobId, status: 'queued', speakers: names }, 202);
  })
  .post('/:episodeId{[0-9]+}/cancel', requireRole('editor'), async (c) => {
    const ep = await episodeOr404(c.env.DB, c.req.param('episodeId'));
    if (ep.transcript_job_id) {
      await cancelJob(c.env, ep.transcript_job_id);
      await run(c.env.DB, `UPDATE transcriptions SET status = 'cancelled', completed_at = ? WHERE job_id = ? AND status IN ('queued', 'processing')`, nowIso(), ep.transcript_job_id);
    }
    await run(c.env.DB, `UPDATE episodes SET transcript_job_id = NULL, transcript_job_status = '', updated_at = ? WHERE id = ?`, nowIso(), ep.id);
    await logEvent(c.env.DB, 'transcripts', `Cancelled transcription for "${ep.title}"`, { userId: c.var.user?.id, data: { jobId: ep.transcript_job_id } });
    return c.json({ ok: true, message: 'Transcription cancelled' });
  })
  .get('/:episodeId{[0-9]+}/content', requireRole('editor'), async (c) => {
    const ep = await episodeOr404(c.env.DB, c.req.param('episodeId'));
    const vtt = await loadVtt(c.env, ep);
    if (vtt === null) notFound(ep.transcript_key ? 'Transcript file not found' : 'No transcript file');
    const parsed = parseVtt(vtt);
    return c.json({ ...parsed, transcript_key: ep.transcript_key, transcript_url: mediaUrl(new URL(c.req.url).origin, ep.transcript_key) });
  })
  .post('/:episodeId{[0-9]+}/swap', requireRole('editor'), async (c) => {
    const ep = await episodeOr404(c.env.DB, c.req.param('episodeId'));
    const { from, to } = await jsonBody<{ from?: string; to?: string }>(c.req);
    if (!from || !to) badRequest('Must specify from and to speakers');
    const vtt = await loadVtt(c.env, ep);
    if (vtt === null) badRequest('No transcript file');
    let out: { content: string; message: string };
    try {
      out = swapSpeakers(vtt, from, to);
    } catch (err) {
      badRequest(err instanceof Error ? err.message : String(err));
    }
    const info = speakerInfoFromVtt(out.content, ep.transcript_speakers as SpeakerInfo);
    await saveVtt(c.env, ep, out.content, info);
    await logEvent(c.env.DB, 'transcripts', `${out.message} in "${ep.title}"`, { userId: c.var.user?.id });
    return c.json({ ok: true, message: out.message, speakers: info });
  })
  .put('/:episodeId{[0-9]+}/speakers', requireRole('editor'), async (c) => {
    const ep = await episodeOr404(c.env.DB, c.req.param('episodeId'));
    const { mapping } = await jsonBody<{ mapping?: Record<string, unknown> }>(c.req);
    if (!mapping || typeof mapping !== 'object') badRequest('mapping must be an object such as {"A": "Neil"}');
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(mapping)) {
      if (!/^[A-Za-z0-9]{1,3}$/.test(k) || typeof v !== 'string') badRequest('mapping keys are speaker letters and values are names');
      clean[k] = v.replace(/[<>]/g, '').trim().slice(0, 80);
    }
    const vtt = await loadVtt(c.env, ep);
    if (vtt === null) badRequest('No transcript file');
    const content = renameSpeakers(vtt, clean);
    const info = speakerInfoFromVtt(content, ep.transcript_speakers as SpeakerInfo);
    await saveVtt(c.env, ep, content, info);
    await logEvent(c.env.DB, 'transcripts', `Renamed speakers in "${ep.title}"`, { userId: c.var.user?.id, data: clean });
    return c.json({ ok: true, speakers: info });
  })
  .get('/:episodeId{[0-9]+}/vtt', requireRole('editor'), async (c) => {
    const ep = await episodeOr404(c.env.DB, c.req.param('episodeId'));
    const vtt = await loadVtt(c.env, ep);
    if (vtt === null) notFound('No transcript file');
    const name = (ep.transcript_key ?? `${ep.slug}.vtt`).split('/').pop() ?? 'transcript.vtt';
    return c.body(vtt, 200, {
      'Content-Type': VTT_CONTENT_TYPE,
      'Content-Disposition': `attachment; filename="${name.replace(/["\\\r\n]/g, '_')}"`,
      'Cache-Control': 'no-store',
    });
  })
  .put('/:episodeId{[0-9]+}/vtt', requireRole('editor'), async (c) => {
    const ep = await episodeOr404(c.env.DB, c.req.param('episodeId'));
    const text = await readUpload(c);
    const info = speakerInfoFromVtt(text, {});
    const key = await saveVtt(c.env, ep, text, info);
    await logEvent(c.env.DB, 'transcripts', `Uploaded a transcript for "${ep.title}"`, { userId: c.var.user?.id, data: { key, cues: info.utterance_count } });
    return c.json({ ok: true, transcript_key: key, speakers: info, cue_count: info.utterance_count });
  })
  .delete('/:episodeId{[0-9]+}/vtt', requireRole('editor'), async (c) => {
    const ep = await episodeOr404(c.env.DB, c.req.param('episodeId'));
    if (ep.transcript_key) await c.env.MEDIA.delete(ep.transcript_key);
    await run(c.env.DB, `UPDATE episodes SET transcript_key = NULL, transcript_speakers = '{}', updated_at = ? WHERE id = ?`, nowIso(), ep.id);
    await logEvent(c.env.DB, 'transcripts', `Deleted the transcript for "${ep.title}"`, { userId: c.var.user?.id, data: { key: ep.transcript_key } });
    return c.json({ ok: true });
  });
