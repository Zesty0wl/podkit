/** A ```chart block from a Zen response, drawn with Kumo's ECharts wrapper (lazy-loaded). */
import { useEffect, useMemo, useState } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { Chart, ChartPalette, type KumoChartOption } from '@cloudflare/kumo/components/chart';
import type { ChartSpec } from '../../../shared/zen-markdown';

echarts.use([BarChart, LineChart, GridComponent, LegendComponent, TooltipComponent, CanvasRenderer]);

function useDarkMode(): boolean {
  const read = () => document.documentElement.getAttribute('data-mode') === 'dark';
  const [dark, setDark] = useState(read);
  useEffect(() => {
    const obs = new MutationObserver(() => setDark(read()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
    return () => obs.disconnect();
  }, []);
  return dark;
}

export default function ZenChart({ spec }: { spec: ChartSpec }) {
  const dark = useDarkMode();
  const horizontal = spec.type === 'hbar';
  const height = horizontal ? Math.max(160, spec.labels.length * 30 + 70) : 280;

  const options = useMemo<KumoChartOption>(() => {
    const category = { type: 'category' as const, data: spec.labels, axisLabel: { hideOverlap: true, width: horizontal ? 180 : undefined, overflow: 'truncate' as const } };
    // The unit goes in the caption: an axis name gets clipped at the edge of a horizontal chart.
    const value = { type: 'value' as const };
    return {
      color: spec.series.map((_, i) => ChartPalette.categorical(i, dark)),
      grid: { left: 8, right: 16, top: spec.series.length > 1 ? 36 : 16, bottom: 8, outerBoundsMode: 'same', outerBoundsContain: 'axisLabel' },
      legend: spec.series.length > 1 ? { top: 0 } : undefined,
      tooltip: { trigger: 'axis', axisPointer: { type: spec.type === 'line' ? 'line' : 'shadow' } },
      xAxis: horizontal ? value : category,
      yAxis: horizontal ? { ...category, inverse: true } : value,
      series: spec.series.map((s) => ({
        name: s.name,
        type: spec.type === 'line' ? 'line' : 'bar',
        data: s.data,
        stack: spec.stacked && spec.type !== 'line' ? 'total' : undefined,
        smooth: spec.type === 'line' ? 0.2 : undefined,
        barMaxWidth: 36,
      })),
    } as KumoChartOption;
  }, [spec, dark, horizontal]);

  return (
    <figure className="my-8">
      {(spec.title || spec.unit) && (
        <figcaption className="mb-3 text-[15px] font-semibold text-kumo-strong">
          {spec.title}
          {spec.unit && <span className="font-normal text-kumo-subtle">{spec.title ? ` (${spec.unit})` : spec.unit}</span>}
        </figcaption>
      )}
      <Chart echarts={echarts as never} options={options} height={height} isDarkMode={dark} />
      {spec.note && <p className="mt-2 text-sm leading-snug text-kumo-subtle">{spec.note}</p>}
    </figure>
  );
}
