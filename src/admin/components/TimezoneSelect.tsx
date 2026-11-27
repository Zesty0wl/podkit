import { useMemo } from 'react';
import { Combobox } from '@cloudflare/kumo/components/combobox';

const COMMON = ['Europe/London', 'Europe/Dublin', 'Europe/Paris', 'Europe/Berlin', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Australia/Sydney', 'UTC'];

interface Zone {
  value: string;
  label: string;
  offset: string;
}

/** "GMT+1" for a zone right now (empty if the browser can't tell). */
function offsetOf(zone: string): string {
  try {
    const part = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'shortOffset' }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName');
    return part?.value ?? '';
  } catch {
    return '';
  }
}

/** Searchable IANA time zone picker (browser list, common zones first, current UTC offset alongside). */
export function TimezoneSelect({ value, onChange, id, label = 'Time zone' }: { value: string; onChange: (v: string) => void; id?: string; label?: string }) {
  const zones = useMemo<Zone[]>(() => {
    let all: string[] = [];
    try {
      all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
    } catch {
      all = [];
    }
    const rest = all.filter((z) => !COMMON.includes(z));
    return [...new Set([value, ...COMMON, ...rest])].filter(Boolean).map((z) => ({ value: z, label: z.replace(/_/g, ' '), offset: offsetOf(z) }));
  }, [value]);
  const selected = zones.find((z) => z.value === value) ?? null;
  return (
    <Combobox<Zone>
      items={zones}
      value={selected ?? undefined}
      isItemEqualToValue={(a, b) => a.value === b.value}
      onValueChange={(z) => {
        const next = z as Zone | null;
        if (next?.value) onChange(next.value);
      }}
    >
      <Combobox.TriggerValue id={id} aria-label={label} className="w-full" placeholder="Choose a time zone" />
      <Combobox.Content>
        <Combobox.Input placeholder="Search time zones" />
        <Combobox.Empty>No time zone matches.</Combobox.Empty>
        <Combobox.List>
          {(z: Zone) => (
            <Combobox.Item key={z.value} value={z}>
              <span className="flex w-full items-baseline justify-between gap-4">
                <span>{z.label}</span>
                <span className="text-xs text-kumo-subtle tabular-nums">{z.offset}</span>
              </span>
            </Combobox.Item>
          )}
        </Combobox.List>
      </Combobox.Content>
    </Combobox>
  );
}
