/** <podcast:soundbite> clips: start time, length and an optional title. */
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Plus, Trash } from '@phosphor-icons/react';
import type { Soundbite } from './types';

/** "1:02:03" / "62:03" / "3723" → seconds. */
export function parseClock(v: string): number | null {
  const t = v.trim();
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  const parts = t.split(':').map(Number);
  if (parts.some((p) => !Number.isFinite(p))) return null;
  return parts.reduce((a, p) => a * 60 + p, 0);
}

export function clock(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.round(s % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

export function SoundbitesEditor({ value, onChange, disabled }: { value: Soundbite[]; onChange: (v: Soundbite[]) => void; disabled?: boolean }) {
  const set = (i: number, patch: Partial<Soundbite>) => onChange(value.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  return (
    <div className="space-y-3">
      {value.map((s, i) => (
        <div key={i} className="grid grid-cols-2 gap-2 rounded-lg border border-kumo-line p-3 sm:grid-cols-[7rem_7rem_1fr_auto] sm:items-end">
          <Input
            label="Starts at"
            placeholder="12:30"
            defaultValue={clock(s.startTime)}
            disabled={disabled}
            onBlur={(e) => {
              const v = parseClock(e.target.value);
              if (v !== null) set(i, { startTime: v });
            }}
          />
          <Input
            label="Length (s)"
            type="number"
            min={1}
            value={String(s.duration)}
            disabled={disabled}
            onChange={(e) => set(i, { duration: Number(e.target.value) || 0 })}
          />
          <div className="col-span-2 sm:col-span-1">
            <Input label="Title" value={s.title ?? ''} disabled={disabled} onChange={(e) => set(i, { title: e.target.value })} />
          </div>
          <Button variant="ghost" shape="square" icon={Trash} aria-label="Remove clip" disabled={disabled} onClick={() => onChange(value.filter((_, j) => j !== i))} />
        </div>
      ))}
      <Button size="sm" variant="secondary" icon={Plus} disabled={disabled} onClick={() => onChange([...value, { startTime: 0, duration: 30 }])}>
        Add soundbite
      </Button>
    </div>
  );
}
