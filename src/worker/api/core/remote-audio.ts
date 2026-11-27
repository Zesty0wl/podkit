/** Download remote audio into R2 (streamed multipart) and read its duration. */
import { audioExtFor, audioMimeFor, r2Reader, readAudioInfo } from './audio-meta';
import { fetchRemote, streamToR2 } from './r2-stream';

export const MAX_REMOTE_AUDIO = 2 * 1024 * 1024 * 1024;

export interface RemoteAudio {
  key: string;
  size: number;
  mime: string;
  duration: number | null;
}

/**
 * Fetch `url` and store it at `audio/<slug>-<tag>.<ext>` (the tag keeps retries of the same job on
 * the same key). Reports progress as a fraction of Content-Length when known.
 */
export async function downloadAudio(
  env: Env,
  url: string,
  slug: string,
  tag: string,
  onProgress?: (fraction: number | null, bytes: number) => Promise<void>,
): Promise<RemoteAudio> {
  const res = await fetchRemote(url, 'audio/*,*/*;q=0.5');
  const ctype = (res.headers.get('Content-Type') ?? '').toLowerCase();
  if (ctype.startsWith('text/') || ctype.includes('json') || ctype.includes('html')) {
    throw new Error(`The URL returned ${ctype.split(';')[0]}, not audio`);
  }
  if (!res.body) throw new Error('The URL returned no data');
  const length = Number(res.headers.get('Content-Length') ?? 0) || null;
  if (length && length > MAX_REMOTE_AUDIO) throw new Error('Audio is larger than the 2 GB limit');
  const finalUrl = res.url || url;
  let mime = audioMimeFor(new URL(finalUrl).pathname, ctype);
  const key = `audio/${slug}-${tag}.${audioExtFor(mime)}`;
  const { size } = await streamToR2(env.MEDIA, key, res.body, {
    contentType: mime,
    maxBytes: MAX_REMOTE_AUDIO,
    onProgress: async (bytes) => onProgress?.(length ? Math.min(1, bytes / length) : null, bytes),
  });
  const info = await readAudioInfo(r2Reader(env.MEDIA, key), size).catch(() => null);
  if (info?.format === 'unknown') {
    await env.MEDIA.delete(key);
    throw new Error('The downloaded file is not MP3 or M4A audio');
  }
  if (info && info.mime !== mime) mime = info.mime;
  return { key, size, mime, duration: info?.duration ?? null };
}
