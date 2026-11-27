import { chartColors, useDarkMode } from './theme';

/**
 * Day-of-week x hour-of-day heatmap as a CSS grid (no chart library). Rows are days (Monday
 * first), columns hours 0-23. Cells have titles for hover and the grid has a text summary.
 */
export function HeatGrid({ days, grid, max, valueLabel = 'downloads' }: { days: string[]; grid: number[][]; max: number; valueLabel?: string }) {
  const dark = useDarkMode();
  const [r, g, b] = chartColors(dark).heat;
  const peak = (() => {
    let best = { d: 0, h: 0, v: -1 };
    grid.forEach((row, d) => row.forEach((v, h) => v > best.v && (best = { d, h, v })));
    return best;
  })();
  return (
    <figure className="w-full overflow-x-auto">
      <div className="grid min-w-[520px] gap-[3px]" style={{ gridTemplateColumns: `2.5rem repeat(24, minmax(0, 1fr))` }}>
        <span />
        {Array.from({ length: 24 }, (_, h) => (
          <span key={h} className="text-center text-[10px] tabular-nums text-kumo-subtle">
            {h % 3 === 0 ? String(h).padStart(2, '0') : ''}
          </span>
        ))}
        {grid.map((row, d) => (
          <div key={d} className="contents">
            <span className="pr-1 text-right text-xs leading-5 text-kumo-subtle">{days[d]}</span>
            {row.map((v, h) => {
              const t = max ? v / max : 0;
              return (
                <span
                  key={h}
                  className="h-5 rounded-[3px] ring-kumo-line"
                  style={{ background: v ? `rgba(${r},${g},${b},${0.12 + 0.88 * t})` : dark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.035)' }}
                  title={`${days[d]} ${String(h).padStart(2, '0')}:00 – ${v.toLocaleString('en-GB')} ${valueLabel}`}
                />
              );
            })}
          </div>
        ))}
      </div>
      <figcaption className="mt-2 text-xs text-kumo-subtle">
        {peak.v > 0 ? `Busiest: ${days[peak.d]} ${String(peak.h).padStart(2, '0')}:00 (${peak.v.toLocaleString('en-GB')} ${valueLabel}).` : 'No downloads in this period.'}
      </figcaption>
    </figure>
  );
}
