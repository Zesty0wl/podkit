/** Explorer filters: period, custom dates, granularity, source, episode and dimension chips. */
import { useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Popover } from '@cloudflare/kumo/components/popover';
import { DatePicker, type DateRange } from '@cloudflare/kumo/components/date-picker';
import { CalendarBlank, CaretLeft, CaretRight, X } from '@phosphor-icons/react';
import { NativeSelect } from '../../../components/ui';
import { day } from '../../../components/charts';
import { Segmented, type StatsParams } from './common';

const RANGES = [
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: '90d', label: '90d' },
  { value: '365d', label: '12m' },
  { value: 'all', label: 'All' },
];

const GRANULARITIES = [
  { value: '', label: 'Auto' },
  { value: 'hour', label: 'Hour' },
  { value: 'day', label: 'Day' },
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
];

const SOURCES = [
  { value: 'all', label: 'All' },
  { value: 'podcast', label: 'Podcast apps' },
  { value: 'youtube', label: 'YouTube' },
];

export function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function addDays(dayStr: string, n: number): string {
  const [y, m, d] = dayStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function localDate(dayStr: string): Date {
  const [y, m, d] = dayStr.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export interface ChipLabels {
  platform: (key: string) => string;
  country: (key: string) => string;
  device: (key: string) => string;
}

export function FilterBar({
  params,
  set,
  effective,
  episodes,
  lockedEpisode,
  today,
  chipLabels,
}: {
  params: StatsParams;
  set: (p: Partial<StatsParams>) => void;
  /** The resolved period from the last response. */
  effective?: { start: string; end: string; days: number };
  episodes: { id: number; title: string }[];
  lockedEpisode?: boolean;
  today?: string;
  chipLabels: ChipLabels;
}) {
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState<DateRange | undefined>();
  const custom = !!params.start;
  const shift = (dir: -1 | 1) => {
    if (!effective) return;
    const start = addDays(effective.start, dir * effective.days);
    const end = addDays(effective.end, dir * effective.days);
    if (today && start > today) return;
    set({ start, end: today && end > today ? today : end, range: '' });
  };
  const chips: { key: keyof StatsParams; value: string; label: string }[] = [];
  for (const v of params.platform.split(',').filter(Boolean)) chips.push({ key: 'platform', value: v, label: chipLabels.platform(v) });
  for (const v of params.country.split(',').filter(Boolean)) chips.push({ key: 'country', value: v, label: chipLabels.country(v) });
  for (const v of params.device.split(',').filter(Boolean)) chips.push({ key: 'device', value: v, label: chipLabels.device(v) });
  const removeChip = (key: keyof StatsParams, value: string) => set({ [key]: params[key].split(',').filter((x) => x && x !== value).join(',') });
  const anyFilter = chips.length || (!lockedEpisode && params.episode) || (params.source && params.source !== 'all') || params.granularity || custom || (params.range && params.range !== (lockedEpisode ? 'all' : '30d'));

  return (
    <div className="sticky top-0 z-20 -mx-4 mb-4 border-b border-kumo-line bg-kumo-canvas/90 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented label="Period" value={custom ? '' : params.range} options={RANGES} onChange={(v) => set({ range: v, start: '', end: '' })} />
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" shape="square" icon={<CaretLeft />} aria-label="Previous period" onClick={() => shift(-1)} disabled={!effective} />
          <Popover.Root open={open} onOpenChange={setOpen}>
            <Popover.Trigger
              render={
                <Button size="sm" variant={custom ? 'primary' : 'secondary'} icon={<CalendarBlank />}>
                  {effective ? `${day(effective.start, true)} – ${day(effective.end, true)}` : 'Dates'}
                </Button>
              }
            />
            <Popover.Portal>
              <Popover.Positioner>
                <Popover.Popup className="rounded-xl border border-kumo-line bg-kumo-base p-2 shadow-lg">
                  <DatePicker
                    mode="range"
                    numberOfMonths={typeof window !== 'undefined' && window.innerWidth < 640 ? 1 : 2}
                    selected={range ?? (effective ? { from: localDate(effective.start), to: localDate(effective.end) } : undefined)}
                    defaultMonth={effective ? localDate(effective.start) : undefined}
                    disabled={today ? { after: localDate(today) } : undefined}
                    onChange={(r: DateRange | undefined) => {
                      setRange(r);
                      if (r?.from && r.to) {
                        set({ start: isoDay(r.from), end: isoDay(r.to), range: '' });
                        setOpen(false);
                        setRange(undefined);
                      }
                    }}
                  />
                  <p className="px-2 pb-1 text-xs text-kumo-subtle">Pick the first and last day. Days are in the show's timezone.</p>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
          <Button size="sm" variant="ghost" shape="square" icon={<CaretRight />} aria-label="Next period" onClick={() => shift(1)} disabled={!effective || (!!today && effective.end >= today)} />
        </div>
        <Segmented label="Granularity" value={params.granularity} options={GRANULARITIES} onChange={(v) => set({ granularity: v })} />
        <Segmented label="Source" value={params.source || 'all'} options={SOURCES} onChange={(v) => set({ source: v === 'all' ? '' : v })} />
        {!lockedEpisode && (
          <NativeSelect
            label="Episode"
            value={params.episode}
            onChange={(v) => set({ episode: v })}
            className="max-w-[16rem]"
            options={[{ value: '', label: 'All episodes' }, ...episodes.map((e) => ({ value: String(e.id), label: e.title }))]}
          />
        )}
        {anyFilter ? (
          <Button size="sm" variant="ghost" onClick={() => set({ range: '', start: '', end: '', granularity: '', source: '', platform: '', country: '', device: '', episode: '' })}>
            Reset
          </Button>
        ) : null}
      </div>
      {chips.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-kumo-subtle">Filtered to</span>
          {chips.map((c) => (
            <button
              key={`${c.key}:${c.value}`}
              type="button"
              onClick={() => removeChip(c.key, c.value)}
              className="inline-flex items-center gap-1 rounded-full border border-kumo-line bg-kumo-base px-2 py-0.5 text-xs text-kumo-default hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
              aria-label={`Remove filter ${c.label}`}
            >
              {c.label}
              <X size={12} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
