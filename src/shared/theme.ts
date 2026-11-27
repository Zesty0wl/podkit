/**
 * Public website theme contract, shared by the Worker (rendering) and the admin console (editor).
 * The site module owns this file and fills in the presets and tokens.
 */

export type ThemeTokenType = 'color' | 'font' | 'select' | 'number' | 'text' | 'boolean';

export interface ThemeTokenDef {
  key: string;            // e.g. 'accent'
  label: string;          // e.g. 'Accent colour'
  type: ThemeTokenType;
  group: string;          // e.g. 'Colours', 'Typography', 'Layout'
  description?: string;
  options?: { value: string; label: string }[]; // for 'select' / 'font'
  min?: number;
  max?: number;
  step?: number;
}

export interface ThemePreset {
  id: string;             // e.g. 'default', 'riffology'
  name: string;
  description: string;
  /** Token values; anything not set falls back to the 'default' preset. */
  tokens: Record<string, string>;
}

/** Stored in podcast.theme */
export interface ThemeConfig {
  preset?: string;
  tokens?: Record<string, string>;   // overrides on top of the preset
  custom_css?: string;
}

export const THEME_TOKENS: ThemeTokenDef[] = [];
export const THEME_PRESETS: ThemePreset[] = [];
