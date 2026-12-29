/**
 * Marks an episode explicit when its transcript has strong language in it.
 *
 * The words come from the maintained `obscenity` package, which also knows misspellings and innocent
 * words that contain a rude one. Only its swearing and slurs are used: its factual words (sex, porn,
 * penis) and mild ones (ass, piss) come up in ordinary conversation, so they don't count here.
 *
 * It only ever turns the label on. Someone who turns it off keeps it off until a new transcript arrives.
 */
import { DataSet, englishDataset, englishRecommendedTransformers, pattern, RegExpMatcher } from 'obscenity';
import { run } from './db';
import { logEvent } from './events';
import { nowIso } from './time';
import { getAiSettings } from '../integrations/ai';
import { parseVtt } from '../integrations/assemblyai/vtt';

const STRONG = new Set([
  'fuck', 'shit', 'cunt', 'bitch', 'bastard', 'wank', 'twat', 'bollocks', 'prick', 'slut', 'whore',
  'nigger', 'fag', 'kike', 'tranny', 'retard', 'spastic',
]);

const words = new DataSet<{ originalWord: string }>()
  .addAll(englishDataset)
  .removePhrasesIf((p) => !STRONG.has(p.metadata?.originalWord ?? ''))
  .addPhrase((p) =>
    p
      .setMetadata({ originalWord: 'insult' })
      .addPattern(pattern`|dickhead`)
      .addPattern(pattern`|knobhead`)
      .addPattern(pattern`|bellend`)
      .addPattern(pattern`|bell end|`)
      .addPattern(pattern`|arsehole`)
      .addPattern(pattern`|asshole`),
  );

const matcher = new RegExpMatcher({ ...words.build(), ...englishRecommendedTransformers });

/** Ordinary words the package mistakes for swearing. */
const INNOCENT = /\b(?:fuku|mishit)\w*/gi;
/** How a transcription service writes a word it has masked: f***, s***. */
const MASKED = /(?<![\p{L}\p{N}*])[a-z]\*{2,}/iu;

/** True when the text has strong language in it. */
export function hasStrongLanguage(text: string): boolean {
  return MASKED.test(text) || matcher.hasMatch(text.replace(INNOCENT, ' '));
}

/** Where strong language comes up in a WebVTT transcript, as cue times. Speaker names are not checked. */
export function strongLanguageTimes(vtt: string): string[] {
  return parseVtt(vtt)
    .cues.filter((c) => hasStrongLanguage(c.text))
    .map((c) => c.start_label);
}

/** Turn on an episode's explicit label if its new transcript calls for it. Returns true when it changed. */
export async function markIfExplicit(env: Env, ep: { id: number; title: string }, vtt: string): Promise<boolean> {
  if ((await getAiSettings(env.DB)).auto_explicit === false) return false;
  const times = strongLanguageTimes(vtt);
  if (!times.length) return false;
  const r = await run(env.DB, 'UPDATE episodes SET explicit = 1, updated_at = ? WHERE id = ? AND explicit = 0', nowIso(), ep.id);
  if (!r.meta.changes) return false;
  const more = times.length - 1;
  await logEvent(env.DB, 'transcripts', `Marked “${ep.title}” explicit: strong language at ${times[0]}${more ? ` and ${more} other ${more === 1 ? 'place' : 'places'}` : ''}`, {
    data: { episodeId: ep.id, times: times.slice(0, 50) },
  });
  return true;
}
