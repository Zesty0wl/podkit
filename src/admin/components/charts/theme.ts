/**
 * Chart colours and dark-mode tracking shared by every chart (light and dark, from Kumo's chart
 * palette so charts match the rest of the console). Platforms keep a fixed colour slot: colour
 * follows the platform, never its rank.
 */
import { useEffect, useState } from 'react';

function readDark(): boolean {
  return typeof document !== 'undefined' && document.documentElement.getAttribute('data-mode') === 'dark';
}

/** True while the console is in dark mode (data-mode="dark" on <html>); updates live. */
export function useDarkMode(): boolean {
  const [dark, setDark] = useState(readDark);
  useEffect(() => {
    const obs = new MutationObserver(() => setDark(readDark()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
    return () => obs.disconnect();
  }, []);
  return dark;
}

// Kumo categorical chart palette (ChartPalette.categorical), copied so lightweight components
// (bar lists, share bars, heatmaps) don't have to load the chart bundle.
const CATEGORICAL_LIGHT = ['#086FFF', '#CF7EE9', '#50C3B6', '#F5B647', '#E8649D', '#8D58EE'];
const CATEGORICAL_DARK = ['#4290F0', '#CF7EE9', '#50C3B6', '#F5B647', '#E8649D', '#8D58EE'];

export const PLATFORM_SLOTS = ['iheart', 'youtube', 'spotify', 'web', 'apple', 'overcast'] as const;

export function categorical(i: number, dark = false): string {
  const p = dark ? CATEGORICAL_DARK : CATEGORICAL_LIGHT;
  return p[((i % p.length) + p.length) % p.length];
}

/** Colour for a platform slot (1-6); slot 0 ("Other") is neutral grey. */
export function slotColor(slot: number, dark = false): string {
  if (!slot) return dark ? '#6B7280' : '#9CA3AF';
  return categorical(slot - 1, dark);
}

export function platformColor(key: string, dark = false): string {
  const i = (PLATFORM_SLOTS as readonly string[]).indexOf(key);
  return slotColor(i + 1, dark);
}

/** Accent (this period / this episode), comparison (previous / typical) and chart chrome. */
export function chartColors(dark = false) {
  return {
    accent: dark ? '#4290F0' : '#086FFF',
    accentSoft: dark ? 'rgba(66,144,240,0.35)' : 'rgba(8,111,255,0.22)',
    compare: dark ? '#9CA3AF' : '#6B7280',
    band: dark ? 'rgba(156,163,175,0.18)' : 'rgba(107,114,128,0.14)',
    marker: dark ? '#E5E7EB' : '#2B2C31',
    text: dark ? '#9CA3AF' : '#6B7280',
    grid: dark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)',
    good: dark ? '#4ADE80' : '#00A63E',
    bad: dark ? '#F87171' : '#DC2626',
    heat: dark ? [66, 144, 240] : [8, 111, 255],
  };
}

/** Sequential blues for choropleths (light to dark). */
export function sequentialBlues(dark = false): string[] {
  return dark ? ['#0A3A7A', '#0E58B4', '#2C68BE', '#4290F0', '#8EBCF6'] : ['#E1EAF4', '#B9D6FF', '#79AEF4', '#2C68BE', '#0A3A7A'];
}
