/** Explorer filters: period, custom dates, source, granularity, episode and dimension chips. */
import { useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Popover } from '@cloudflare/kumo/components/popover';
import { DatePicker, type DateRange } from '@cloudflare/kumo/components/date-picker';
import { ChevronLeftIcon } from '@primer/octicons-react';
import { ChevronRightIcon, XIcon } from '../../../components/icons';
import { NativeSelect } from '../../../components/ui';
import { day } from '../../../components/charts';
import { Segmented, type StatsParams } from './common';

const RANGES = [
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
  { value: '365d', label: '12 months' },
  { value: 'all', label: 'All' },
];

const GRANULARITIES = [
  { value: '', label: 'Automatic' },
  { value: 'hour', label: 'By hour' },
  { value: 'day', label: 'By day' },
  { value: 'week', label: 'By week' },
  { value: 'month', label: 'By month' },
];

const SOURCES = [
  { value: '', label: 'All sources' },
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
  const anyFilter =
    chips.length || (!lockedEpisode && params.episode) || (params.source && params.source !== 'all') || params.granularity || custom || (params.range && params.range !== (lockedEpisode ? 'all' : '30d'));
  const atEnd = !effective || (!!today && effective.end >= today);

  return (
    <div className="z-20 -mx-4 mb-6 border-b lg:sticky lg:top-0 border-kumo-line bg-kumo-recessed/85 px-4 py-3 backdrop-blur-md sm:-mx-8 sm:px-8">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Segmented label="Period" value={custom ? '' : params.range} options={RANGES} onChange={(v) => set({ range: v, start: '', end: '' })} />
        <div className="flex items-center gap-1">
          <Button variant="ghost" shape="square" icon={<ChevronLeftIcon size={16} />} aria-label="Previous period" title="Previous period" onClick={() => shift(-1)} disabled={!effective} />
          <Popover.Root open={open} onOpenChange={setOpen}>
            <Popover.Trigger
              render={
                <Button variant="secondary" className="tabular-nums" aria-label="Choose dates">
                  {effective ? (effective.start === effective.end ? day(effective.start, true) : `${day(effective.start, true)} – ${day(effective.end, true)}`) : 'Dates'}
                </Button>
              }
            />
            <Popover.Portal>
              <Popover.Positioner>
                <Popover.Popup className="rounded-xl bg-kumo-base p-3 shadow-lg ring ring-kumo-line">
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
                  <p className="px-2 pt-1 text-sm text-kumo-subtle">Pick the first and last day. Days are in the show's timezone.</p>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
          <Button variant="ghost" shape="square" icon={<ChevronRightIcon size={16} />} aria-label="Next period" title="Next period" onClick={() => shift(1)} disabled={atEnd} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect label="Source" value={params.source === 'all' ? '' : params.source} onChange={(v) => set({ source: v })} options={SOURCES} />
          <NativeSelect label="Group by" value={params.granularity} onChange={(v) => set({ granularity: v })} options={GRANULARITIES} />
          {!lockedEpisode && (
            <NativeSelect
              label="Episode"
              value={params.episode}
              onChange={(v) => set({ episode: v })}
              className="max-w-[14rem]"
              options={[{ value: '', label: 'All episodes' }, ...episodes.map((e) => ({ value: String(e.id), label: e.title }))]}
            />
          )}
          {anyFilter ? (
            <Button variant="ghost" onClick={() => set({ range: '', start: '', end: '', granularity: '', source: '', platform: '', country: '', device: '', episode: '' })}>
              Reset
            </Button>
          ) : null}
        </div>
      </div>
      {chips.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-sm text-kumo-subtle">Showing only</span>
          {chips.map((c) => (
            <button
              key={`${c.key}:${c.value}`}
              type="button"
              onClick={() => removeChip(c.key, c.value)}
              className="inline-flex h-7 items-center gap-1.5 rounded-full bg-kumo-base pr-2 pl-3 text-sm text-kumo-default ring ring-kumo-line transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
              aria-label={`Remove filter: ${c.label}`}
              title="Remove filter"
            >
              {c.label}
              <XIcon size={12} className="text-kumo-subtle" aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
