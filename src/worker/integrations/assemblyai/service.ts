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

/** The origin when AssemblyAI can reach it from the internet (https, not a local name), else null. */
export function publicOrigin(origin: string | null | undefined): string | null {
  if (!origin) return null;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  const h = u.hostname;
  if (u.protocol !== 'https:' || h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.test')) return null;
  return u.origin;
}

/** Webhook URL for a job, or null when the origin can't be reached from the internet. */
export async function webhookUrl(secret: string, origin: string | null | undefined, jobId: string): Promise<string | null> {
  const o = publicOrigin(origin);
  if (!o) return null;
  return `${o}/api/transcripts/webhook/${encodeURIComponent(jobId)}?sig=${await webhookSignature(secret, jobId)}`;
}

// ---------------------------------------------------------------------------
// Audio links for AssemblyAI: HMAC-SHA256(SECRET_KEY, "assemblyai-audio:<jobId>:<exp>"), base64url.
// AssemblyAI fetches the episode audio from this private, expiring URL instead of the audio being
// uploaded to it: /v2/upload rejects long episodes with HTTP 413 (a 2-hour, 289 MB MP3 in
// Nov 2026), and the link is served from R2 without being counted as a download.
// ---------------------------------------------------------------------------

/** How long AssemblyAI may fetch the audio for (it can queue jobs for a while). */
export const AUDIO_LINK_SECONDS = 48 * 3600;

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toB64Url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
}

export async function audioSignature(secret: string, jobId: string, exp: number): Promise<string> {
  return hmac(secret, `assemblyai-audio:${jobId}:${exp}`);
}

/** True when the signature matches and the link has not expired. */
export async function verifyAudioSignature(secret: string, jobId: string, exp: string | undefined | null, sig: string | undefined | null, now = Date.now()): Promise<boolean> {
  if (!sig || !exp || !/^\d{1,12}$/.test(exp)) return false;
  if (Number(exp) * 1000 < now) return false;
  return safeEqual(await audioSignature(secret, jobId, Number(exp)), sig);
}

/** The audio link for a job, or null when the origin can't be reached from the internet. */
export async function audioUrl(secret: string, origin: string | null | undefined, jobId: string, now = Date.now()): Promise<string | null> {
  const o = publicOrigin(origin);
  if (!o) return null;
  const exp = Math.floor(now / 1000) + AUDIO_LINK_SECONDS;
  return `${o}/api/transcripts/audio/${encodeURIComponent(jobId)}?exp=${exp}&sig=${await audioSignature(secret, jobId, exp)}`;
}

// ---------------------------------------------------------------------------
// Upload links: HMAC-SHA256(SECRET_KEY, "transcript-upload:<episodeId>:<userId>:<exp>"), base64url.
// An MCP client gets one from create_transcript_upload and sends the file straight to it, so the
// transcript never has to pass through the model. Tied to one episode and the user who asked.
// ---------------------------------------------------------------------------

export const UPLOAD_LINK_SECONDS = 15 * 60;

async function uploadSignature(secret: string, episodeId: number, userId: number, exp: number): Promise<string> {
  return hmac(secret, `transcript-upload:${episodeId}:${userId}:${exp}`);
}

export async function uploadUrl(secret: string, origin: string, episodeId: number, userId: number, now = Date.now()): Promise<{ url: string; expires: Date }> {
  const exp = Math.floor(now / 1000) + UPLOAD_LINK_SECONDS;
  return { url: `${origin}/api/transcripts/upload/${episodeId}?user=${userId}&exp=${exp}&sig=${await uploadSignature(secret, episodeId, userId, exp)}`, expires: new Date(exp * 1000) };
}

export async function verifyUploadSignature(secret: string, episodeId: number, q: { user?: string; exp?: string; sig?: string }, now = Date.now()): Promise<boolean> {
  if (!q.sig || !/^\d{1,12}$/.test(q.user ?? '') || !/^\d{1,12}$/.test(q.exp ?? '')) return false;
  if (Number(q.exp) * 1000 < now) return false;
  return safeEqual(await uploadSignature(secret, episodeId, Number(q.user), Number(q.exp)), q.sig);
}
