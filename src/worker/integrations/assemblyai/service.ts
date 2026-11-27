/** Transcript storage (R2 + episode columns) and webhook signing, shared by the API, job and cron. */
import { run } from '../../lib/db';
import { nowIso } from '../../lib/time';
import { safeEqual, toB64Url } from '../../lib/crypto';
import type { Episode } from '../../lib/podcast';
import { mediaSuffix } from '../../lib/media-keys';
import { parseVtt } from './vtt';

export const VTT_CONTENT_TYPE = 'text/vtt; charset=utf-8';

/** Speaker info kept on the episode (episodes.transcript_speakers). */
export interface SpeakerInfo {
  detected?: string[];
  /** Names given before transcribing, in A, B, C order. */
  names?: string[];
  /** Current letter -> name map. */
  mapping?: Record<string, string>;
  utterance_count?: number;
  speech_model?: string;
}

/** R2 key for an episode's transcript: next to the audio, same basename (Docker PodKit naming). */
export function transcriptKeyFor(ep: Pick<Episode, 'audio_key' | 'slug' | 'transcript_key'>): string {
  if (ep.transcript_key) return ep.transcript_key;
  if (ep.audio_key) {
    const slash = ep.audio_key.lastIndexOf('/');
    const dir = slash >= 0 ? ep.audio_key.slice(0, slash + 1) : '';
    const base = ep.audio_key.slice(slash + 1).replace(/\.[^.]+$/, '') || ep.slug;
    return `${dir}${base}.vtt`;
  }
  return `transcripts/${ep.slug}-${mediaSuffix()}.vtt`;
}

export async function loadVtt(env: Env, ep: Pick<Episode, 'transcript_key'>): Promise<string | null> {
  if (!ep.transcript_key) return null;
  const obj = await env.MEDIA.get(ep.transcript_key);
  return obj ? obj.text() : null;
}

/** Store a VTT for an episode and record its key and speaker info. */
export async function saveVtt(
  env: Env,
  ep: Pick<Episode, 'id' | 'audio_key' | 'slug' | 'transcript_key'>,
  content: string,
  speakers: SpeakerInfo,
  extra: { jobStatus?: string } = {},
): Promise<string> {
  const key = transcriptKeyFor(ep);
  await env.MEDIA.put(key, content, { httpMetadata: { contentType: VTT_CONTENT_TYPE, cacheControl: 'public, max-age=300' } });
  await run(
    env.DB,
    `UPDATE episodes SET transcript_key = ?, transcript_speakers = ?, transcript_job_status = COALESCE(?, transcript_job_status), updated_at = ? WHERE id = ?`,
    key,
    JSON.stringify(speakers),
    extra.jobStatus ?? null,
    nowIso(),
    ep.id,
  );
  return key;
}

/** Speaker info derived from a VTT's voice tags (for uploads and edits). */
export function speakerInfoFromVtt(content: string, previous: SpeakerInfo = {}): SpeakerInfo {
  const p = parseVtt(content);
  const letters = Object.keys(p.speakers);
  return {
    ...previous,
    detected: letters.length ? letters.sort() : previous.detected ?? [],
    mapping: p.speakers,
    utterance_count: p.cue_count,
  };
}

// ---------------------------------------------------------------------------
// Webhook signatures: HMAC-SHA256(SECRET_KEY, "assemblyai-webhook:<jobId>"), base64url.
// ---------------------------------------------------------------------------

export async function webhookSignature(secret: string, jobId: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`assemblyai-webhook:${jobId}`));
  return toB64Url(sig);
}

export async function verifyWebhookSignature(secret: string, jobId: string, sig: string | undefined | null): Promise<boolean> {
  if (!sig) return false;
  return safeEqual(await webhookSignature(secret, jobId), sig);
}

/** Webhook URL for a job, or null when the origin can't be reached from the internet. */
export async function webhookUrl(secret: string, origin: string | null | undefined, jobId: string): Promise<string | null> {
  if (!origin) return null;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  const h = u.hostname;
  if (u.protocol !== 'https:' || h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.test')) return null;
  return `${u.origin}/api/transcripts/webhook/${encodeURIComponent(jobId)}?sig=${await webhookSignature(secret, jobId)}`;
}
