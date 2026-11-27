/**
 * Server-side WebVTT transcript parsing (port of Docker PodKit's transcript_utils.py) and the
 * correction glossary (port of transcript_glossary.py's correct_text).
 *
 * Transcripts are WebVTT files with diarised voice tags:
 *
 *   00:00:00.000 --> 00:00:05.123
 *   <v A Chris>Hello everyone, welcome...
 *
 * The episode's `transcript_speakers.mapping` ({A: 'Name'}) overrides the names in the voice tags.
 */
import { clock } from './text';

export interface TranscriptCue {
  start: number;
  startLabel: string;
  speaker: string | null;
  speakerLetter: string | null;
  text: string;
}

export interface Transcript {
  cues: TranscriptCue[];
  /** Consecutive cues from the same speaker merged into turns. */
  segments: TranscriptCue[];
  /** Speakers in first-seen order: letter -> display name. */
  speakers: Record<string, string>;
}

const VOICE_TAG = /^<v\s+([A-Za-z0-9]+)\s+([^>]+)>([\s\S]*)$/;
const STRAY_TAG = /<[^>]+>/g;

function startSeconds(timestamp: string): number {
  const start = timestamp.split('-->')[0].trim().replace(',', '.');
  const parts = start.split(':');
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return 0;
  if (nums.length === 3) return nums[0] * 3600 + nums[1] * 60 + nums[2];
  if (nums.length === 2) return nums[0] * 60 + nums[1];
  return 0;
}

export type GlossaryPair = [wrong: string, right: string];

function compileGlossary(pairs: GlossaryPair[]): [RegExp, string][] {
  const out: [RegExp, string][] = [];
  for (const pair of pairs) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || !pair[0].trim()) continue;
    const esc = pair[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out.push([new RegExp(`\\b${esc}\\b`, 'gi'), pair[1]]);
  }
  return out;
}

/** Apply glossary corrections (whole-word, case-insensitive) to spoken text. */
export function correctText(text: string, pairs: GlossaryPair[]): string {
  let out = text;
  for (const [re, right] of compileGlossary(pairs)) out = out.replace(re, () => right);
  return out;
}

export function parseVtt(content: string, speakerMap: Record<string, string> = {}, glossary: GlossaryPair[] = []): Transcript | null {
  const normalised = content.replace(/\r\n?/g, '\n');
  const compiled = compileGlossary(glossary);
  const cues: TranscriptCue[] = [];

  for (const block of normalised.split(/\n\n+/)) {
    const lines = block.trim().split('\n');
    if (lines.length < 2) continue;
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    let text = lines.slice(i + 1).join('\n').trim();
    let speaker: string | null = null;
    let speakerLetter: string | null = null;
    const voice = VOICE_TAG.exec(text);
    if (voice) {
      speakerLetter = voice[1];
      speaker = voice[2].trim();
      text = voice[3].trim();
    }
    text = text.replace(STRAY_TAG, '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    for (const [re, right] of compiled) text = text.replace(re, () => right);
    if (speakerLetter && speakerMap[speakerLetter]) speaker = speakerMap[speakerLetter];
    const start = startSeconds(lines[i]);
    cues.push({ start, startLabel: clock(start), speaker, speakerLetter, text });
  }
  if (!cues.length) return null;

  const segments: TranscriptCue[] = [];
  for (const cue of cues) {
    const prev = segments[segments.length - 1];
    if (prev && prev.speakerLetter === cue.speakerLetter) prev.text = `${prev.text} ${cue.text}`;
    else segments.push({ ...cue });
  }

  const speakers: Record<string, string> = {};
  for (const cue of cues) {
    if (cue.speakerLetter && !(cue.speakerLetter in speakers)) {
      speakers[cue.speakerLetter] = cue.speaker || `Speaker ${cue.speakerLetter}`;
    }
  }
  return { cues, segments, speakers };
}
