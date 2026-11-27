/** <podcast:soundbite> clips: start time, length and an optional title. */
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { TrashIcon } from '../../../components/icons';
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
  const cols = 'grid grid-cols-[6rem_5rem_minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[7rem_6rem_minmax(0,1fr)_auto] sm:gap-3';
  return (
    <div className="flex flex-col gap-4">
      {value.length > 0 ? (
        <div className="flex flex-col">
          <div className={`${cols} pb-2 text-sm font-medium text-kumo-default`} aria-hidden>
            <span>Starts at</span>
            <span>Seconds</span>
            <span>Title</span>
            <span className="w-9" />
          </div>
          <ul className="flex flex-col gap-2">
            {value.map((s, i) => (
              <li key={i} className={cols}>
                <Input
                  aria-label={`Soundbite ${i + 1} start time`}
                  placeholder="12:30"
                  defaultValue={clock(s.startTime)}
                  disabled={disabled}
                  className="tabular-nums"
                  onBlur={(e) => {
                    const v = parseClock(e.target.value);
                    if (v !== null) set(i, { startTime: v });
                  }}
                />
                <Input
                  aria-label={`Soundbite ${i + 1} length in seconds`}
                  type="number"
                  min={1}
                  value={String(s.duration)}
                  disabled={disabled}
                  className="tabular-nums"
                  onChange={(e) => set(i, { duration: Number(e.target.value) || 0 })}
                />
                <Input aria-label={`Soundbite ${i + 1} title`} placeholder="Optional" value={s.title ?? ''} disabled={disabled} onChange={(e) => set(i, { title: e.target.value })} />
                <Button
                  variant="ghost"
                  shape="square"
                  icon={<TrashIcon size={16} />}
                  aria-label={`Remove soundbite ${i + 1}`}
                  title="Remove"
                  disabled={disabled}
                  onClick={() => onChange(value.filter((_, j) => j !== i))}
                />
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-sm text-kumo-subtle">No soundbites yet.</p>
      )}
      {!disabled && (
        <div>
          <Button variant="secondary" onClick={() => onChange([...value, { startTime: 0, duration: 30 }])}>
            Add soundbite
          </Button>
        </div>
      )}
    </div>
  );
}
