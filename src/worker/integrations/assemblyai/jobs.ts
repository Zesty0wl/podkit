/**
 * Transcription jobs (type 'transcribe').
 *
 * action 'transcribe' (default), params {episode_id, speakers: string[], origin}:
 *   give AssemblyAI a signed, expiring link to the audio (or, when the admin's origin isn't public,
 *   upload it), submit with a signed webhook URL, then wait for the
 *   'transcript' event (sent by the webhook, or by the cron fallback). Each wait times out after
 *   an hour and the job checks the status itself, so a lost webhook only delays it.
 * action 'apply_glossary': re-apply the glossary corrections to every stored transcript.
 */
import { NonRetryableError } from 'cloudflare:workflows';
import type { JobHandler, JobContext } from '../../jobs/types';
import { all, run } from '../../lib/db';
import { logEvent } from '../../lib/events';
import { markIfExplicit } from '../../lib/explicit';
import { nowIso } from '../../lib/time';
import { getEpisode as getEpisodeRow } from '../../lib/podcast';
import { AiError } from '../ai/types';
import { isTransientAiError } from '../ai/errors';
import { buildTranscriptionPayload, getAssemblyAiKey, getSpeechModels, getTranscript, submitTranscript, uploadAudio } from './client';
import { correctVtt, getGlossary } from './glossary';
import { audioUrl, saveVtt, transcriptKeyFor, webhookUrl, type SpeakerInfo } from './service';
import { extractSpeakers, transcriptStats, transcriptToVtt } from './vtt';

const MAX_WAITS = 8; // x 1 hour

function fatal(err: unknown): never {
  if (err instanceof NonRetryableError) throw err;
  if (err instanceof AiError && !isTransientAiError(err)) throw new NonRetryableError(err.message);
  throw err;
}

async function requireKey(env: Env): Promise<string> {
  const key = await getAssemblyAiKey(env);
  if (!key) throw new NonRetryableError('AssemblyAI is not configured. Add an API key in AI & transcription settings.');
  return key;
}

async function setStatus(env: Env, jobId: string, episodeId: number, status: string, error = ''): Promise<void> {
  const done = status === 'completed' || status === 'error' || status === 'cancelled';
  await env.DB.batch([
    env.DB.prepare(`UPDATE transcriptions SET status = ?, error = ?, completed_at = CASE WHEN ? THEN ? ELSE completed_at END WHERE job_id = ?`).bind(
      status,
      error,
      done ? 1 : 0,
      nowIso(),
      jobId,
    ),
    env.DB.prepare(`UPDATE episodes SET transcript_job_status = ?, updated_at = ? WHERE id = ? AND transcript_job_id = ?`).bind(status, nowIso(), episodeId, jobId),
  ]);
}

