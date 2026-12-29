/**
 * Local transcription: a computer you own does the work instead of AssemblyAI.
 *
 * PodKit keeps the queue; the transcriber (tools/transcriber) polls it with an API token, so
 * nothing needs to reach into the owner's network:
 *
 *   POST /api/transcripts/local/claim                 -> the next episode, a private audio link and a claim id
 *   POST /api/transcripts/local/:jobId/progress       {claim, progress, message} (also keeps the claim alive)
 *   PUT  /api/transcripts/local/:jobId/vtt?claim=…    the finished transcript
 *   POST /api/transcripts/local/:jobId/fail           {claim, error}
 *
 * A local attempt uses the same `jobs` and `transcriptions` rows as an AssemblyAI one (provider
 * 'local'), without a Workflow. `provider_id` holds the claim id and `last_checked_at` the last
 * sign of life: a claim that goes quiet for CLAIM_MINUTES can be taken over.
 */
import { all, first, run } from '../../lib/db';
import { getSetting, patchSetting, setSetting } from '../../lib/settings';
import { logEvent } from '../../lib/events';
import { markIfExplicit } from '../../lib/explicit';
import { nowIso, toIso } from '../../lib/time';
import { getEpisode, type Episode } from '../../lib/podcast';
import { cancelJob, startJob } from '../../jobs/queue';
import { getAssemblyAiKey } from './client';
import { correctVtt, getGlossary } from './glossary';
import { AUDIO_LINK_SECONDS, audioSignature, saveVtt, speakerInfoFromVtt } from './service';
import { parseVtt } from './vtt';

export type Provider = 'assemblyai' | 'local';
export const PROVIDER_LABEL: Record<Provider, string> = { assemblyai: 'AssemblyAI', local: 'your own computer' };

const SETTINGS_KEY = 'local_transcription';
const SEEN_KEY = 'local_transcription_seen';
/** A claim with no progress report for this long may be taken by another run. */
export const CLAIM_MINUTES = 30;

export interface LocalSettings {
  /** Offer this computer as a way to transcribe. */
  enabled: boolean;
  /** Queue episodes that have audio and no transcript by themselves. */
  auto: boolean;
}

export async function getLocalSettings(db: D1Database): Promise<LocalSettings> {
  const s = await getSetting<Partial<LocalSettings>>(db, SETTINGS_KEY, {});
  return { enabled: !!s.enabled, auto: !!s.enabled && !!s.auto };
}

export async function setLocalSettings(db: D1Database, patch: Partial<LocalSettings>): Promise<LocalSettings> {
  await patchSetting(db, SETTINGS_KEY, patch);
  return getLocalSettings(db);
}

export interface LocalSeen {
  at?: string;
  worker?: string;
}

export async function getLocalSeen(db: D1Database): Promise<LocalSeen> {
  return getSetting<LocalSeen>(db, SEEN_KEY, {});
}

export class TranscriptionError extends Error {
  constructor(
    message: string,
    public conflict = false,
  ) {
    super(message);
  }
}

export function cleanNames(value: unknown): string[] {
  return (Array.isArray(value) ? value : [])
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.replace(/[<>]/g, '').trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, 10);
}

