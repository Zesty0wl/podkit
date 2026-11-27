/** Show-level tools: get_podcast, update_podcast. */
import { all, run, updateSet } from '../../lib/db';
import { getSetting } from '../../lib/settings';
import { nowIso } from '../../lib/time';
import { logEvent } from '../../lib/events';
import type { ToolContext } from '../context';
import { ToolError, type ToolDef } from '../registry';
import { EpisodeInputError, validatePersons } from '../../api/core/episodes';
import { APPLE_PODCAST_CATEGORIES } from '../../../shared/podcast-categories';

export const PERSON_ITEM = {
  type: 'object',
  properties: { name: { type: 'string' }, role: { type: 'string' }, url: { type: 'string' } },
  required: ['name'],
};

async function podcastInfo(ctx: ToolContext): Promise<Record<string, unknown>> {
  const p = await ctx.podcast();
  const yt = await getSetting<Record<string, unknown>>(ctx.db, 'youtube', {});
  const counts: Record<string, number> = {};
  for (const r of await all<{ status: string; n: number }>(ctx.db, 'SELECT status, COUNT(*) AS n FROM episodes GROUP BY status')) {
    counts[r.status] = r.n;
  }
  const base = await ctx.origin();
  return {
    title: p.title,
    description: p.description,
    author: p.author,
    email: p.email,
    website_url: p.website_url,
    base_url: base,
    feed_url: base ? `${base}/feed.xml` : null,
    language: p.language,
    copyright: p.copyright,
    explicit: p.explicit,
    podcast_type: p.podcast_type,
    categories: p.categories,
    persons: p.persons,
    funding: p.funding_url ? { url: p.funding_url, text: p.funding_text } : null,
    location_name: p.location_name,
    description_footer: p.description_footer,
    guid: p.guid,
    timezone: p.timezone,
    episode_counts: counts,
    integrations: {
      youtube_analytics: !!yt.enabled,
      youtube_channel: (yt.channel_title as string) || null,
      op3: p.op3_enabled,
      podtrac: p.podtrac_enabled,
    },
  };
}

const TEXT_FIELDS = [
  'title',
  'description',
  'author',
  'email',
  'website_url',
  'language',
  'copyright',
  'description_footer',
  'funding_url',
  'funding_text',
  'location_name',
] as const;

export const podcastTools: ToolDef[] = [
  {
    name: 'get_podcast',
    description:
      'Show-level settings and a content summary for the podcast: title, description, author, categories, ' +
      'feed URL, timezone, episode counts and which integrations are enabled.',
    handler: async (_args, ctx) => podcastInfo(ctx),
  },
  {
    name: 'update_podcast',
    description: 'Update show-level podcast settings. Only the fields you pass are changed.',
    properties: {
      title: { type: 'string' },
      description: { type: 'string' },
      author: { type: 'string' },
      email: { type: 'string' },
      website_url: { type: 'string' },
      language: { type: 'string', description: 'e.g. en, en-gb' },
      copyright: { type: 'string' },
      explicit: { type: 'boolean' },
      podcast_type: { type: 'string', enum: ['episodic', 'serial'] },
      description_footer: { type: 'string', description: 'HTML appended to every episode description' },
      categories: {
        type: 'array',
        maxItems: 2,
        description: 'Apple Podcasts categories, primary first',
        items: {
          type: 'object',
          properties: { category: { type: 'string' }, subcategory: { type: 'string' } },
          required: ['category'],
        },
      },
      funding_url: { type: 'string' },
      funding_text: { type: 'string' },
      location_name: { type: 'string' },
      persons: { type: 'array', description: 'Hosts/crew. Replaces the existing list.', items: PERSON_ITEM },
    },
    access: 'admin',
    idempotent: true,
    handler: async (args, ctx) => {
      const patch: Record<string, unknown> = {};
      for (const f of TEXT_FIELDS) {
        if (f in args) {
          const v = String(args[f] ?? '');
          if (f === 'title' && !v.trim()) throw new ToolError('title cannot be empty');
          patch[f] = f === 'description' || f === 'description_footer' ? v : v.trim();
        }
      }
      if ('explicit' in args) patch.explicit = args.explicit ? 1 : 0;
      if ('podcast_type' in args) patch.podcast_type = args.podcast_type;
      if ('categories' in args) {
        if (!Array.isArray(args.categories)) throw new ToolError('categories must be an array');
        const cats: { category: string; subcategory?: string }[] = [];
        for (const c of (args.categories as Record<string, unknown>[]).slice(0, 2)) {
          const name = String(c?.category ?? '');
          const subs = APPLE_PODCAST_CATEGORIES[name];
          if (!subs) throw new ToolError(`Unknown Apple Podcasts category: ${name}`);
          const entry: { category: string; subcategory?: string } = { category: name };
          const sub = c.subcategory ? String(c.subcategory) : '';
          if (sub) {
            if (!subs.includes(sub)) throw new ToolError(`Unknown subcategory for ${name}: ${sub}`);
            entry.subcategory = sub;
          }
          cats.push(entry);
        }
        patch.categories = cats;
      }
      if ('persons' in args) {
        try {
          patch.persons = validatePersons(args.persons);
        } catch (e) {
          if (e instanceof EpisodeInputError) throw new ToolError(e.message);
          throw e;
        }
      }
      const changed = Object.keys(patch);
      if (!changed.length) throw new ToolError('Pass at least one field to change');

      const set = updateSet(patch, changed);
      await run(ctx.db, `UPDATE podcast SET ${set.sql}, updated_at = ? WHERE id = 1`, ...set.params, nowIso());
      await logEvent(ctx.db, 'mcp', `Podcast settings updated over MCP (${changed.join(', ')})`, { userId: ctx.user.id });
      ctx.forgetPodcast();
      return { updated: changed, podcast: await podcastInfo(ctx) };
    },
  },
];
