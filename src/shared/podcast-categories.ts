/**
 * Apple Podcasts categories (https://podcasters.apple.com/support/1691-apple-podcasts-categories).
 * Shared by the Worker (validation, feed) and the admin console (pickers).
 * A show may have up to two categories, each with an optional subcategory.
 */
export const APPLE_PODCAST_CATEGORIES: Record<string, string[]> = {
  Arts: ['Books', 'Design', 'Fashion & Beauty', 'Food', 'Performing Arts', 'Visual Arts'],
  Business: ['Careers', 'Entrepreneurship', 'Investing', 'Management', 'Marketing', 'Non-Profit'],
  Comedy: ['Comedy Interviews', 'Improv', 'Stand-Up'],
  Education: ['Courses', 'How To', 'Language Learning', 'Self-Improvement'],
  Fiction: ['Comedy Fiction', 'Drama', 'Science Fiction'],
  Government: [],
  History: [],
  'Health & Fitness': ['Alternative Health', 'Fitness', 'Medicine', 'Mental Health', 'Nutrition', 'Sexuality'],
  'Kids & Family': ['Education for Kids', 'Parenting', 'Pets & Animals', 'Stories for Kids'],
  Leisure: ['Animation & Manga', 'Automotive', 'Aviation', 'Crafts', 'Games', 'Hobbies', 'Home & Garden', 'Video Games'],
  Music: ['Music Commentary', 'Music History', 'Music Interviews'],
  News: ['Business News', 'Daily News', 'Entertainment News', 'News Commentary', 'Politics', 'Sports News', 'Tech News'],
  'Religion & Spirituality': ['Buddhism', 'Christianity', 'Hinduism', 'Islam', 'Judaism', 'Religion', 'Spirituality'],
  Science: [
    'Astronomy', 'Chemistry', 'Earth Sciences', 'Life Sciences', 'Mathematics', 'Natural Sciences', 'Nature', 'Physics',
    'Social Sciences',
  ],
  'Society & Culture': ['Documentary', 'Personal Journals', 'Philosophy', 'Places & Travel', 'Relationships'],
  Sports: [
    'Baseball', 'Basketball', 'Cricket', 'Fantasy Sports', 'Football', 'Golf', 'Hockey', 'Rugby', 'Running', 'Soccer',
    'Swimming', 'Tennis', 'Volleyball', 'Wilderness', 'Wrestling',
  ],
  Technology: [],
  'True Crime': [],
  'TV & Film': ['After Shows', 'Film History', 'Film Interviews', 'Film Reviews', 'TV Reviews'],
};

export interface ShowCategory {
  category: string;
  subcategory?: string;
}

export const MAX_SHOW_CATEGORIES = 2;

export function allCategories(): string[] {
  return Object.keys(APPLE_PODCAST_CATEGORIES).sort((a, b) => a.localeCompare(b));
}

export function subcategoriesOf(category: string): string[] {
  return APPLE_PODCAST_CATEGORIES[category] ?? [];
}

/**
 * Normalise stored categories (strings like "Music" or "Music > Music History", or objects) into
 * valid {category, subcategory} pairs. Unknown names are dropped.
 */
export function normaliseCategories(input: unknown): ShowCategory[] {
  const list = Array.isArray(input) ? input : [];
  const out: ShowCategory[] = [];
  for (const item of list) {
    let cat = '';
    let sub = '';
    if (typeof item === 'string') {
      const [a, b] = item.split(/\s*[>:/]\s*/);
      cat = a ?? '';
      sub = b ?? '';
    } else if (item && typeof item === 'object') {
      cat = String((item as ShowCategory).category ?? '');
      sub = String((item as ShowCategory).subcategory ?? '');
    }
    const known = Object.keys(APPLE_PODCAST_CATEGORIES).find((k) => k.toLowerCase() === cat.trim().toLowerCase());
    if (!known) continue;
    const subKnown = APPLE_PODCAST_CATEGORIES[known].find((s) => s.toLowerCase() === sub.trim().toLowerCase());
    if (out.some((c) => c.category === known && (c.subcategory ?? '') === (subKnown ?? ''))) continue;
    out.push(subKnown ? { category: known, subcategory: subKnown } : { category: known });
    if (out.length >= MAX_SHOW_CATEGORIES) break;
  }
  return out;
}