/** Start transcribing an episode. Shared by the admin API and the MCP tool. `origin` must be an address that serves /api. */
export async function startTranscription(
  env: Env,
  ep: Episode,
  opts: { provider?: Provider; speakers: string[]; origin: string; userId?: number },
): Promise<{ jobId: string; provider: Provider }> {
  const [key, local] = await Promise.all([getAssemblyAiKey(env), getLocalSettings(env.DB)]);
  const provider = opts.provider ?? (!key && local.enabled ? 'local' : 'assemblyai');
  if (provider === 'assemblyai' && !key) throw new TranscriptionError('AssemblyAI is not configured. Add an API key in AI & transcription settings.');
  if (provider === 'local' && !local.enabled) throw new TranscriptionError('Transcribing on your own computer is off. Turn it on in AI & transcription settings.');
  if (!ep.audio_key) throw new TranscriptionError('Episode has no audio file');
  if (ep.transcript_job_id && ['queued', 'processing'].includes(ep.transcript_job_status)) {
    const job = await first<{ status: string }>(env.DB, 'SELECT status FROM jobs WHERE id = ?', ep.transcript_job_id);
    if (job && (job.status === 'queued' || job.status === 'running')) throw new TranscriptionError('Transcription already in progress', true);
  }
  let jobId: string;
  if (provider === 'local') {
    jobId = await queueLocal(env, ep, opts.speakers, opts.userId);
  } else {
    jobId = await startJob(env, 'transcribe', { episode_id: ep.id, speakers: opts.speakers, origin: opts.origin }, { episodeId: ep.id, userId: opts.userId, message: 'Queued' });
    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO transcriptions (job_id, episode_id, status, speakers) VALUES (?, ?, 'queued', ?)`).bind(jobId, ep.id, JSON.stringify(opts.speakers)),
      env.DB.prepare(`UPDATE episodes SET transcript_job_id = ?, transcript_job_status = 'queued', updated_at = ? WHERE id = ?`).bind(jobId, nowIso(), ep.id),
    ]);
  }
  return { jobId, provider };
}

async function queueLocal(env: Env, ep: Pick<Episode, 'id'>, speakers: string[], userId?: number): Promise<string> {
  const jobId = crypto.randomUUID();
  await env.DB.batch([
    env.DB
      .prepare(`INSERT INTO jobs (id, type, status, message, params, episode_id, user_id) VALUES (?, 'transcribe', 'queued', 'Waiting for your computer', ?, ?, ?)`)
      .bind(jobId, JSON.stringify({ provider: 'local', episode_id: ep.id, speakers }), ep.id, userId ?? null),
    env.DB.prepare(`INSERT INTO transcriptions (job_id, episode_id, provider, status, speakers) VALUES (?, ?, 'local', 'queued', ?)`).bind(jobId, ep.id, JSON.stringify(speakers)),
    env.DB.prepare(`UPDATE episodes SET transcript_job_id = ?, transcript_job_status = 'queued', updated_at = ? WHERE id = ?`).bind(jobId, nowIso(), ep.id),
  ]);
  return jobId;
}

/** Cancel whatever is transcribing an episode, whichever provider has it. */
export async function cancelTranscription(env: Env, ep: Episode): Promise<void> {
  if (ep.transcript_job_id) {
    const local = await first(env.DB, `SELECT 1 AS yes FROM transcriptions WHERE job_id = ? AND provider = 'local'`, ep.transcript_job_id);
    // A local attempt has no Workflow to stop: the computer is told at its next progress report.
    if (local) await run(env.DB, `UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('queued', 'running')`, nowIso(), ep.transcript_job_id);
    else await cancelJob(env, ep.transcript_job_id);
    await run(env.DB, `UPDATE transcriptions SET status = 'cancelled', completed_at = ? WHERE job_id = ? AND status IN ('queued', 'processing')`, nowIso(), ep.transcript_job_id);
  }
  await run(env.DB, `UPDATE episodes SET transcript_job_id = NULL, transcript_job_status = '', updated_at = ? WHERE id = ?`, nowIso(), ep.id);
}

export interface Claim {
  job_id: string;
  claim: string;
  episode: { id: number; title: string; slug: string; duration_seconds: number; /** The audio's file extension. */ format: string };
  speakers: string[];
  audio_url: string;
}

/** Give the calling computer the next episode, or null when there is nothing to do. */
export async function claimLocal(env: Env, opts: { origin: string; worker: string; now?: Date }): Promise<Claim | null> {
  const now = opts.now ?? new Date();
  await setSetting(env.DB, SEEN_KEY, { at: toIso(now), worker: opts.worker });
  const settings = await getLocalSettings(env.DB);
  if (!settings.enabled) return null;

  const take = async () => {
    const claim = crypto.randomUUID();
    // One statement, so two computers asking at once can't be given the same episode.
    const row = await first<{ job_id: string; episode_id: number; speakers: string }>(
      env.DB,
      `UPDATE transcriptions SET status = 'processing', provider_id = ?1, submitted_at = ?2, last_checked_at = ?2
        WHERE job_id = (
          SELECT t.job_id FROM transcriptions t
            JOIN jobs j ON j.id = t.job_id AND j.status IN ('queued', 'running')
            JOIN episodes e ON e.id = t.episode_id AND e.audio_key IS NOT NULL
           WHERE t.provider = 'local' AND (t.status = 'queued' OR (t.status = 'processing' AND t.last_checked_at < ?3))
           ORDER BY t.created_at, t.rowid LIMIT 1)
        RETURNING job_id, episode_id, speakers`,
      claim,
      toIso(now),
      toIso(new Date(now.getTime() - CLAIM_MINUTES * 60_000)),
    );
    return row ? { ...row, claim } : null;
  };

  let row = await take();
  if (!row && settings.auto) {
    // Newest first, drafts included, so a new episode has its transcript before it is published.
    // An episode is tried once: a failure or cancellation waits for someone to start it again.
    const next = await first<{ id: number }>(
      env.DB,
      `SELECT id FROM episodes e
        WHERE audio_key IS NOT NULL AND transcript_key IS NULL AND status != 'archived'
          AND NOT EXISTS (SELECT 1 FROM transcriptions t WHERE t.episode_id = e.id)
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    );
    if (next) {
      await queueLocal(env, next, []);
      row = await take();
    }
  }
  if (!row) return null;

  const ep = await getEpisode(env.DB, row.episode_id);
  if (!ep) return null;
  await env.DB.batch([
    env.DB.prepare(`UPDATE jobs SET status = 'running', progress = 0.02, message = ?, updated_at = ? WHERE id = ?`).bind(`Started on ${opts.worker}`, toIso(now), row.job_id),
    env.DB.prepare(`UPDATE episodes SET transcript_job_status = 'processing', updated_at = ? WHERE id = ? AND transcript_job_id = ?`).bind(toIso(now), ep.id, row.job_id),
  ]);
  await logEvent(env.DB, 'transcripts', `${opts.worker} started transcribing "${ep.title}"`, { data: { jobId: row.job_id } });
  const exp = Math.floor(now.getTime() / 1000) + AUDIO_LINK_SECONDS;
  return {
    job_id: row.job_id,
    claim: row.claim,
    episode: { id: ep.id, title: ep.title, slug: ep.slug, duration_seconds: ep.duration_seconds, format: ep.audio_key?.split('.').pop() ?? 'mp3' },
    speakers: JSON.parse(row.speakers || '[]') as string[],
    audio_url: `${opts.origin}/api/transcripts/audio/${row.job_id}?exp=${exp}&sig=${await audioSignature(env.SECRET_KEY, row.job_id, exp)}`,
  };
}

