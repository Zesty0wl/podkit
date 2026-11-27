/** Prop types for the lazily loaded chart components (kept separate so pages can import them cheaply). */

export interface SeriesDef {
  name: string;
  type: 'bar' | 'line';
  data: (number | null)[];
  color: string;
  /** Series with the same stack id are stacked. */
  stack?: string;
  dashed?: boolean;
  /** Fill under a line. */
  area?: boolean;
  width?: number;
  smooth?: boolean;
}

export interface BandDef {
  name: string;
  lower: (number | null)[];
  upper: (number | null)[];
  color?: string;
}

export interface MarkerDef {
  /** Category index. */
  index: number;
  label: string;
}

export interface SeriesChartProps {
  labels: string[];
  series: SeriesDef[];
  /** Shaded range drawn behind the series (e.g. the middle half of recent launches). */
  band?: BandDef;
  /** Vertical dashed lines (e.g. episode releases). */
  markers?: MarkerDef[];
  height?: number;
  /** Axis label for category `label` at index `i` ('' hides it). */
  xLabel?: (label: string, i: number) => string;
  xInterval?: number | 'auto';
  tooltipTitle?: (i: number) => string;
  /** Extra lines under the tooltip rows. */
  tooltipFoot?: (i: number) => string[];
  valueFormat?: (v: number | null | undefined) => string;
  /** Called with the column index when the plot is clicked. */
  onClick?: (i: number) => void;
  /** Screen-reader description (required: charts are images). */
  ariaLabel: string;
  yMin?: number;
}

export interface WorldMapRow {
  /** ISO 3166-1 alpha-2 code. */
  code: string;
  label: string;
  value: number;
}

export interface WorldMapProps {
  rows: WorldMapRow[];
  onSelect?: (code: string) => void;
  /** Fixed height in px; default sizes by aspect ratio. */
  height?: number;
  ariaLabel?: string;
  valueLabel?: string;
}
