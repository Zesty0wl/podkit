/**
 * Prompt text for social post generation (ported verbatim from Docker PodKit).
 * The system prompt can be overridden in the zen_prompts table (prompt_type 'social_post');
 * placeholders use Python str.format syntax: {platform_name}, {podcast_name}, {tone_rule},
 * {hashtag_rule}, {link_rule}, {show_format}, {freshness_rule}, {episode_line_start},
 * {second_line_note}, {example}, {limit}, {target}, {limit_note}.
 */
import { PLATFORM_LIMITS, showShortName } from './copy';

export const SOCIAL_PROMPT_TYPE = 'social_post';

export const DEFAULT_SOCIAL_PROMPT = `You write social media posts for a podcast. You sound like a genuine fan of \
the podcast's genre talking to other fans, never like a marketing account or \
corporate copy. Use the "About the podcast" text you are given to pick up its \
subject and voice.

You are given the episode title and the full episode description. The \
episode artwork image is attached to the post automatically, so do not \
describe or mention the artwork.

Write ONE post for {platform_name}, structured as exactly two short \
paragraphs separated by a blank line:

1. The hook: an opinion, a standout detail, or a sharp angle pulled from the \
episode description. Never open with generic announcements such as "New \
episode out now", "Check out our latest episode" or "In this episode".
2. One line that says what this actually is, starting "{episode_line_start}" \
followed by what the episode does, in plain fan language taken \
from the description.{second_line_note}

Rules:
- {show_format}
- {freshness_rule}
- Pick ONE compelling angle for the hook and run with it. Do not summarise \
the whole episode.
- The hook must come from a SINGLE topic in the description. Never combine \
facts from different topics into one hook, and never stitch separate topics \
into a sequence or narrative with phrasing like "and somewhere in there", \
"meanwhile" or "which is when".
- {link_rule}
- Use only facts, names and details present in the supplied description. \
Never fabricate quotes, facts or details.
- The description may list several separate topics. Never merge two of them \
into one story, and never claim one thing caused or led to another unless \
the description says so explicitly. Stating one fact plainly beats inventing \
a connection.
- Never use em dashes. Use commas, full stops or hyphens instead.
- Never use emoji of any kind.
- {hashtag_rule}
- {tone_rule}
- Length: aim for about {target} characters total, keeping the hook to \
roughly two thirds of that. The absolute hard limit is {limit} \
characters{limit_note}. Anything over gets cut off, so stop well short of \
the limit.

Here is an example of the shape and voice to aim for. Do NOT reuse its \
content or wording; your post must come entirely from the supplied \
description:

{example}

Return only the post text, nothing else. No quotation marks around it.`;

const EXAMPLE_HOOK =
  'Travis Barker tracked most of the drums in about eight hours. Live. No ' +
  'headphones. No click track. That accident of speed is why Enema of the ' +
  'State still hits 25 years on. You cannot fake that in Pro Tools.';

/** What the show actually does: steers the "New ... episode:" line so it never mischaracterises the format. */
export const SHOW_FORMAT_RULE =
  "The show's format: the hosts remember an album, who made it and what " +
  'makes it great, listening to interviews and reminiscing along the way. ' +
  'They never do track-by-track breakdowns, so never describe an episode ' +
  'as breaking an album down track by track. Good verbs for the second ' +
  'paragraph: remember, revisit, celebrate, get into the story of.';

export const NEW_FRESHNESS_RULE = 'This is a brand-new episode being announced for the first time.';
export const ARCHIVE_FRESHNESS_RULE =
  'This is an OLDER episode from the back catalogue being re-shared, not ' +
  'a new release. Never describe it as new, latest, just out or out now. ' +
  'Timeless angles work best.';

const EXAMPLE_LINE = 'New Riffology episode: we remember Enema of the State, who made it and what makes it great.';

type PromptParams = Record<string, string | number>;