/** The episode behind a live claim. Anything else (cancelled, taken over, finished) is a conflict: the computer should drop the work. */
async function claimed(env: Env, jobId: string, claim: string): Promise<Episode> {
  const row = await first<{ episode_id: number }>(
    env.DB,
    `SELECT t.episode_id FROM transcriptions t JOIN jobs j ON j.id = t.job_id AND j.status = 'running'
      WHERE t.job_id = ? AND t.provider = 'local' AND t.status = 'processing' AND t.provider_id = ?`,
    jobId,
    claim,
  );
  const ep = row && (await getEpisode(env.DB, row.episode_id));
  if (!ep) throw new TranscriptionError('This transcription was cancelled or taken over', true);
  return ep;
}

export async function localProgress(env: Env, jobId: string, claim: string, progress: number, message: string): Promise<void> {
  await claimed(env, jobId, claim);
  const p = Number.isFinite(progress) ? Math.min(0.99, Math.max(0, progress)) : 0;
  await env.DB.batch([
    env.DB.prepare(`UPDATE jobs SET progress = ?, message = ?, updated_at = ? WHERE id = ? AND status = 'running'`).bind(p, message.slice(0, 200), nowIso(), jobId),
    env.DB.prepare('UPDATE transcriptions SET last_checked_at = ? WHERE job_id = ?').bind(nowIso(), jobId),
  ]);
}

