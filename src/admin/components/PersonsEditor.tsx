/** Podcasting 2.0 <podcast:person> list editor (show hosts or episode guests). */
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { TrashIcon } from './icons';
import { Select } from '@cloudflare/kumo/components/select';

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
    <div className="flex flex-col gap-4">
      {value.length > 0 ? (
        <ul className="flex flex-col divide-y divide-kumo-line">
          {value.map((p, i) => {
            const who = p.name.trim() || `person ${i + 1}`;
            return (
              <li key={i} className="flex items-start gap-3 py-4 first:pt-0 last:pb-0">
                <div className="grid min-w-0 flex-1 grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1.3fr)_minmax(0,0.9fr)]">
                  <Input label="Name" value={p.name} disabled={disabled} onChange={(e) => update(i, { name: e.target.value })} />
                  <Select
                    className="w-full"
                    label="Role"
                    aria-label={`Role of ${who}`}
                    value={p.role ?? defaultRole}
                    disabled={disabled}
                    onValueChange={(v) => v && update(i, { role: String(v) })}
                    items={Object.fromEntries([...new Set([...ROLES, p.role ?? defaultRole])].map((r) => [r, r[0].toUpperCase() + r.slice(1)]))}
                  />
                  <Input label="Website or profile" placeholder="https://" value={p.url ?? ''} disabled={disabled} onChange={(e) => update(i, { url: e.target.value })} />
                  <Input label="Photo address" placeholder="https:// (optional)" value={p.img ?? ''} disabled={disabled} onChange={(e) => update(i, { img: e.target.value })} />
                </div>
                <div className="pt-6">
                  <Button
                    variant="ghost"
                    shape="square"
                    icon={<TrashIcon size={16} />}
                    aria-label={`Remove ${who}`}
                    title="Remove"
                    disabled={disabled}
                    onClick={() => onChange(value.filter((_, j) => j !== i))}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-sm text-kumo-subtle">Nobody added yet.</p>
      )}
      {!disabled && (
        <div>
          <Button variant="secondary" onClick={() => onChange([...value, { name: '', role: defaultRole }])}>
            {addLabel}
          </Button>
        </div>
      )}
    </div>
  );
}
