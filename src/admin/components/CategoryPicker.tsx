/** Apple Podcasts category + subcategory pickers (up to two). */
import { allCategories, subcategoriesOf, MAX_SHOW_CATEGORIES, type ShowCategory } from '../../shared/podcast-categories';
import { NativeSelect } from './ui';

export function CategoryPicker({ value, onChange }: { value: ShowCategory[]; onChange: (v: ShowCategory[]) => void }) {
  const cats = allCategories();
  const rows = Array.from({ length: MAX_SHOW_CATEGORIES }, (_, i) => value[i] ?? { category: '' });
  const set = (i: number, c: ShowCategory) => {
    const next = rows.map((r, j) => (j === i ? c : r)).filter((r) => r.category);
    onChange(next);
  };
  return (
    <div className="space-y-3">
      {rows.map((r, i) => {
        const subs = subcategoriesOf(r.category);
        return (
          <div key={i} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <span className="mb-1.5 block text-sm font-medium text-kumo-default">{i === 0 ? 'Primary category' : 'Second category'}</span>
              <NativeSelect
                label={i === 0 ? 'Primary category' : 'Second category'}
                className="w-full"
                value={r.category}
                onChange={(v) => set(i, { category: v })}
                options={[{ value: '', label: i === 0 ? 'Choose a category' : 'None' }, ...cats.map((c) => ({ value: c, label: c }))]}
              />
            </div>
            <div>
              <span className="mb-1.5 block text-sm font-medium text-kumo-default">Subcategory</span>
              <NativeSelect
                label="Subcategory"
                className="w-full"
                value={r.subcategory ?? ''}
                onChange={(v) => set(i, v ? { category: r.category, subcategory: v } : { category: r.category })}
                options={[{ value: '', label: subs.length ? 'None' : 'No subcategories' }, ...subs.map((s) => ({ value: s, label: s }))]}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