export async function localComplete(env: Env, jobId: string, claim: string, text: string, model: string): Promise<{ transcript_key: string; cues: number; glossary_fixes: number }> {
  const ep = await claimed(env, jobId, claim);
  const fixed = correctVtt(text, await getGlossary(env.DB));
  const parsed = parseVtt(fixed.content);
  if (!parsed.cue_count) throw new TranscriptionError('The transcript was empty');
  // The names that came with this transcript, never ones left over from the last.
  const info = { ...speakerInfoFromVtt(fixed.content, {}), speech_model: model };
  const key = await saveVtt(env, ep, fixed.content, info, { jobStatus: 'completed' });
  await markIfExplicit(env, ep, fixed.content);
  const words = parsed.cues.reduce((n, c) => n + c.text.split(/\s+/).filter(Boolean).length, 0);
  await env.DB.batch([
    env.DB
      .prepare(`UPDATE transcriptions SET status = 'completed', speech_model = ?, word_count = ?, audio_seconds = ?, completed_at = ? WHERE job_id = ?`)
      .bind(model, words, ep.duration_seconds ?? 0, nowIso(), jobId),
    env.DB
      .prepare(`UPDATE jobs SET status = 'done', progress = 1, message = 'Transcript saved', result = ?, updated_at = ? WHERE id = ?`)
      .bind(JSON.stringify({ transcript_key: key, glossary_fixes: fixed.changes, word_count: words }), nowIso(), jobId),
  ]);
  await logEvent(env.DB, 'transcripts', `Transcript saved for "${ep.title}" (${words.toLocaleString('en-GB')} words, transcribed on your own computer)`, {
    data: { jobId, key, model, glossaryFixes: fixed.changes },
  });
  return { transcript_key: key, cues: parsed.cue_count, glossary_fixes: fixed.changes };
}

export async function localFail(env: Env, jobId: string, claim: string, error: string): Promise<void> {
  const ep = await claimed(env, jobId, claim);
  const message = error.trim().slice(0, 1000) || 'No details were given';
  await env.DB.batch([
    env.DB.prepare(`UPDATE transcriptions SET status = 'error', error = ?, completed_at = ? WHERE job_id = ?`).bind(message, nowIso(), jobId),
    env.DB.prepare(`UPDATE jobs SET status = 'error', error = ?, updated_at = ? WHERE id = ?`).bind(message, nowIso(), jobId),
    env.DB.prepare(`UPDATE episodes SET transcript_job_status = 'error', updated_at = ? WHERE id = ? AND transcript_job_id = ?`).bind(nowIso(), ep.id, jobId),
  ]);
  await logEvent(env.DB, 'transcripts', `Local transcription failed for "${ep.title}": ${message}`, { level: 'error', data: { jobId } });
}

/** For the settings page: what is waiting, and when the computer last asked for work. */
export async function localStatus(env: Env): Promise<LocalSettings & { seen: LocalSeen; waiting: number; running: number }> {
  const rows = await all<{ status: string; n: number }>(
    env.DB,
    `SELECT t.status, COUNT(*) AS n FROM transcriptions t JOIN jobs j ON j.id = t.job_id AND j.status IN ('queued', 'running')
      WHERE t.provider = 'local' AND t.status IN ('queued', 'processing') GROUP BY t.status`,
  );
  const n = (s: string) => rows.find((r) => r.status === s)?.n ?? 0;
  return { ...(await getLocalSettings(env.DB)), seen: await getLocalSeen(env.DB), waiting: n('queued'), running: n('processing') };
}
