/**
 * Category-axis chart (bars and/or lines) on Kumo's ECharts wrapper: daily downloads with a
 * rolling average, stacked platforms, launch curves with an interquartile band, hourly profiles.
 * Click anywhere in a column to get its index. Lazy-loaded via ./index.ts.
 */
import { useEffect, useMemo, useRef } from 'react';
import { Chart } from '@cloudflare/kumo/components/chart';
import { echarts } from './echarts';
import { chartColors, useDarkMode } from './theme';
import type { SeriesChartProps } from './types';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const fmt = (v: number | null | undefined) => (v === null || v === undefined || Number.isNaN(v) ? '–' : (Math.round(v * 10) / 10).toLocaleString('en-GB'));

export default function SeriesChart({
  labels,
  series,
  band,
  markers = [],
  height = 260,
  xLabel,
  xInterval,
  tooltipTitle,
  tooltipFoot,
  valueFormat = fmt,
  onClick,
  ariaLabel,
  yMin,
}: SeriesChartProps) {
  const dark = useDarkMode();
  const c = chartColors(dark);
  const ref = useRef<echarts.ECharts | null>(null);
  const clickRef = useRef(onClick);
  clickRef.current = onClick;

  const options = useMemo(() => {
    const out: Record<string, unknown>[] = [];
    if (band) {
      const lower = band.lower.map((v, i) => (v === null || band.upper[i] === null ? null : v));
      const diff = band.upper.map((v, i) => (v === null || band.lower[i] === null ? null : (v as number) - (band.lower[i] as number)));
      out.push({ name: `${band.name} (lower)`, type: 'line', data: lower, stack: '__band', symbol: 'none', lineStyle: { opacity: 0 }, silent: true, tooltip: { show: false } });
      out.push({ name: band.name, type: 'line', data: diff, stack: '__band', symbol: 'none', lineStyle: { opacity: 0 }, areaStyle: { color: band.color ?? c.band }, silent: true, tooltip: { show: false } });
    }
    series.forEach((s, i) => {
      out.push({
        name: s.name,
        type: s.type,
        data: s.data,
        stack: s.stack,
        connectNulls: false,
        symbol: 'none',
        smooth: s.smooth ?? false,
        barMaxWidth: 28,
        itemStyle: { color: s.color, borderRadius: s.type === 'bar' && !s.stack ? [2, 2, 0, 0] : 0 },
        lineStyle: s.type === 'line' ? { color: s.color, width: s.width ?? 2, type: s.dashed ? 'dashed' : 'solid' } : undefined,
        areaStyle: s.area ? { color: s.color, opacity: 0.12 } : undefined,
        emphasis: { disabled: true },
        z: s.type === 'line' ? 3 : 2,
        markLine:
          i === 0 && markers.length
            ? {
                symbol: 'none',
                silent: true,
                animation: false,
                lineStyle: { color: c.marker, type: 'dashed', width: 1, opacity: 0.55 },
                label: { show: false },
                data: markers.map((m) => ({ xAxis: m.index, name: m.label })),
              }
            : undefined,
      });
    });
    const realSeries = band ? 2 : 0;
    return {
      backgroundColor: 'transparent',
      animationDuration: 300,
      grid: { left: 8, right: 12, top: 12, bottom: 4, outerBoundsMode: 'same', outerBoundsContain: 'axisLabel' },
      aria: { enabled: true, label: { description: ariaLabel } },
      xAxis: {
        type: 'category',
        data: labels,
        boundaryGap: series.some((s) => s.type === 'bar'),
        axisTick: { show: false },
        axisLine: { lineStyle: { color: c.grid } },
        axisLabel: { color: c.text, fontSize: 11, hideOverlap: true, interval: xInterval ?? 'auto', formatter: (v: string, i: number) => (xLabel ? xLabel(v, i) : v) },
      },
      yAxis: {
        type: 'value',
        min: yMin,
        minInterval: 1,
        splitNumber: 4,
        axisLabel: { color: c.text, fontSize: 11, formatter: (v: number) => (v >= 1000 ? `${Math.round(v / 100) / 10}k` : String(v)) },
        splitLine: { lineStyle: { color: c.grid } },
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: series.some((s) => s.type === 'bar') ? 'shadow' : 'line', shadowStyle: { color: dark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.04)' } },
        backgroundColor: dark ? '#1f2023' : '#ffffff',
        borderColor: dark ? '#3a3b40' : '#e5e7eb',
        textStyle: { color: dark ? '#e5e7eb' : '#1f2937', fontSize: 12 },
        extraCssText: 'border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,0.12);',
        formatter: (params: { dataIndex: number; seriesIndex: number; seriesName: string; value: number | null; color: string }[]) => {
          const list = Array.isArray(params) ? params : [params];
          const i = list[0]?.dataIndex ?? 0;
          const title = tooltipTitle ? tooltipTitle(i) : labels[i];
          const rows = list
            .filter((p) => p.seriesIndex >= realSeries)
            .map((p) => {
              const s = series[p.seriesIndex - realSeries];
              return `<div style="display:flex;gap:8px;align-items:center;justify-content:space-between"><span style="display:flex;gap:6px;align-items:center"><span style="width:8px;height:8px;border-radius:${s?.type === 'line' ? '1px' : '2px'};background:${esc(s?.color)}"></span>${esc(p.seriesName)}</span><b style="font-variant-numeric:tabular-nums">${esc(valueFormat(p.value))}</b></div>`;
            })
            .join('');
          const foot = tooltipFoot ? tooltipFoot(i) : [];
          const markerTitles = markers.filter((m) => m.index === i).map((m) => `Released: ${m.label}`);
          const feet = [...markerTitles, ...foot].map((f) => `<div style="margin-top:4px;opacity:0.75">${esc(f)}</div>`).join('');
          return `<div style="min-width:160px"><div style="font-weight:600;margin-bottom:4px">${esc(title)}</div>${rows}${feet}</div>`;
        },
      },
      series: out,
    };
  }, [labels, series, band, markers, dark, c, xLabel, xInterval, tooltipTitle, tooltipFoot, valueFormat, ariaLabel, yMin]);

  // Click anywhere inside the plot area (not just on a bar) to select that column.
  useEffect(() => {
    const chart = ref.current;
    if (!chart) return;
    const zr = chart.getZr();
    const handler = (e: { offsetX: number; offsetY: number }) => {
      if (!clickRef.current) return;
      const p = [e.offsetX, e.offsetY];
      if (!chart.containPixel('grid', p)) return;
      const [x] = chart.convertFromPixel({ xAxisIndex: 0, yAxisIndex: 0 }, p) as number[];
      const i = Math.round(x);
      if (i >= 0 && i < labels.length) clickRef.current(i);
    };
    zr.on('click', handler);
    zr.setCursorStyle?.(onClick ? 'pointer' : 'default');
    return () => {
      zr.off('click', handler);
    };
  }, [labels.length, dark, onClick]);

  return (
    <div role="img" aria-label={ariaLabel} className={onClick ? 'cursor-pointer' : undefined}>
      <Chart ref={ref} echarts={echarts} options={options as never} height={height} isDarkMode={dark} optionUpdateBehavior={{ notMerge: true }} />
    </div>
  );
}
