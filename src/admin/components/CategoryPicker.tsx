/** Apple Podcasts category + subcategory pickers (up to two), one line per category. */
import { Select } from '@cloudflare/kumo/components/select';
import { allCategories, subcategoriesOf, MAX_SHOW_CATEGORIES, type ShowCategory } from '../../shared/podcast-categories';

const NONE = '__none__';

export function CategoryPicker({ value, onChange }: { value: ShowCategory[]; onChange: (v: ShowCategory[]) => void }) {
  const cats = allCategories();
  const rows = Array.from({ length: MAX_SHOW_CATEGORIES }, (_, i) => value[i] ?? { category: '' });
  const set = (i: number, c: ShowCategory) => onChange(rows.map((r, j) => (j === i ? c : r)).filter((r) => r.category));
  return (
    <div className="flex flex-col gap-2">
      {rows.map((r, i) => {
        const subs = subcategoriesOf(r.category);
        const name = i === 0 ? 'Main category' : 'Second category';
        // The second line only becomes useful once there is a first category.
        const disabled = i > 0 && !rows[0].category;
        return (
          <div key={i} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Select
              aria-label={name}
              className="w-full"
              disabled={disabled}
              value={r.category || NONE}
              onValueChange={(v) => set(i, { category: !v || v === NONE ? '' : String(v) })}
              items={{ [NONE]: i === 0 ? 'Choose a category' : 'No second category', ...Object.fromEntries(cats.map((c) => [c, c])) }}
            />
            <Select
              aria-label={`${name}: subcategory`}
              className="w-full"
              disabled={!subs.length}
              value={r.subcategory || NONE}
              onValueChange={(v) => set(i, !v || v === NONE ? { category: r.category } : { category: r.category, subcategory: String(v) })}
              items={{ [NONE]: subs.length ? 'No subcategory' : 'No subcategories', ...Object.fromEntries(subs.map((s) => [s, s])) }}
            />
          </div>
        );
      })}
    </div>
  );
}
