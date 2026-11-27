import { useMemo } from 'react';
import { NativeSelect } from './ui';

const COMMON = ['Europe/London', 'Europe/Dublin', 'Europe/Paris', 'Europe/Berlin', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Australia/Sydney', 'UTC'];

/** IANA time zone picker (browser list, common zones first). */
export function TimezoneSelect({ value, onChange, id }: { value: string; onChange: (v: string) => void; id?: string }) {
  const zones = useMemo(() => {
    let all: string[] = [];
    try {
      all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
    } catch {
      all = [];
    }
    const rest = all.filter((z) => !COMMON.includes(z));
    return [...new Set([value, ...COMMON, ...rest])].filter(Boolean);
  }, [value]);
  return <NativeSelect id={id} label="Time zone" className="w-full" value={value} onChange={onChange} options={zones.map((z) => ({ value: z, label: z.replace(/_/g, ' ') }))} />;
}
