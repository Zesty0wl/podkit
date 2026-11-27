/** AssemblyAI REST client (fetch only). */
import { AiError } from '../ai/types';
import { errorFromResponse } from '../ai/errors';
import { getAiSettings } from '../ai';
import { openSecret } from '../../lib/settings';
import { boostTerms, keyterms, type Glossary } from './glossary';
import type { AssemblyTranscript } from './vtt';

export const ASSEMBLYAI_API = 'https://api.assemblyai.com/v2';
/** Speech models to request, in priority order: STT-3.7 with Universal-2 as the fallback. */
export const DEFAULT_SPEECH_MODELS = ['assemblyai-stt-3-7', 'universal-2'];

export async function getAssemblyAiKey(env: Env): Promise<string | null> {
  const doc = await getAiSettings(env.DB);
  return openSecret(env, doc.assemblyai_api_key);
}

export async function getSpeechModels(env: Env): Promise<string[]> {
  const doc = await getAiSettings(env.DB);
  return Array.isArray(doc.assemblyai_speech_models) && doc.assemblyai_speech_models.length ? doc.assemblyai_speech_models : DEFAULT_SPEECH_MODELS;
}

/** The /v2/transcript request body (same options as Docker PodKit). */
export function buildTranscriptionPayload(opts: {
  audioUrl: string;
  speakerCount?: number | null;
  speechModels?: string[];
  glossary?: Glossary;
  webhookUrl?: string | null;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    audio_url: opts.audioUrl,
    speech_models: opts.speechModels?.length ? opts.speechModels : DEFAULT_SPEECH_MODELS,
    speaker_labels: true,
    entity_detection: false,
    punctuate: true,
    format_text: true,
    // STT-3.7 transcribes "um"/"uh" by default; keep transcripts clean.
    disfluencies: false,
  };
  // Bias recognition toward the show's proper nouns (keyterms_prompt replaced word_boost).
  if (opts.glossary) {
    const terms = keyterms(boostTerms(opts.glossary));
    if (terms.length) payload.keyterms_prompt = terms;
  }
  if (opts.speakerCount && opts.speakerCount > 0) payload.speakers_expected = opts.speakerCount;
  if (opts.webhookUrl) payload.webhook_url = opts.webhookUrl;
  return payload;
}

function headers(apiKey: string, json = true): HeadersInit {
  return json ? { authorization: apiKey, 'content-type': 'application/json' } : { authorization: apiKey };
}

/** Upload audio from R2 so AssemblyAI never fetches (and counts) the public media URL. */
export async function uploadAudio(apiKey: string, body: ReadableStream, size: number): Promise<string> {
  const fixed = new FixedLengthStream(size);
  // fetch consumes the readable side; if the server answers early the pipe is simply abandoned.
  body.pipeTo(fixed.writable).catch(() => undefined);
  const res = await fetch(`${ASSEMBLYAI_API}/upload`, {
    method: 'POST',
    headers: { ...headers(apiKey, false), 'content-type': 'application/octet-stream' },
    body: fixed.readable,
  });
  if (!res.ok) throw await errorFromResponse(res, 'AssemblyAI');
  const j = (await res.json()) as { upload_url?: string };
  if (!j.upload_url) throw new AiError('AssemblyAI upload returned no URL');
  return j.upload_url;
}

export async function submitTranscript(apiKey: string, payload: Record<string, unknown>): Promise<{ id: string; status: string }> {
  const res = await fetch(`${ASSEMBLYAI_API}/transcript`, { method: 'POST', headers: headers(apiKey), body: JSON.stringify(payload) });
  if (!res.ok) throw await errorFromResponse(res, 'AssemblyAI');
  const j = (await res.json()) as { id?: string; status?: string };
  if (!j.id) throw new AiError('No transcript ID returned from AssemblyAI');
  return { id: j.id, status: j.status ?? 'queued' };
}

export async function getTranscript(apiKey: string, id: string): Promise<AssemblyTranscript> {
  const res = await fetch(`${ASSEMBLYAI_API}/transcript/${encodeURIComponent(id)}`, { headers: headers(apiKey) });
  if (!res.ok) throw await errorFromResponse(res, 'AssemblyAI');
  return (await res.json()) as AssemblyTranscript;
}

export async function testAssemblyAiKey(apiKey: string): Promise<void> {
  const res = await fetch(`${ASSEMBLYAI_API}/transcript?limit=1`, { headers: headers(apiKey) });
  if (!res.ok) throw await errorFromResponse(res, 'AssemblyAI');
}
