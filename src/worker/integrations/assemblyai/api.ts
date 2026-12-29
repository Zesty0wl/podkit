/**
 * /api/transcripts: transcription (AssemblyAI or your own computer) and transcript editing for episodes.
 *
 *   POST   /webhook/:jobId?sig=…        AssemblyAI callback (no session; HMAC-verified)
 *   GET    /audio/:jobId?exp=…&sig=…     the episode audio for AssemblyAI to fetch (no session; HMAC-verified, expiring)
 *   PUT    /upload/:episodeId?user=…&exp=…&sig=…  a transcript file (no session; HMAC-verified, expiring)
 *   /local/*                             the queue for your own computer (see local.ts)
 *   GET    /glossary                     editor     PUT /glossary (admin)
 *   POST   /glossary/apply               admin: re-apply corrections to all transcripts (job)
 *   GET    /:episodeId                   status, speakers, current job
 *   POST   /:episodeId/start             {speakers: ['Chris', 'Neil'], provider?: 'assemblyai' | 'local'} -> job
 *   POST   /:episodeId/cancel
 *   GET    /:episodeId/content           parsed transcript (cues, segments, speakers, raw)
 *   POST   /:episodeId/swap              {from: 'A', to: 'B'}
 *   PUT    /:episodeId/speakers          {mapping: {A: 'Neil'}}
 *   GET    /:episodeId/vtt               download     PUT (upload)     DELETE
 *   GET    /:episodeId/history           past transcription attempts
 */
import { Hono } from 'hono';
import type { AppEnv } from '../../types';
import { requireRole, roleAtLeast, type Role } from '../../lib/auth';
import { all, first, run } from '../../lib/db';
import { badRequest, conflict, jsonBody, notFound } from '../../lib/http';
import { logEvent } from '../../lib/events';
import { markIfExplicit } from '../../lib/explicit';
import { nowIso } from '../../lib/time';
import { setSetting } from '../../lib/settings';
import { getEpisode, mediaUrl, type Episode } from '../../lib/podcast';
import { getJob, sendJobEvent, startJob } from '../../jobs/queue';
import { getAssemblyAiKey } from './client';
import { getGlossary, GLOSSARY_KEY, normaliseGlossary } from './glossary';
import { loadVtt, saveVtt, speakerInfoFromVtt, verifyAudioSignature, verifyUploadSignature, verifyWebhookSignature, VTT_CONTENT_TYPE, type SpeakerInfo } from './service';
import {
  cancelTranscription,
  claimLocal,
  cleanNames,
  getLocalSettings,
  localComplete,
  localFail,
  localProgress,
  localStatus,
  PROVIDER_LABEL,
  setLocalSettings,
  startTranscription,
  TranscriptionError,
} from './local';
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

/** Transcript upload links (create_transcript_upload in MCP). Mount it ahead of the /api/* session + CSRF middleware (see index.ts). */
export const transcriptUploadRoutes = new Hono<AppEnv>().put('/:episodeId{[0-9]+}', async (c) => {
  const id = Number(c.req.param('episodeId'));
  if (!(await verifyUploadSignature(c.env.SECRET_KEY, id, c.req.query()))) return c.json({ error: 'Invalid or expired link' }, 403);
  // The person who asked for the link must still be allowed to edit episodes.
  const user = await first<{ id: number; role: Role; is_active: number }>(c.env.DB, 'SELECT id, role, is_active FROM users WHERE id = ?', Number(c.req.query('user')));
  if (!user?.is_active || !roleAtLeast(user.role, 'editor')) return c.json({ error: 'Invalid or expired link' }, 403);
  return c.json(await storeUpload(c.env, await episodeOr404(c.env.DB, String(id)), await readUpload(c), user.id));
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

/** Replace an episode's transcript with an uploaded one. Speaker names come from the new file only. */
async function storeUpload(env: Env, ep: Episode, text: string, userId: number | undefined) {
  const info = speakerInfoFromVtt(text, {});
  if (!info.utterance_count) badRequest('That transcript has no captions in it');
  const key = await saveVtt(env, ep, text, info);
  await markIfExplicit(env, ep, text);
  await logEvent(env.DB, 'transcripts', `Uploaded a transcript for "${ep.title}"`, { userId, data: { key, cues: info.utterance_count } });
  return { ok: true, transcript_key: key, speakers: info, cue_count: info.utterance_count };
}

/** Run a transcription action, reporting its TranscriptionErrors as 400 or 409. */
async function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof TranscriptionError) (err.conflict ? conflict : badRequest)(err.message);
    throw err;
  }
}

