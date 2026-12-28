/**
 * Fallback for lost AssemblyAI webhooks (every 5 minutes): poll transcriptions that have been
 * processing longer than expected and wake their job when AssemblyAI says they're finished.
 */
import { all, run } from '../../lib/db';
import { toIso } from '../../lib/time';
import { logEvent } from '../../lib/events';
import { sendJobEvent } from '../../jobs/queue';
import { getAssemblyAiKey, getTranscript } from './client';

interface Waiting {
  job_id: string;
  episode_id: number;
  provider_id: string;
  audio_seconds: number;
  submitted_at: string;
  last_checked_at: string | null;
  job_status: string | null;
}

/** How long a transcription may reasonably take before we poll: 10 min + a third of the audio. */
export function expectedDoneAt(submittedAt: string, audioSeconds: number): number {
  return Date.parse(submittedAt) + 600_000 + Math.max(0, audioSeconds) * 333;
}

export async function transcriptCron(env: Env, now: Date): Promise<void> {
  const rows = await all<Waiting>(
    env.DB,
    `SELECT t.job_id, t.episode_id, t.provider_id, t.audio_seconds, t.submitted_at, t.last_checked_at, j.status AS job_status
       FROM transcriptions t LEFT JOIN jobs j ON j.id = t.job_id
      WHERE t.provider = 'assemblyai' AND t.status IN ('queued', 'processing') AND t.provider_id IS NOT NULL AND t.submitted_at IS NOT NULL
      ORDER BY t.submitted_at LIMIT 20`,
  );
  if (!rows.length) return;
  const nowMs = now.getTime();
  let key: string | null | undefined;

  for (const r of rows) {
    // The job already ended (finished, failed, cancelled or cleaned up): stop tracking it.
    if (r.job_status !== 'queued' && r.job_status !== 'running') {
      const status = r.job_status === 'done' ? 'completed' : r.job_status === 'cancelled' ? 'cancelled' : 'error';
      await run(env.DB, 'UPDATE transcriptions SET status = ?, completed_at = COALESCE(completed_at, ?) WHERE job_id = ?', status, toIso(now), r.job_id);
      continue;
    }
    if (nowMs < expectedDoneAt(r.submitted_at, r.audio_seconds)) continue;
    if (r.last_checked_at && nowMs - Date.parse(r.last_checked_at) < 240_000) continue;

    if (key === undefined) key = await getAssemblyAiKey(env);
    if (!key) return;
    await run(env.DB, 'UPDATE transcriptions SET last_checked_at = ? WHERE job_id = ?', toIso(now), r.job_id);
    try {
      const t = await getTranscript(key, r.provider_id);
      if (t.status === 'completed' || t.status === 'error') {
        await sendJobEvent(env, r.job_id, 'transcript', { transcript_id: r.provider_id, status: t.status, via: 'cron' });
        await logEvent(env.DB, 'transcripts', `Transcript for episode ${r.episode_id} was ${t.status} without a webhook; resumed the job`, {
          level: 'warn',
          data: { jobId: r.job_id, transcriptId: r.provider_id },
        });
      }
    } catch (err) {
      console.error(JSON.stringify({ source: 'transcripts', message: 'cron status check failed', jobId: r.job_id, error: String(err) }));
    }
  }
}
