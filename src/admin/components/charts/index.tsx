/**
 * Shared stats visualisations. Heavy charts (ECharts) are lazy: import them from here and they
 * load in their own chunk while a same-size skeleton holds the space. Light components (KPIs,
 * bar lists, share bars, heat grid) are plain React and load with the page.
 */
import { lazy, Suspense } from 'react';
import type { SeriesChartProps, WorldMapProps } from './types';

const LazySeriesChart = lazy(() => import('./SeriesChart'));
const LazyWorldMap = lazy(() => import('./WorldMap'));

export function ChartSkeleton({ height = 260 }: { height?: number }) {
  return <div className="w-full animate-pulse rounded-lg bg-kumo-tint" style={{ height }} aria-hidden="true" />;
}

export function SeriesChart(props: SeriesChartProps) {
  return (
    <Suspense fallback={<ChartSkeleton height={props.height ?? 260} />}>
      <LazySeriesChart {...props} />
    </Suspense>
  );
}

export function WorldMap(props: WorldMapProps) {
  return (
    <Suspense fallback={<div className="aspect-[1.9] w-full animate-pulse rounded-lg bg-kumo-tint" aria-hidden="true" />}>
      <LazyWorldMap {...props} />
    </Suspense>
  );
}

export * from './types';
export * from './theme';
export * from './format';
export { Delta, Kpi } from './Kpi';
export { BarList, type BarListItem } from './BarList';
export { ShareBar, type ShareSegment } from './ShareBar';
export { HeatGrid } from './HeatGrid';
export { Legend, type LegendItem } from './Legend';
