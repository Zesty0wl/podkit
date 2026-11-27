/** Transcript file helpers: accept WebVTT, convert SubRip (SRT) to WebVTT. */

export class TranscriptError extends Error {}

export function srtToVtt(srt: string): string {
  const body = srt
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
    .trim();
  return `WEBVTT\n\n${body}\n`;
}

/** Normalise uploaded transcript text to WebVTT, or throw TranscriptError. */
export function toVtt(text: string, filename = ''): string {
  const t = text.replace(/^﻿/, '');
  if (/^WEBVTT/.test(t.trimStart())) return t.replace(/\r\n?/g, '\n');
  if (/\.srt$/i.test(filename) || /^\d+\s*\r?\n\d{2}:\d{2}:\d{2},\d{3}\s*-->/.test(t.trimStart())) return srtToVtt(t);
  throw new TranscriptError('Transcript must be a WebVTT (.vtt) or SubRip (.srt) file');
}

export async function storeTranscript(bucket: R2Bucket, key: string, vtt: string): Promise<void> {
  await bucket.put(key, vtt, { httpMetadata: { contentType: 'text/vtt; charset=utf-8' } });
}
