/**
 * World choropleth of downloads by country (Kumo ChoroplethMap). The map outline is Natural Earth
 * 1:110m (public domain), simplified and served as a hashed static asset, fetched on first use.
 */
import { useEffect, useState } from 'react';
import { ChoroplethMap, type MapGeoJson } from '@cloudflare/kumo/components/chart';
import worldUrl from './world-110m.json?url';
import { echarts } from './echarts';
import { sequentialBlues, useDarkMode } from './theme';
import type { WorldMapProps, WorldMapRow } from './types';

let worldPromise: Promise<MapGeoJson> | null = null;
function loadWorld(): Promise<MapGeoJson> {
  worldPromise ??= fetch(worldUrl).then((r) => {
    if (!r.ok) throw new Error(`Map outline failed to load (${r.status})`);
    return r.json() as Promise<MapGeoJson>;
  });
  worldPromise.catch(() => (worldPromise = null));
  return worldPromise;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export default function WorldMap({ rows, onSelect, height, ariaLabel = 'Downloads by country', valueLabel = 'downloads' }: WorldMapProps) {
  const dark = useDarkMode();
  const [geo, setGeo] = useState<MapGeoJson | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    loadWorld().then((g) => live && setGeo(g), (e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, []);

  if (error) return <p className="py-8 text-center text-sm text-kumo-subtle">{error}</p>;
  if (!geo) return <div className="aspect-[1.9] w-full animate-pulse rounded-lg bg-kumo-tint" aria-hidden="true" />;

  const data = rows.filter((r) => r.code && r.code !== '??');
  return (
    <div role="img" aria-label={ariaLabel} className={onSelect ? 'cursor-pointer' : undefined}>
      <ChoroplethMap<WorldMapRow>
        echarts={echarts}
        geoJson={geo}
        mapName="podkit-world-110m"
        data={data}
        name="code"
        value="value"
        nameProperty="iso"
        isDarkMode={dark}
        colorRange={sequentialBlues(dark)}
        height={height}
        zoom={1.15}
        tooltipFormatter={(r) => `<b>${esc(r.label)}</b><br/>${esc(r.value.toLocaleString('en-GB'))} ${esc(valueLabel)}`}
        onRegionClick={onSelect ? (r) => onSelect(r.code) : undefined}
      />
    </div>
  );
}