async function transcribe(ctx: JobContext) {
  const { env, jobId, params, step, progress } = ctx;
  const episodeId = Number(params.episode_id);
  const names = Array.isArray(params.speakers) ? (params.speakers as unknown[]).filter((s): s is string => typeof s === 'string') : [];

  try {
    const upload = await step.do('upload audio', { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' }, timeout: '15 minutes' }, async () => {
      const key = await requireKey(env);
      const ep = await getEpisodeRow(env.DB, episodeId);
      if (!ep) throw new NonRetryableError('Episode not found');
      if (!ep.audio_key) throw new NonRetryableError('Episode has no audio file');
      const obj = await env.MEDIA.get(ep.audio_key);
      if (!obj) throw new NonRetryableError(`Audio file not found in storage: ${ep.audio_key}`);
      // Preferred: AssemblyAI fetches the audio from a private, expiring link (no size limit that
      // matters; /v2/upload answers 413 for long episodes). Uploading is only for local origins.
      const link = await audioUrl(env.SECRET_KEY, typeof params.origin === 'string' ? params.origin : null, jobId);
      if (link) {
        await obj.body.cancel();
        return { uploadUrl: link, audioSeconds: ep.duration_seconds };
      }
      await progress(0.05, 'Uploading audio to AssemblyAI…');
      try {
        return { uploadUrl: await uploadAudio(key, obj.body, obj.size), audioSeconds: ep.duration_seconds };
      } catch (err) {
        fatal(err);
      }
    });

    const submitted = await step.do('submit to AssemblyAI', { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' } }, async () => {
      const key = await requireKey(env);
      const payload = buildTranscriptionPayload({
        audioUrl: upload.uploadUrl,
        speakerCount: names.length || null,
        speechModels: await getSpeechModels(env),
        glossary: await getGlossary(env.DB),
        webhookUrl: await webhookUrl(env.SECRET_KEY, typeof params.origin === 'string' ? params.origin : null, jobId),
      });
      try {
        const r = await submitTranscript(key, payload);
        return { providerId: r.id, models: payload.speech_models as string[], webhook: !!payload.webhook_url };
      } catch (err) {
        fatal(err);
      }
    });

    await step.do('record submission', async () => {
      await run(
        env.DB,
        `INSERT INTO transcriptions (job_id, episode_id, provider_id, status, speakers, submitted_at, audio_seconds)
         VALUES (?, ?, ?, 'processing', ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET provider_id = excluded.provider_id, status = 'processing',
           submitted_at = excluded.submitted_at, audio_seconds = excluded.audio_seconds`,
        jobId,
        episodeId,
        submitted.providerId,
        JSON.stringify(names),
        nowIso(),
        upload.audioSeconds ?? 0,
      );
      await run(env.DB, `UPDATE episodes SET transcript_job_status = 'processing', updated_at = ? WHERE id = ? AND transcript_job_id = ?`, nowIso(), episodeId, jobId);
      await progress(0.2, 'Transcribing… AssemblyAI usually needs a few minutes per hour of audio.');
      await logEvent(env.DB, 'transcripts', `Submitted episode ${episodeId} to AssemblyAI`, {
        data: { jobId, transcriptId: submitted.providerId, models: submitted.models, webhook: submitted.webhook },
      });
      return null;
    });

    let finished = false;
    for (let i = 0; i < MAX_WAITS && !finished; i++) {
      try {
        await step.waitForEvent(`wait for transcript ${i}`, { type: 'transcript', timeout: '1 hour' });
      } catch {
        // Timed out: check the status ourselves below.
      }
      const state = await step.do(`check status ${i}`, { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' } }, async () => {
        const key = await requireKey(env);
        try {
          const t = await getTranscript(key, submitted.providerId);
          if (t.status === 'error') throw new NonRetryableError(`AssemblyAI error: ${t.error || 'unknown error'}`);
          if (t.status !== 'completed') {
            await run(env.DB, 'UPDATE transcriptions SET last_checked_at = ? WHERE job_id = ?', nowIso(), jobId);
            await progress(Math.min(0.2 + (i + 1) * 0.08, 0.8), `Still transcribing (AssemblyAI status: ${t.status ?? 'unknown'})…`);
          }
          return { status: t.status ?? 'unknown' };
        } catch (err) {
          fatal(err);
        }
      });
      finished = state.status === 'completed';
    }
    if (!finished) throw new NonRetryableError(`AssemblyAI did not finish within ${MAX_WAITS} hours`);

    return await step.do('save transcript', { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' }, timeout: '10 minutes' }, async () => {
      const key = await requireKey(env);
      await progress(0.9, 'Saving the transcript…');
      let t;
      try {
        t = await getTranscript(key, submitted.providerId);
      } catch (err) {
        fatal(err);
      }
      const ep = await getEpisodeRow(env.DB, episodeId);
      if (!ep) throw new NonRetryableError('Episode was deleted while transcribing');
      let vtt = transcriptToVtt(t, names);
      if (vtt.trim() === 'WEBVTT') throw new NonRetryableError('The transcript was empty');
      const fixed = correctVtt(vtt, await getGlossary(env.DB));
      vtt = fixed.content;
      const detected = extractSpeakers(t);
      const stats = transcriptStats(t);
      const mapping: Record<string, string> = {};
      for (const l of detected) {
        const idx = l.length === 1 ? l.charCodeAt(0) - 65 : -1;
        mapping[l] = (idx >= 0 && names[idx]?.trim()) || `Speaker ${l}`;
      }
      const info: SpeakerInfo = { detected, names, mapping, utterance_count: t.utterances?.length ?? 0, speech_model: stats.speech_model };
      const keyName = await saveVtt(env, { ...ep, transcript_key: ep.transcript_key ?? transcriptKeyFor(ep) }, vtt, info, { jobStatus: 'completed' });
      await markIfExplicit(env, ep, vtt);
      await run(
        env.DB,
        `UPDATE transcriptions SET status = 'completed', speech_model = ?, word_count = ?, audio_seconds = ?, completed_at = ? WHERE job_id = ?`,
        stats.speech_model,
        stats.word_count,
        stats.duration_seconds,
        nowIso(),
        jobId,
      );
      await logEvent(env.DB, 'transcripts', `Transcript saved for "${ep.title}" (${stats.word_count.toLocaleString('en-GB')} words, ${stats.speech_model || 'unknown model'})`, {
        data: { jobId, key: keyName, glossaryFixes: fixed.changes, ...stats },
      });
      return { transcript_key: keyName, glossary_fixes: fixed.changes, speakers: mapping, ...stats };
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await step.do('record failure', async () => {
      await setStatus(env, jobId, episodeId, 'error', message.slice(0, 1000));
      await logEvent(env.DB, 'transcripts', `Transcription failed for episode ${episodeId}: ${message}`, { level: 'error', data: { jobId } });
      return null;
    });
    throw err;
  }
}

async function applyGlossary(ctx: JobContext) {
  const { env, step, progress } = ctx;
  const ids = await step.do('list transcripts', async () => {
    await progress(0.02, 'Finding transcripts…');
    return (await all<{ id: number }>(env.DB, 'SELECT id FROM episodes WHERE transcript_key IS NOT NULL ORDER BY id')).map((r) => r.id);
  });
  let files = 0;
  let fixes = 0;
  const BATCH = 20;
  for (let i = 0; i < ids.length; i += BATCH) {
    const slice = ids.slice(i, i + BATCH);
    const r = await step.do(`correct batch ${i / BATCH}`, async () => {
      const glossary = await getGlossary(env.DB);
      let f = 0;
      let n = 0;
      for (const id of slice) {
        const ep = await getEpisodeRow(env.DB, id);
        if (!ep?.transcript_key) continue;
        const obj = await env.MEDIA.get(ep.transcript_key);
        if (!obj) continue;
        const before = await obj.text();
        const out = correctVtt(before, glossary);
        if (out.changes && out.content !== before) {
          await env.MEDIA.put(ep.transcript_key, out.content, { httpMetadata: { contentType: 'text/vtt; charset=utf-8' } });
          f++;
          n += out.changes;
        }
      }
      await progress((i + slice.length) / Math.max(ids.length, 1), `Checked ${i + slice.length} of ${ids.length} transcripts`);
      return { files: f, fixes: n };
    });
    files += r.files;
    fixes += r.fixes;
  }
  await step.do('log glossary run', async () => {
    await logEvent(env.DB, 'transcripts', `Glossary applied: ${fixes} correction(s) in ${files} transcript(s)`, { data: { checked: ids.length } });
    return null;
  });
  return { checked: ids.length, files_changed: files, corrections: fixes };
}

export const transcribeJob: JobHandler = async (ctx) => {
  if (ctx.params.action === 'apply_glossary') return applyGlossary(ctx);
  return transcribe(ctx);
};