async function statusFor(env: Env, ep: Episode, requestUrl: string) {
  const job = ep.transcript_job_id ? await getJob(env.DB, ep.transcript_job_id) : null;
  const last = await first<Record<string, unknown>>(
    env.DB,
    'SELECT job_id, provider, status, speakers, speech_model, audio_seconds, word_count, error, submitted_at, completed_at, created_at FROM transcriptions WHERE episode_id = ? ORDER BY created_at DESC LIMIT 1',
    ep.id,
  );
  const origin = new URL(requestUrl).origin;
  return {
    episode_id: ep.id,
    configured: !!(await getAssemblyAiKey(env)),
    local: (await getLocalSettings(env.DB)).enabled,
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

  // ---- Your own computer ----
  .get('/local', requireRole('editor'), async (c) => c.json(await localStatus(c.env)))
  .put('/local', requireRole('admin'), async (c) => {
    const body = await jsonBody<{ enabled?: unknown; auto?: unknown }>(c.req);
    const patch: { enabled?: boolean; auto?: boolean } = {};
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (typeof body.auto === 'boolean') patch.auto = body.auto;
    await setLocalSettings(c.env.DB, patch);
    await logEvent(c.env.DB, 'transcripts', 'Changed the settings for transcribing on your own computer', { userId: c.var.user?.id, data: patch });
    return c.json(await localStatus(c.env));
  })
  .post('/local/claim', requireRole('editor'), async (c) => {
    const { worker } = await jsonBody<{ worker?: unknown }>(c.req);
    const name = (typeof worker === 'string' && worker.replace(/[<>]/g, '').trim().slice(0, 60)) || 'Your computer';
    return c.json({ work: await claimLocal(c.env, { origin: new URL(c.req.url).origin, worker: name }) });
  })
  .post('/local/:jobId/progress', requireRole('editor'), async (c) => {
    const b = await jsonBody<{ claim?: unknown; progress?: unknown; message?: unknown }>(c.req);
    await attempt(() => localProgress(c.env, c.req.param('jobId'), String(b.claim ?? ''), Number(b.progress), String(b.message ?? '')));
    return c.json({ ok: true });
  })
  .put('/local/:jobId/vtt', requireRole('editor'), async (c) => {
    const text = await readUpload(c);
    const model = (c.req.query('model') ?? '').replace(/[<>]/g, '').slice(0, 100);
    return c.json({ ok: true, ...(await attempt(() => localComplete(c.env, c.req.param('jobId'), c.req.query('claim') ?? '', text, model))) });
  })
  .post('/local/:jobId/fail', requireRole('editor'), async (c) => {
    const b = await jsonBody<{ claim?: unknown; error?: unknown }>(c.req);
    await attempt(() => localFail(c.env, c.req.param('jobId'), String(b.claim ?? ''), String(b.error ?? '')));
    return c.json({ ok: true });
  })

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
    const body = await jsonBody<{ speakers?: unknown; provider?: unknown }>(c.req);
    if (body.provider !== undefined && body.provider !== 'assemblyai' && body.provider !== 'local') badRequest('provider must be assemblyai or local');
    const names = cleanNames(body.speakers);
    const { jobId, provider } = await attempt(() =>
      startTranscription(c.env, ep, { provider: body.provider as 'assemblyai' | 'local' | undefined, speakers: names, origin: new URL(c.req.url).origin, userId: c.var.user?.id }),
    );
    await logEvent(c.env.DB, 'transcripts', `Started transcription for "${ep.title}" with ${PROVIDER_LABEL[provider]}`, { userId: c.var.user?.id, data: { jobId, provider, speakers: names } });
    return c.json({ job_id: jobId, status: 'queued', provider, speakers: names }, 202);
  })
  .post('/:episodeId{[0-9]+}/cancel', requireRole('editor'), async (c) => {
    const ep = await episodeOr404(c.env.DB, c.req.param('episodeId'));
    await cancelTranscription(c.env, ep);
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
    return c.json(await storeUpload(c.env, ep, await readUpload(c), c.var.user?.id));
  })
  .delete('/:episodeId{[0-9]+}/vtt', requireRole('editor'), async (c) => {
    const ep = await episodeOr404(c.env.DB, c.req.param('episodeId'));
    if (ep.transcript_key) await c.env.MEDIA.delete(ep.transcript_key);
    await run(c.env.DB, `UPDATE episodes SET transcript_key = NULL, transcript_speakers = '{}', updated_at = ? WHERE id = ?`, nowIso(), ep.id);
    await logEvent(c.env.DB, 'transcripts', `Deleted the transcript for "${ep.title}"`, { userId: c.var.user?.id, data: { key: ep.transcript_key } });
    return c.json({ ok: true });
  });
