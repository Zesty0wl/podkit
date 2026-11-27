/**
 * WebVTT for transcripts: build from AssemblyAI results, parse for the admin and the public
 * episode pages, and edit speaker names.
 *
 * Speaker voice tags keep the diarisation letter before the name, so names can be swapped or
 * renamed later without re-transcribing: `<v A Chris>Hello everyone…`
 */

export interface AssemblyUtterance {
  start?: number;
  end?: number;
  text?: string;
  speaker?: string | null;
}
export interface AssemblyWord {
  start?: number;
  end?: number;
  text?: string;
  confidence?: number;
}
export interface AssemblyTranscript {
  id?: string;
  status?: string;
  text?: string | null;
  utterances?: AssemblyUtterance[] | null;
  words?: AssemblyWord[] | null;
  audio_duration?: number | null;
  speech_model_used?: string | null;
  speech_model?: string | null;
  confidence?: number | null;
  error?: string;
}

/** Milliseconds -> VTT timestamp (HH:MM:SS.mmm). */
export function formatTimestamp(ms: number): string {
  const v = Math.max(0, Math.round(ms));
  const h = Math.floor(v / 3600000);
  const m = Math.floor((v % 3600000) / 60000);
  const s = Math.floor((v % 60000) / 1000);
  const r = v % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(r).padStart(3, '0')}`;
}

// Standalone hesitation sounds. AssemblyAI's STT-3.7 still returns some with disfluencies=false.
const FILLER = /(?<![\p{L}\p{N}_'-])(?:u+m+|u+h+|u+h+m+|e+r+m+)(?![\p{L}\p{N}_'-])[,.?!]*/giu;

/** Remove "um"/"uh"/"erm" from transcript text and tidy the punctuation left behind. */
export function stripFillers(text: string): string {
  if (!text) return text;
  let c = text.replace(FILLER, '');
  c = c.replace(/\s+/g, ' ');
  c = c.replace(/\s+([,.?!])/g, '$1');
  c = c.replace(/,(?:\s*,)+/g, ',');
  c = c.replace(/,\s*([.?!])/g, '$1');
  c = c.replace(/^[\s,.?!]+/, '').trim();
  c = c.replace(/,$/, '.');
  const firstUpper = text.charAt(0) !== text.charAt(0).toLowerCase();
  if (c && firstUpper) c = c.charAt(0).toUpperCase() + c.slice(1);
  return c;
}

/** Unique speaker letters in a transcript, sorted. */
export function extractSpeakers(t: AssemblyTranscript): string[] {
  const s = new Set<string>();
  for (const u of t.utterances ?? []) if (u.speaker) s.add(u.speaker);
  return [...s].sort();
}

function speakerLabel(letter: string, names: string[]): string {
  const idx = letter.length === 1 ? letter.toUpperCase().charCodeAt(0) - 65 : -1;
  const name = idx >= 0 && idx < names.length ? names[idx]?.trim() : '';
  return `${letter} ${name || `Speaker ${letter}`}`;
}

/** No angle brackets inside a voice tag or cue text. */
function clean(s: string): string {
  return s.replace(/[<>]/g, '');
}

/**
 * AssemblyAI transcript -> WebVTT with speaker labels. `names` maps A, B, C… in order.
 * Uses utterances when present, else ~8-word chunks of words, else evenly timed sentences.
 */
export function transcriptToVtt(t: AssemblyTranscript, names: string[] = []): string {
  const out: string[] = ['WEBVTT', ''];
  let n = 1;
  const cue = (start: number, end: number, text: string) => {
    out.push(String(n++), `${formatTimestamp(start)} --> ${formatTimestamp(end)}`, text, '');
  };
  const utterances = t.utterances ?? [];
  const words = t.words ?? [];
  if (utterances.length) {
    for (const u of utterances) {
      const text = clean(stripFillers((u.text ?? '').trim()));
      if (!text) continue;
      const sp = u.speaker ? clean(u.speaker) : '';
      cue(u.start ?? 0, u.end ?? 0, sp ? `<v ${clean(speakerLabel(sp, names))}>${text}` : text);
    }
  } else if (words.length) {
    let chunk: string[] = [];
    let start: number | null = null;
    let end = 0;
    for (const w of words) {
      const word = w.text ?? '';
      if (!stripFillers(word)) continue;
      if (start === null) start = w.start ?? 0;
      chunk.push(word);
      end = w.end ?? 0;
      if (chunk.length >= 8 || /[.!?]$/.test(word)) {
        cue(start, end, clean(chunk.join(' ').trim()));
        chunk = [];
        start = null;
      }
    }
    if (chunk.length && start !== null) cue(start, end, clean(chunk.join(' ').trim()));
  } else if (t.text) {
    const durationMs = t.audio_duration ? t.audio_duration * 1000 : 60000;
    const sentences = t.text.split(/(?<=[.!?])\s+/).filter((s) => s.trim());
    const each = durationMs / (sentences.length || 1);
    sentences.forEach((s, i) => cue(Math.floor(i * each), Math.floor((i + 1) * each), clean(s.trim())));
  }
  return out.join('\n');
}

export function transcriptStats(t: AssemblyTranscript) {
  const words = t.words ?? [];
  const conf = words.filter((w) => typeof w.confidence === 'number').map((w) => w.confidence as number);
  return {
    word_count: t.text ? t.text.split(/\s+/).filter(Boolean).length : 0,
    speaker_count: extractSpeakers(t).length,
    duration_seconds: Math.round(t.audio_duration ?? 0),
    confidence: conf.length ? Math.round((conf.reduce((a, b) => a + b, 0) / conf.length) * 1000) / 1000 : 0,
    speech_model: t.speech_model_used ?? t.speech_model ?? '',
  };
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export interface Cue {
  timestamp: string;
  start: number;
  start_label: string;
  speaker: string | null;
  speaker_letter: string | null;
  text: string;
}
export interface Segment {
  start: number;
  start_label: string;
  speaker: string | null;
  speaker_letter: string | null;
  text: string;
}
export interface ParsedTranscript {
  raw: string;
  cues: Cue[];
  segments: Segment[];
  speakers: Record<string, string>;
  cue_count: number;
}

const VOICE = /^<v\s+([A-Za-z0-9]+)\s+([^>]+)>([\s\S]*)$/;
const VOICE_NAME_ONLY = /^<v\s+([^>]+)>([\s\S]*)$/;
const STRAY_TAG = /<[^>]+>/g;

function startSeconds(timestamp: string): number {
  const start = timestamp.split('-->')[0].trim().replace(',', '.');
  const parts = start.split(':');
  const num = (x: string) => Number(x);
  if (parts.length === 3 && parts.every((p) => !Number.isNaN(num(p)))) return num(parts[0]) * 3600 + num(parts[1]) * 60 + num(parts[2]);
  if (parts.length === 2 && parts.every((p) => !Number.isNaN(num(p)))) return num(parts[0]) * 60 + num(parts[1]);
  return 0;
}

/** '4:12' or '1:04:12'. */
export function formatLabel(seconds: number): string {
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Parse VTT into cues, same-speaker segments and the speaker map. `speakerMap` ({A: 'Name'})
 * overrides the names in the voice tags.
 */
export function parseVtt(content: string, speakerMap: Record<string, string> = {}): ParsedTranscript {
  const raw = content.replace(/\r\n?/g, '\n');
  const cues: Cue[] = [];
  for (const block of raw.split(/\n\n+/)) {
    const lines = block.trim().split('\n');
    if (lines.length < 2) continue;
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const timestamp = lines[i].trim();
    let text = lines.slice(i + 1).join('\n').trim();
    let speaker: string | null = null;
    let letter: string | null = null;
    const v = VOICE.exec(text);
    if (v) {
      letter = v[1];
      speaker = v[2].trim();
      text = v[3].trim();
    } else {
      const w = VOICE_NAME_ONLY.exec(text);
      if (w) {
        speaker = w[1].trim();
        text = w[2].trim();
      }
    }
    text = text.replace(STRAY_TAG, '').trim();
    if (!text) continue;
    if (letter && speakerMap[letter]) speaker = speakerMap[letter];
    const start = startSeconds(timestamp);
    cues.push({ timestamp, start, start_label: formatLabel(start), speaker, speaker_letter: letter, text });
  }
  const segments: Segment[] = [];
  for (const c of cues) {
    const prev = segments[segments.length - 1];
    if (prev && prev.speaker_letter === c.speaker_letter && prev.speaker === c.speaker) prev.text = `${prev.text} ${c.text}`;
    else segments.push({ start: c.start, start_label: c.start_label, speaker: c.speaker, speaker_letter: c.speaker_letter, text: c.text });
  }
  const speakers: Record<string, string> = {};
  for (const c of cues) if (c.speaker_letter && !(c.speaker_letter in speakers)) speakers[c.speaker_letter] = c.speaker || `Speaker ${c.speaker_letter}`;
  return { raw, cues, segments, speakers, cue_count: cues.length };
}

export function isVtt(content: string): boolean {
  return /^﻿?WEBVTT/.test(content.trimStart());
}

// ---------------------------------------------------------------------------
// Speaker edits
// ---------------------------------------------------------------------------

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Swap the names of two speaker letters: `<v A Chris>` / `<v B Neil>` become `<v A Neil>` /
 * `<v B Chris>`. For when diarisation put the right voices under the wrong names.
 */
export function swapSpeakers(content: string, from: string, to: string): { content: string; message: string } {
  const a = from.toUpperCase();
  const b = to.toUpperCase();
  if (!/^[A-Z0-9]+$/.test(a) || !/^[A-Z0-9]+$/.test(b)) throw new Error('Speakers are letters such as A and B');
  if (a === b) throw new Error('Cannot swap a speaker with itself');
  const nameOf = (l: string) => new RegExp(`<v ${escapeRe(l)} ([^>]+)>`).exec(content)?.[1];
  const fromName = nameOf(a);
  const toName = nameOf(b);
  if (!fromName && !toName) {
    const found = [...new Set([...content.matchAll(/<v ([A-Z0-9]+) /g)].map((m) => m[1]))].sort();
    throw new Error(`No speakers ${a} or ${b} found. Found: ${found.join(', ') || 'none'}`);
  }
  const fn = fromName ?? `Speaker ${a}`;
  const tn = toName ?? `Speaker ${b}`;
  if (fn === tn) throw new Error(`Both speakers have the same name: ${fn}`);
  const out = content.replace(new RegExp(`<v (${escapeRe(a)}|${escapeRe(b)}) ([^>]+)>`, 'g'), (m, l: string, name: string) => {
    if (l === a && name === fn) return `<v ${a} ${tn}>`;
    if (l === b && name === tn) return `<v ${b} ${fn}>`;
    return m;
  });
  if (out === content) throw new Error(`No changes made. Names: ${a}=${fn}, ${b}=${tn}`);
  return { content: out, message: `Swapped: ${a} is now ${tn}, ${b} is now ${fn}` };
}

/** Rename speakers by letter ({A: 'Neil'}); empty names fall back to "Speaker A". */
export function renameSpeakers(content: string, mapping: Record<string, string>): string {
  return content.replace(/<v ([A-Za-z0-9]+) ([^>]+)>/g, (m, l: string) => {
    if (!(l in mapping)) return m;
    const name = clean(mapping[l] ?? '').trim() || `Speaker ${l}`;
    return `<v ${l} ${name}>`;
  });
}

/** Speaker letters (first-seen order) and names found in a VTT. */
export function vttSpeakers(content: string): Record<string, string> {
  return parseVtt(content).speakers;
}