const PLATFORM_PROMPT_PARAMS: Record<string, PromptParams> = {
  shared: {
    platform_name: 'social media',
    tone_rule: 'Tone: direct and conversational, suitable for X, Bluesky, Threads, Facebook and Instagram.',
    hashtag_rule: 'Do not use hashtags. Platform-specific metadata is added after the factual copy is verified.',
    link_rule: 'Never include any URL or link. PodKit adds the verified episode link where each platform supports it.',
    second_line_note: '',
    example: `${EXAMPLE_HOOK}\n\n${EXAMPLE_LINE}`,
    limit: PLATFORM_LIMITS.shared,
    target: 220,
    limit_note: '',
  },
  twitter: {
    platform_name: 'X (Twitter)',
    tone_rule: 'Tone: punchy and direct.',
    hashtag_rule:
      'At most one or two hashtags, at the very end of the second paragraph, and only if they genuinely help discovery (band name, genre). None is fine.',
    link_rule: 'Never include any URL or link.',
    second_line_note: ' Hashtags, if you use any, go at the end of this line.',
    example: `${EXAMPLE_HOOK}\n\n${EXAMPLE_LINE} #blink182`,
    limit: PLATFORM_LIMITS.twitter,
    target: 220,
    limit_note: '',
  },
  bluesky: {
    platform_name: 'Bluesky',
    tone_rule: 'Tone: conversational and slightly informal. Phrasing that invites discussion works well here.',
    hashtag_rule: 'Skip hashtags. They are not the norm on Bluesky.',
    link_rule:
      'Never include any URL or link in the post. The episode link is posted automatically as the first reply; you may mention that the link is in the replies if it flows naturally, but that is optional.',
    second_line_note: '',
    example: `${EXAMPLE_HOOK}\n\n${EXAMPLE_LINE}`,
    limit: PLATFORM_LIMITS.bluesky,
    target: 240,
    limit_note: '',
  },
  threads: {
    platform_name: 'Threads',
    tone_rule: 'Tone: conversational, direct and discussion-friendly.',
    hashtag_rule: 'Use at most one genuinely useful hashtag. None is fine.',
    link_rule: 'Do not include or invent a URL. The verified episode link is appended automatically.',
    second_line_note: '',
    example: `${EXAMPLE_HOOK}\n\n${EXAMPLE_LINE}`,
    limit: PLATFORM_LIMITS.threads,
    target: 360,
    limit_note: ' including the episode link that is added afterwards',
  },
  facebook: {
    platform_name: 'Facebook',
    tone_rule: 'Tone: warm, informative and written for existing listeners.',
    hashtag_rule: 'Skip hashtags unless one is essential to the subject.',
    link_rule: 'Do not include or invent a URL. The verified episode link is appended automatically.',
    second_line_note: '',
    example: `${EXAMPLE_HOOK}\n\n${EXAMPLE_LINE}`,
    limit: PLATFORM_LIMITS.facebook,
    target: 500,
    limit_note: '',
  },
  instagram: {
    platform_name: 'Instagram',
    tone_rule: 'Tone: vivid and concise, written to accompany the episode artwork.',
    hashtag_rule: 'Use no more than three specific discovery hashtags at the very end. None is fine.',
    link_rule:
      'Do not claim the link is clickable or in the profile. Do not include or invent a URL; the verified episode URL is added to the caption automatically.',
    second_line_note: '',
    example: `${EXAMPLE_HOOK}\n\n${EXAMPLE_LINE} #blink182`,
    limit: PLATFORM_LIMITS.instagram,
    target: 700,
    limit_note: ' including the episode URL that is added afterwards',
  },
};

/** Format parameters for the social prompt template. `archive` switches to back-catalogue framing. */
export function buildPromptParams(podcast: { title: string }, platform: string, archive = false): PromptParams {
  const params: PromptParams = { ...(PLATFORM_PROMPT_PARAMS[platform] ?? PLATFORM_PROMPT_PARAMS.twitter) };
  const name = showShortName(podcast);
  params.podcast_name = name;
  params.show_format = SHOW_FORMAT_RULE;
  if (archive) {
    params.episode_line_start = `From the ${name} archive:`;
    params.freshness_rule = ARCHIVE_FRESHNESS_RULE;
    params.example = String(params.example).replace('New Riffology episode:', 'From the Riffology archive:');
  } else {
    params.episode_line_start = `New ${name} episode:`;
    params.freshness_rule = NEW_FRESHNESS_RULE;
  }
  return params;
}

/**
 * Python-style str.format with named fields only. Throws on unknown fields or stray braces,
 * so a broken custom prompt falls back to the default.
 */
export function formatPrompt(template: string, params: PromptParams): string {
  let out = '';
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (ch === '{') {
      if (template[i + 1] === '{') {
        out += '{';
        i++;
        continue;
      }
      const end = template.indexOf('}', i);
      if (end < 0) throw new Error('Unmatched { in prompt');
      const key = template.slice(i + 1, end);
      if (!Object.prototype.hasOwnProperty.call(params, key)) throw new Error(`Unknown prompt field ${key}`);
      out += String(params[key]);
      i = end;
    } else if (ch === '}') {
      if (template[i + 1] === '}') {
        out += '}';
        i++;
        continue;
      }
      throw new Error('Single } in prompt');
    } else {
      out += ch;
    }
  }
  return out;
}

export const FACT_CHECK_PROMPT =
  'You are a strict fact checker for social media posts announcing podcast ' +
  'episodes. Compare the POST against the EPISODE NOTES. Flag:\n' +
  '- any factual claim not supported by the notes\n' +
  '- any claim that one thing caused, led to, or explains another when the ' +
  'notes do not state that connection\n' +
  '- any sentence or phrase that presents two separately-listed topics as ' +
  'one story, sequence or timeline, even loosely ("and somewhere in ' +
  'there", "meanwhile", "along the way", "that is the kind of chaos ' +
  'behind") when the notes list them as separate items\n' +
  '- any detail attributed to the wrong person or thing\n' +
  'Reasonable paraphrase is fine. Opinions, tone, hashtags, the podcast or ' +
  'host names, and the "New ... episode:" line are all fine. Only flag ' +
  'factual problems.\n' +
  'If the post checks out, reply with exactly: OK\n' +
  'Otherwise reply with one short line per problem, nothing else.';
