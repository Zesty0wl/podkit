/**
 * Transcript glossary (settings key 'transcript_glossary'):
 *   corrections: known mis-hearings fixed in the spoken text of every new transcript
 *   boost_terms: proper nouns sent to AssemblyAI's keyterms_prompt so they're heard right
 * Keep corrections conservative (high-confidence proper nouns) so a right word is never "fixed".
 */
import { getSetting } from '../../lib/settings';

export const GLOSSARY_KEY = 'transcript_glossary';

export interface Correction {
  from: string;
  to: string;
}
export interface Glossary {
  corrections: Correction[];
  boost_terms: string[];
}

export const EMPTY_GLOSSARY: Glossary = { corrections: [], boost_terms: [] };

/** Docker PodKit's built-in Riffology glossary, for the importer to seed a migrated show. */
export const LEGACY_RIFFOLOGY_GLOSSARY: Glossary = {
  corrections: [
    { from: 'Samology', to: 'Riffology' },
    { from: 'Rifology', to: 'Riffology' },
    { from: 'Killer Mall', to: "Kill 'Em All" },
    { from: 'Caller Cthulhu', to: 'Call of Ktulu' },
    { from: 'Megadeth Peacetals', to: 'Megadeth Peace Sells' },
    { from: 'Peacetals', to: 'Peace Sells' },
    { from: 'Stephen Wilson', to: 'Steven Wilson' },
  ],
  boost_terms: [
    'Riffology', 'Metallica', 'Megadeth', 'Slipknot', 'Pink Floyd', 'Led Zeppelin', 'Ride the Lightning', 'Master of Puppets',
    'The Black Album', 'Cliff Burton', 'Fleming Rasmussen', 'Fade to Black', 'Napster', 'dynamic range', 'thrash metal',
  ],
};

// AssemblyAI keyterms_prompt limits: 1000 words in total, 6 words per phrase.
export const KEYTERM_MAX_WORDS = 1000;
export const KEYTERM_MAX_PHRASE_WORDS = 6;

export function normaliseGlossary(input: unknown): Glossary {
  const g = (input ?? {}) as Partial<Glossary>;
  const corrections = Array.isArray(g.corrections)
    ? g.corrections
        .filter((c): c is Correction => !!c && typeof c.from === 'string' && typeof c.to === 'string')
        .map((c) => ({ from: c.from.trim().slice(0, 200), to: c.to.trim().slice(0, 200) }))
        .filter((c) => c.from && c.to && c.from !== c.to)
        .slice(0, 500)
    : [];
  const boost_terms = Array.isArray(g.boost_terms)
    ? g.boost_terms.filter((t): t is string => typeof t === 'string').map((t) => t.trim().slice(0, 200)).filter(Boolean).slice(0, 1000)
    : [];
  return { corrections, boost_terms };
}

export async function getGlossary(db: D1Database): Promise<Glossary> {
  return normaliseGlossary(await getSetting<unknown>(db, GLOSSARY_KEY, EMPTY_GLOSSARY));
}

/** De-duplicated vocabulary: the boost terms plus every correction target. */
export function boostTerms(g: Glossary): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of [...g.boost_terms, ...g.corrections.map((c) => c.to)]) {
    const k = t.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(t);
    }
  }
  return out;
}

/** Trim terms to fit keyterms_prompt's limits. */
export function keyterms(terms: string[]): string[] {
  const out: string[] = [];
  let words = 0;
  for (const term of terms) {
    const n = term.split(/\s+/).filter(Boolean).length;
    if (n === 0 || n > KEYTERM_MAX_PHRASE_WORDS) continue;
    if (words + n > KEYTERM_MAX_WORDS) break;
    out.push(term);
    words += n;
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compile(g: Glossary): [RegExp, string][] {
  // Longer phrases first so "Megadeth Peacetals" wins over "Peacetals".
  return [...g.corrections]
    .sort((a, b) => b.from.length - a.from.length)
    .map((c) => [new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(c.from)}(?![\\p{L}\\p{N}_])`, 'giu'), c.to]);
}

export function correctText(text: string, compiled: [RegExp, string][]): { text: string; changes: number } {
  let changes = 0;
  let out = text;
  for (const [re, to] of compiled) {
    out = out.replace(re, () => {
      changes++;
      return to;
    });
  }
  return { text: out, changes };
}

const VOICE_PREFIX = /^(\s*<v\s+[^>]+>)([\s\S]*)$/;

/**
 * Apply corrections to the spoken text of a VTT, leaving the header, cue numbers, timestamps,
 * NOTE blocks and speaker names alone.
 */
export function correctVtt(content: string, g: Glossary): { content: string; changes: number } {
  if (!g.corrections.length) return { content, changes: 0 };
  const compiled = compile(g);
  let total = 0;
  const out = content.split('\n').map((line) => {
    const s = line.trim();
    if (!s || s === 'WEBVTT' || s.startsWith('NOTE') || line.includes('-->') || /^\d+$/.test(s)) return line;
    const v = VOICE_PREFIX.exec(line);
    if (v) {
      const r = correctText(v[2], compiled);
      total += r.changes;
      return v[1] + r.text;
    }
    const r = correctText(line, compiled);
    total += r.changes;
    return r.text;
  });
  return { content: out.join('\n'), changes: total };
}
