/** Podcasting 2.0 <podcast:person> list editor (show hosts or episode guests). */
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Plus, Trash } from '@phosphor-icons/react';
import { NativeSelect } from './ui';

export interface Person {
  name: string;
  role?: string;
  group?: string;
  url?: string;
  img?: string;
}

const ROLES = ['host', 'co-host', 'guest', 'producer', 'editor', 'composer', 'sound designer', 'writer', 'researcher', 'announcer'];

export function PersonsEditor({
  value,
  onChange,
  addLabel = 'Add person',
  defaultRole = 'host',
  disabled,
}: {
  value: Person[];
  onChange: (v: Person[]) => void;
  addLabel?: string;
  defaultRole?: string;
  disabled?: boolean;
}) {
  const update = (i: number, patch: Partial<Person>) => onChange(value.map((p, j) => (i === j ? { ...p, ...patch } : p)));
  return (
    <div className="space-y-3">
      {value.map((p, i) => (
        <div key={i} className="grid grid-cols-1 gap-2 rounded-lg border border-kumo-line p-3 sm:grid-cols-[1.2fr_0.8fr_1.5fr_auto] sm:items-end">
          <Input label="Name" value={p.name} disabled={disabled} onChange={(e) => update(i, { name: e.target.value })} />
          <div>
            <span className="mb-1.5 block text-sm font-medium text-kumo-default">Role</span>
            <NativeSelect
              label="Role"
              className="w-full"
              value={p.role ?? defaultRole}
              onChange={(v) => update(i, { role: v })}
              options={[...new Set([...ROLES, p.role ?? defaultRole])].map((r) => ({ value: r, label: r[0].toUpperCase() + r.slice(1) }))}
            />
          </div>
          <Input label="Website or profile" placeholder="https://" value={p.url ?? ''} disabled={disabled} onChange={(e) => update(i, { url: e.target.value })} />
          <Button
            variant="ghost"
            shape="square"
            icon={Trash}
            aria-label={`Remove ${p.name || 'person'}`}
            disabled={disabled}
            onClick={() => onChange(value.filter((_, j) => j !== i))}
          />
          <div className="sm:col-span-4">
            <Input label="Photo URL" placeholder="https:// (optional)" value={p.img ?? ''} size="sm" disabled={disabled} onChange={(e) => update(i, { img: e.target.value })} />
          </div>
        </div>
      ))}
      <Button size="sm" variant="secondary" icon={Plus} disabled={disabled} onClick={() => onChange([...value, { name: '', role: defaultRole }])}>
        {addLabel}
      </Button>
    </div>
  );
}
