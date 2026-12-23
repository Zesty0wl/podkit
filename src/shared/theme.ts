/**
 * Public website theme contract, shared by the Worker (rendering) and the admin console (editor).
 *
 * The public site is one design driven by tokens. A show's design is stored in `podcast.theme` as a
 * ThemeConfig: a preset id plus token overrides (and optional custom CSS). `resolveTheme()` turns
 * that into a complete, validated set of token values; `themeCss()` turns those into CSS custom
 * properties. Everything here is plain data and pure functions so the admin console can render a
 * generic editor (and a live preview) straight from it.
 *
 * Rules for this file: no imports from worker or admin code, no I/O.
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
  /** For 'number': unit shown next to the value (e.g. 'px'). */
  unit?: string;
  /** For 'text': show a multi-line text area. */
  multiline?: boolean;
  placeholder?: string;
  /** Only relevant when another token has one of these values (the editor may hide it otherwise). */
  showIf?: { key: string; values: string[] };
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
  /** Accepted for compatibility; merged over `tokens` (values are stringified). */
  options?: Record<string, unknown>;
  custom_css?: string;
}

/** A theme with every token present and validated. */
export interface ResolvedTheme {
  preset: string;
  tokens: Record<string, string>;
  custom_css: string;
}

// ---------------------------------------------------------------------------
// Fonts: a curated Google Fonts list (plus system stacks that need no download)
// ---------------------------------------------------------------------------

export interface FontDef {
  id: string;
  label: string;
  /** Google Fonts family name; absent for system stacks. */
  google?: string;
  /** Weights available on Google Fonts (only these are requested). */
  weights: number[];
  stack: string;
  kind: 'sans' | 'serif' | 'display' | 'mono';
}

const SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const SERIF = 'Georgia, "Times New Roman", serif';
const MONO = 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace';

export const THEME_FONTS: FontDef[] = [
  { id: 'system', label: 'System sans (no download)', weights: [400, 500, 600, 700, 800, 900], stack: SANS, kind: 'sans' },
  { id: 'system-serif', label: 'System serif (no download)', weights: [400, 700], stack: SERIF, kind: 'serif' },
  { id: 'system-mono', label: 'System mono (no download)', weights: [400, 700], stack: MONO, kind: 'mono' },
  { id: 'inter', label: 'Inter', google: 'Inter', weights: [400, 500, 600, 700, 800, 900], stack: `"Inter", ${SANS}`, kind: 'sans' },
  { id: 'dm-sans', label: 'DM Sans', google: 'DM Sans', weights: [400, 500, 600, 700, 800, 900], stack: `"DM Sans", ${SANS}`, kind: 'sans' },
  { id: 'manrope', label: 'Manrope', google: 'Manrope', weights: [400, 500, 600, 700, 800], stack: `"Manrope", ${SANS}`, kind: 'sans' },
  { id: 'work-sans', label: 'Work Sans', google: 'Work Sans', weights: [400, 500, 600, 700, 800, 900], stack: `"Work Sans", ${SANS}`, kind: 'sans' },
  { id: 'ibm-plex-sans', label: 'IBM Plex Sans', google: 'IBM Plex Sans', weights: [400, 500, 600, 700], stack: `"IBM Plex Sans", ${SANS}`, kind: 'sans' },
  { id: 'poppins', label: 'Poppins', google: 'Poppins', weights: [400, 500, 600, 700, 800, 900], stack: `"Poppins", ${SANS}`, kind: 'sans' },
  { id: 'space-grotesk', label: 'Space Grotesk', google: 'Space Grotesk', weights: [400, 500, 600, 700], stack: `"Space Grotesk", ${SANS}`, kind: 'sans' },
  { id: 'outfit', label: 'Outfit', google: 'Outfit', weights: [400, 500, 600, 700, 800, 900], stack: `"Outfit", ${SANS}`, kind: 'sans' },
  { id: 'playfair-display', label: 'Playfair Display', google: 'Playfair Display', weights: [400, 500, 600, 700, 800, 900], stack: `"Playfair Display", ${SERIF}`, kind: 'serif' },
  { id: 'fraunces', label: 'Fraunces', google: 'Fraunces', weights: [400, 500, 600, 700, 800, 900], stack: `"Fraunces", ${SERIF}`, kind: 'serif' },
  { id: 'source-serif-4', label: 'Source Serif 4', google: 'Source Serif 4', weights: [400, 500, 600, 700, 800, 900], stack: `"Source Serif 4", ${SERIF}`, kind: 'serif' },
  { id: 'lora', label: 'Lora', google: 'Lora', weights: [400, 500, 600, 700], stack: `"Lora", ${SERIF}`, kind: 'serif' },
  { id: 'libre-baskerville', label: 'Libre Baskerville', google: 'Libre Baskerville', weights: [400, 700], stack: `"Libre Baskerville", ${SERIF}`, kind: 'serif' },
  { id: 'instrument-serif', label: 'Instrument Serif', google: 'Instrument Serif', weights: [400], stack: `"Instrument Serif", ${SERIF}`, kind: 'serif' },
  { id: 'anton', label: 'Anton', google: 'Anton', weights: [400], stack: `"Anton", "Impact", ${SANS}`, kind: 'display' },
  { id: 'bebas-neue', label: 'Bebas Neue', google: 'Bebas Neue', weights: [400], stack: `"Bebas Neue", "Impact", ${SANS}`, kind: 'display' },
  { id: 'oswald', label: 'Oswald', google: 'Oswald', weights: [400, 500, 600, 700], stack: `"Oswald", ${SANS}`, kind: 'display' },
  { id: 'archivo-black', label: 'Archivo Black', google: 'Archivo Black', weights: [400], stack: `"Archivo Black", ${SANS}`, kind: 'display' },
  { id: 'jetbrains-mono', label: 'JetBrains Mono', google: 'JetBrains Mono', weights: [400, 500, 600, 700, 800], stack: `"JetBrains Mono", ${MONO}`, kind: 'mono' },
  { id: 'ibm-plex-mono', label: 'IBM Plex Mono', google: 'IBM Plex Mono', weights: [400, 500, 600, 700], stack: `"IBM Plex Mono", ${MONO}`, kind: 'mono' },
];

const FONT_OPTIONS = THEME_FONTS.map((f) => ({ value: f.id, label: f.label }));

export function findFont(id: string): FontDef {
  return THEME_FONTS.find((f) => f.id === id) ?? THEME_FONTS[0];
}

// ---------------------------------------------------------------------------
// Token definitions (drive the admin editor)
// ---------------------------------------------------------------------------

const bool = (key: string, label: string, group: string, description?: string): ThemeTokenDef => ({
  key, label, type: 'boolean', group, description,
});
const color = (key: string, label: string, group: string, description?: string): ThemeTokenDef => ({
  key, label, type: 'color', group, description,
});

export const THEME_TOKEN_GROUPS = ['Colours', 'Dark mode colours', 'Typography', 'Layout', 'Sections', 'Header and footer', 'Comments'] as const;

export const THEME_TOKENS: ThemeTokenDef[] = [
  // Colours
  {
    key: 'color_mode', label: 'Colour mode', type: 'select', group: 'Colours',
    description: 'Automatic follows the visitor’s device setting and uses the dark mode colours at night.',
    options: [
      { value: 'auto', label: 'Automatic (light and dark)' },
      { value: 'light', label: 'Always light' },
      { value: 'dark', label: 'Always dark' },
    ],
  },
  color('bg', 'Background', 'Colours'),
  color('surface', 'Panels and cards', 'Colours'),
  color('text', 'Text', 'Colours'),
  color('muted', 'Secondary text', 'Colours', 'Dates, durations and labels. Keep enough contrast with the background.'),
  color('border', 'Lines and borders', 'Colours'),
  color('accent', 'Accent', 'Colours', 'Buttons, links, the player and highlights.'),
  color('accent_text', 'Text on accent', 'Colours', 'Text and icons drawn on the accent colour.'),
  color('accent_2', 'Second accent', 'Colours', 'Used sparingly: rules under the header and episode badges.'),

  // Dark mode
  color('dark_bg', 'Background', 'Dark mode colours'),
  color('dark_surface', 'Panels and cards', 'Dark mode colours'),
  color('dark_text', 'Text', 'Dark mode colours'),
  color('dark_muted', 'Secondary text', 'Dark mode colours'),
  color('dark_border', 'Lines and borders', 'Dark mode colours'),
  color('dark_accent', 'Accent', 'Dark mode colours'),
  color('dark_accent_text', 'Text on accent', 'Dark mode colours'),

  // Typography
  { key: 'heading_font', label: 'Heading font', type: 'font', group: 'Typography', options: FONT_OPTIONS },
  { key: 'body_font', label: 'Body font', type: 'font', group: 'Typography', options: FONT_OPTIONS },
  {
    key: 'heading_weight', label: 'Heading weight', type: 'select', group: 'Typography',
    options: [
      { value: '400', label: 'Regular' }, { value: '500', label: 'Medium' }, { value: '600', label: 'Semibold' },
      { value: '700', label: 'Bold' }, { value: '800', label: 'Extra bold' }, { value: '900', label: 'Black' },
    ],
  },
  {
    key: 'heading_case', label: 'Heading case', type: 'select', group: 'Typography',
    options: [{ value: 'none', label: 'As written' }, { value: 'uppercase', label: 'Capitals' }],
  },
  {
    key: 'label_style', label: 'Labels', type: 'select', group: 'Typography',
    description: 'Small labels such as “Episode 12” and dates.',
    options: [{ value: 'caps', label: 'Spaced capitals' }, { value: 'plain', label: 'Plain' }],
  },
  { key: 'base_size', label: 'Text size', type: 'number', group: 'Typography', min: 15, max: 20, step: 1, unit: 'px' },

  // Layout
  { key: 'radius', label: 'Corner rounding', type: 'number', group: 'Layout', min: 0, max: 28, step: 1, unit: 'px' },
  {
    key: 'width', label: 'Page width', type: 'select', group: 'Layout',
    options: [{ value: 'narrow', label: 'Narrow' }, { value: 'normal', label: 'Normal' }, { value: 'wide', label: 'Wide' }],
  },
  {
    key: 'hero_style', label: 'Show introduction', type: 'select', group: 'Layout',
    options: [
      { value: 'split', label: 'Artwork beside the text' },
      { value: 'centered', label: 'Centred, artwork above' },
      { value: 'banner', label: 'Banner with blurred artwork' },
    ],
  },
  {
    key: 'list_style', label: 'Episode list', type: 'select', group: 'Layout',
    options: [
      { value: 'rows', label: 'Rows with artwork' },
      { value: 'cards', label: 'Grid of cards' },
      { value: 'compact', label: 'Compact list (no artwork)' },
    ],
  },
  {
    key: 'episode_order', label: 'Episode order', type: 'select', group: 'Layout',
    options: [
      { value: 'auto', label: 'Automatic (newest first; oldest first for serial shows)' },
      { value: 'newest', label: 'Newest first' },
      { value: 'oldest', label: 'Oldest first' },
    ],
  },
  { key: 'per_page', label: 'Episodes per page', type: 'number', group: 'Layout', min: 6, max: 100, step: 1 },
  {
    key: 'rule_style', label: 'Dividers', type: 'select', group: 'Layout',
    options: [
      { value: 'thin', label: 'Thin line' }, { value: 'double', label: 'Double line' },
      { value: 'thick', label: 'Thick accent bars' }, { value: 'none', label: 'None' },
    ],
  },
  {
    key: 'texture', label: 'Background texture', type: 'select', group: 'Layout',
    options: [{ value: 'none', label: 'None' }, { value: 'grain', label: 'Film grain' }, { value: 'halftone', label: 'Halftone dots' }],
  },
  {
    key: 'artwork_shadow', label: 'Artwork shadow', type: 'select', group: 'Layout',
    options: [{ value: 'none', label: 'None' }, { value: 'soft', label: 'Soft' }, { value: 'strong', label: 'Strong' }],
  },

  // Sections
  bool('show_latest', 'Feature the latest episode', 'Sections', 'A large card with a player at the top of the show page.'),
  bool('show_search', 'Episode search', 'Sections'),
  bool('show_hosts', 'Hosts', 'Sections', 'People listed in Show settings.'),
  bool('show_platforms', 'Listen on (podcast apps)', 'Sections', 'Links chosen on the Distribution page.'),
  bool('show_about', 'About the show', 'Sections', 'The full show description.'),
  bool('show_numbers', 'Episode numbers', 'Sections'),
  bool('show_downloads', 'Download counts and stats', 'Sections', 'Shows each episode’s downloads in the episode list and on the featured episode. The count opens a public stats page for that episode, for example for advertisers. YouTube views are included if YouTube is connected.'),
  {
    key: 'stats_contact', label: 'Sponsorship contact', type: 'text', group: 'Sections',
    description: 'Email address or web page for the “Work with us” button on the stats pages. Leave empty to use the email address in your feed.',
    placeholder: 'sponsors@example.com', showIf: { key: 'show_downloads', values: ['true'] },
  },
  bool('show_transcript', 'Transcripts', 'Sections'),
  bool('show_embed', 'Embed and share buttons', 'Sections'),
  bool('show_more', 'Previous and next episode links', 'Sections'),

  // Header and footer
  {
    key: 'header_style', label: 'Header', type: 'select', group: 'Header and footer',
    options: [
      { value: 'bar', label: 'Slim bar with artwork' },
      { value: 'masthead', label: 'Large centred masthead' },
      { value: 'none', label: 'None' },
    ],
  },
  { key: 'masthead_text', label: 'Masthead text', type: 'text', group: 'Header and footer', placeholder: 'The show title', showIf: { key: 'header_style', values: ['masthead', 'bar'] } },
  { key: 'home_url', label: 'Masthead link', type: 'text', group: 'Header and footer', description: 'Where the masthead links to. Leave empty for the show page.', placeholder: 'https://example.com/' },
  { key: 'tagline', label: 'Tagline', type: 'text', group: 'Header and footer', placeholder: 'A short line under or beside the masthead' },
  {
    key: 'nav_links', label: 'Navigation links', type: 'text', multiline: true, group: 'Header and footer',
    description: 'One link per line as “Label = https://…”. Use /podcast for the show page.',
    placeholder: 'Home = https://example.com/\nPodcast = /podcast',
  },
  { key: 'footer_text', label: 'Footer text', type: 'text', group: 'Header and footer', placeholder: 'Made in Britain.' },
  bool('mode_switch', 'Show a light/dark switch', 'Header and footer'),
  bool('show_powered_by', 'Show “Powered by PodKit”', 'Header and footer'),

  // Comments
  {
    key: 'comments_remark42_host', label: 'Remark42 server', type: 'text', group: 'Comments',
    description: 'Address of your Remark42 comment server. Leave empty to turn comments off.',
    placeholder: 'https://comments.example.com',
  },
  { key: 'comments_remark42_site_id', label: 'Remark42 site ID', type: 'text', group: 'Comments', placeholder: 'remark' },
];

const TOKEN_MAP = new Map(THEME_TOKENS.map((t) => [t.key, t]));

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

const DEFAULT_TOKENS: Record<string, string> = {
  color_mode: 'auto',
  bg: '#fbfaf8',
  surface: '#ffffff',
  text: '#16171a',
  muted: '#5e6169',
  border: '#e4e2dd',
  accent: '#4b4fd6',
  accent_text: '#ffffff',
  accent_2: '#f0a03c',
  dark_bg: '#101114',
  dark_surface: '#191a1f',
  dark_text: '#f1f0ed',
  dark_muted: '#a3a5ad',
  dark_border: '#2a2c33',
  dark_accent: '#9a9dff',
  dark_accent_text: '#111225',
  heading_font: 'inter',
  body_font: 'inter',
  heading_weight: '700',
  heading_case: 'none',
  label_style: 'caps',
  base_size: '17',
  radius: '12',
  width: 'normal',
  hero_style: 'split',
  list_style: 'rows',
  episode_order: 'auto',
  per_page: '20',
  rule_style: 'thin',
  texture: 'none',
  artwork_shadow: 'soft',
  show_latest: 'true',
  show_search: 'true',
  show_hosts: 'true',
  show_platforms: 'true',
  show_about: 'true',
  show_numbers: 'true',
  show_downloads: 'false',
  stats_contact: '',
  show_transcript: 'true',
  show_embed: 'true',
  show_more: 'true',
  header_style: 'bar',
  masthead_text: '',
  home_url: '',
  tagline: '',
  nav_links: '',
  footer_text: '',
  mode_switch: 'true',
  show_powered_by: 'true',
  comments_remark42_host: '',
  comments_remark42_site_id: '',
};

export const THEME_PRESETS: ThemePreset[] = [
  {
    id: 'default',
    name: 'PodKit',
    description: 'Clean and quiet. Light and dark, works for any show.',
    tokens: DEFAULT_TOKENS,
  },
  {
    id: 'riffology',
    name: 'Riffology',
    description: 'Dark editorial look of riffology.co: Playfair Display masthead, red accent, double rules.',
    tokens: {
      color_mode: 'dark',
      bg: '#f6f3ee', surface: '#ffffff', text: '#141416', muted: '#615c56', border: '#dcd6cd',
      accent: '#c62835', accent_text: '#ffffff', accent_2: '#c62835',
      dark_bg: '#0a0a0c', dark_surface: '#15151a', dark_text: '#f4f1ed', dark_muted: '#8b8680',
      dark_border: '#26262d', dark_accent: '#e63946', dark_accent_text: '#ffffff',
      heading_font: 'playfair-display', body_font: 'inter', heading_weight: '700',
      label_style: 'caps', base_size: '17', radius: '2', width: 'wide',
      hero_style: 'split', list_style: 'rows', rule_style: 'double', artwork_shadow: 'strong',
      header_style: 'masthead', show_latest: 'false',
    },
  },
  {
    id: 'sonicboom',
    name: 'Sonic Boom',
    description: 'Loud and punchy: Anton capitals, signal yellow on black, halftone texture.',
    tokens: {
      color_mode: 'dark',
      bg: '#f5f5f5', surface: '#ffffff', text: '#0c0c0c', muted: '#55575b', border: '#d8d8d8',
      accent: '#0c0c0c', accent_text: '#ffd200', accent_2: '#ff2d4d',
      dark_bg: '#0c0c0c', dark_surface: '#161616', dark_text: '#f5f5f5', dark_muted: '#a2a4a8',
      dark_border: '#2c2c2c', dark_accent: '#ffd200', dark_accent_text: '#0c0c0c',
      heading_font: 'anton', body_font: 'inter', heading_weight: '400', heading_case: 'uppercase',
      label_style: 'caps', radius: '0', width: 'normal',
      hero_style: 'split', list_style: 'cards', rule_style: 'thick', texture: 'halftone',
      artwork_shadow: 'none', header_style: 'none',
    },
  },
  {
    id: 'circularity',
    name: 'Circularity',
    description: 'Warm and friendly: Poppins and Inter, cream paper, Circularity green, generous rounding.',
    tokens: {
      color_mode: 'light',
      bg: '#f7f5ef', surface: '#ffffff', text: '#1b1e1c', muted: '#5d645f', border: '#e6e3db',
      accent: '#2f7d5b', accent_text: '#ffffff', accent_2: '#e0902f',
      dark_bg: '#141715', dark_surface: '#1d211f', dark_text: '#f1efe8', dark_muted: '#a9b0aa',
      dark_border: '#2d332f', dark_accent: '#6cc39b', dark_accent_text: '#0f1a14',
      heading_font: 'poppins', body_font: 'inter', heading_weight: '600',
      label_style: 'plain', radius: '18', width: 'normal',
      hero_style: 'centered', list_style: 'cards', rule_style: 'none', artwork_shadow: 'soft',
      header_style: 'bar',
    },
  },
  {
    id: 'editorial',
    name: 'Editorial',
    description: 'Magazine feel with a serif voice and warm paper tones. Replaces the old “Elegant” theme.',
    tokens: {
      color_mode: 'auto',
      bg: '#f8f4ec', surface: '#fffdf8', text: '#231f1a', muted: '#6b6258', border: '#e3dacb',
      accent: '#8c2f39', accent_text: '#ffffff', accent_2: '#b88a44',
      dark_bg: '#17140f', dark_surface: '#211d17', dark_text: '#f2ebdf', dark_muted: '#b3a897',
      dark_border: '#352f26', dark_accent: '#e48a93', dark_accent_text: '#22080c',
      heading_font: 'fraunces', body_font: 'source-serif-4', heading_weight: '600',
      label_style: 'caps', base_size: '18', radius: '4', width: 'narrow',
      hero_style: 'centered', list_style: 'rows', rule_style: 'double', header_style: 'masthead',
    },
  },
  {
    id: 'studio',
    name: 'Studio',
    description: 'Bright and modern with bold cards and vivid colour. Replaces the old “Modern” theme.',
    tokens: {
      color_mode: 'auto',
      bg: '#f6f6fb', surface: '#ffffff', text: '#14121f', muted: '#5c5a6e', border: '#e3e2ee',
      accent: '#6d3ef0', accent_text: '#ffffff', accent_2: '#ff6b57',
      dark_bg: '#0e0c17', dark_surface: '#18152a', dark_text: '#f0eefb', dark_muted: '#a6a2c0',
      dark_border: '#2a2640', dark_accent: '#a98bff', dark_accent_text: '#160b33',
      heading_font: 'space-grotesk', body_font: 'dm-sans', heading_weight: '700',
      label_style: 'plain', radius: '20', width: 'normal',
      hero_style: 'banner', list_style: 'cards', rule_style: 'none', artwork_shadow: 'strong',
    },
  },
  {
    id: 'terminal',
    name: 'Terminal',
    description: 'Monospaced, high contrast, phosphor green. Replaces the old “Terminal” theme.',
    tokens: {
      color_mode: 'dark',
      bg: '#f3f6f1', surface: '#ffffff', text: '#0d1a10', muted: '#4b5e4f', border: '#cfdccf',
      accent: '#0f7a36', accent_text: '#ffffff', accent_2: '#b58900',
      dark_bg: '#0a0f0b', dark_surface: '#0f1711', dark_text: '#c8f7d2', dark_muted: '#7fae8a',
      dark_border: '#1e3324', dark_accent: '#39ff88', dark_accent_text: '#04140a',
      heading_font: 'jetbrains-mono', body_font: 'jetbrains-mono', heading_weight: '700',
      label_style: 'plain', base_size: '16', radius: '0', width: 'normal',
      hero_style: 'split', list_style: 'compact', rule_style: 'thin', artwork_shadow: 'none',
    },
  },
];

export function getPreset(id: string | undefined): ThemePreset {
  return THEME_PRESETS.find((p) => p.id === id) ?? THEME_PRESETS[0];
}

// ---------------------------------------------------------------------------
// Legacy (Docker PodKit `website_theme`) mapping
// ---------------------------------------------------------------------------

/** Docker PodKit's `website_theme` value -> preset id. */
export const LEGACY_THEME_MAP: Record<string, string> = {
  classic: 'default',
  modern: 'studio',
  elegant: 'editorial',
  terminal: 'terminal',
  sonicboom: 'sonicboom',
  riffology: 'riffology',
};

/**
 * ThemeConfig for a show imported from Docker PodKit. Besides the preset, it reproduces content
 * the old templates hard-coded (the Riffology masthead, navigation, footer line and Remark42
 * comments), so the imported site looks and behaves as before.
 */
export function legacyThemeConfig(websiteTheme: string | null | undefined): ThemeConfig {
  const key = (websiteTheme || 'classic').trim().toLowerCase();
  const preset = LEGACY_THEME_MAP[key] ?? 'default';
  if (preset === 'riffology') {
    return {
      preset,
      tokens: {
        masthead_text: 'RIFFOLOGY',
        home_url: 'https://riffology.co/',
        tagline: 'Iconic rock albums, one by one.',
        nav_links: 'Home = https://riffology.co/\nStories = https://riffology.co/posts/\nAbout = https://riffology.co/about/\nPodcast = /podcast',
        footer_text: 'Made loud, in Britain.',
        show_powered_by: 'false',
        comments_remark42_host: 'https://comments.riffology.co',
        comments_remark42_site_id: 'riffology-podcast',
      },
    };
  }
  return { preset };
}

// ---------------------------------------------------------------------------
// Resolution and validation
// ---------------------------------------------------------------------------

const COLOR_RE = /^(#[0-9a-fA-F]{3,4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch)\([0-9a-zA-Z.,%\s/+-]{1,80}\))$/;

/** Validate one token value; returns null when invalid (the caller falls back to the preset). */
export function validateToken(key: string, value: unknown): string | null {
  const def = TOKEN_MAP.get(key);
  if (!def || value === undefined || value === null) return null;
  const v = typeof value === 'string' ? value.trim() : String(value);
  switch (def.type) {
    case 'color':
      return COLOR_RE.test(v) ? v : null;
    case 'font':
      return THEME_FONTS.some((f) => f.id === v) ? v : null;
    case 'select':
      return def.options?.some((o) => o.value === v) ? v : null;
    case 'boolean':
      if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return 'true';
      if (v === 'false' || v === '0' || v === 'no' || v === 'off' || v === '') return 'false';
      return null;
    case 'number': {
      const n = Number(v);
      if (!Number.isFinite(n) || v === '') return null;
      const clamped = Math.min(def.max ?? n, Math.max(def.min ?? n, n));
      return String(Math.round(clamped));
    }
    case 'text':
      // Plain text: rendered as escaped HTML text, never placed in CSS.
      return v.slice(0, def.multiline ? 2000 : 300);
  }
}

/** Resolve a stored ThemeConfig (preset + overrides) into complete, validated token values. */
export function resolveTheme(config: ThemeConfig | null | undefined): ResolvedTheme {
  const cfg = config && typeof config === 'object' ? config : {};
  const preset = getPreset(cfg.preset);
  const tokens: Record<string, string> = { ...DEFAULT_TOKENS };
  const layers: Record<string, unknown>[] = [preset.tokens];
  if (cfg.tokens && typeof cfg.tokens === 'object') layers.push(cfg.tokens);
  if (cfg.options && typeof cfg.options === 'object') layers.push(cfg.options);
  for (const layer of layers) {
    for (const [k, raw] of Object.entries(layer)) {
      const v = validateToken(k, raw);
      if (v !== null) tokens[k] = v;
    }
  }
  return { preset: preset.id, tokens, custom_css: sanitizeCustomCss(cfg.custom_css) };
}

/** Make admin-supplied CSS safe to place inside a <style> element. */
export function sanitizeCustomCss(css: unknown): string {
  if (typeof css !== 'string' || !css.trim()) return '';
  return css
    .slice(0, 50_000)
    .replace(/\u0000/g, '')
    // `<` has no place in CSS outside strings; escaping it closes every </style> and <!-- route.
    .replace(/</g, '\\3c ')
    .trim();
}

export function isOn(theme: ResolvedTheme, key: string): boolean {
  return theme.tokens[key] === 'true';
}

// ---------------------------------------------------------------------------
// CSS output
// ---------------------------------------------------------------------------

const WIDTHS: Record<string, string> = { narrow: '880px', normal: '1120px', wide: '1320px' };

function palette(t: Record<string, string>, dark: boolean): string {
  const p = dark ? 'dark_' : '';
  return [
    `--pk-bg:${t[p + 'bg']}`,
    `--pk-surface:${t[p + 'surface']}`,
    `--pk-text:${t[p + 'text']}`,
    `--pk-muted:${t[p + 'muted']}`,
    `--pk-border:${t[p + 'border']}`,
    `--pk-accent:${t[p + 'accent']}`,
    `--pk-accent-text:${t[p + 'accent_text']}`,
    `color-scheme:${dark ? 'dark' : 'light'}`,
  ].join(';');
}

/**
 * CSS custom properties for a resolved theme. The site stylesheet reads only these variables, so
 * this small block (inlined in every page) is all that differs between shows.
 */
export function themeCss(theme: ResolvedTheme): string {
  const t = theme.tokens;
  const heading = findFont(t.heading_font);
  const body = findFont(t.body_font);
  const shadow = { none: 'none', soft: '0 6px 24px rgb(0 0 0 / .12)', strong: '0 14px 40px rgb(0 0 0 / .38)' }[t.artwork_shadow] ?? 'none';
  const shared = [
    `--pk-accent-2:${t.accent_2}`,
    `--pk-font-heading:${heading.stack}`,
    `--pk-font-body:${body.stack}`,
    `--pk-heading-weight:${t.heading_weight}`,
    `--pk-heading-case:${t.heading_case === 'uppercase' ? 'uppercase' : 'none'}`,
    `--pk-heading-tracking:${t.heading_case === 'uppercase' ? '.02em' : heading.kind === 'serif' ? '-.01em' : '-.02em'}`,
    `--pk-label-case:${t.label_style === 'caps' ? 'uppercase' : 'none'}`,
    `--pk-label-tracking:${t.label_style === 'caps' ? '.14em' : '0'}`,
    `--pk-label-size:${t.label_style === 'caps' ? '.72rem' : '.85rem'}`,
    `--pk-base:${t.base_size}px`,
    `--pk-radius:${t.radius}px`,
    `--pk-radius-sm:${Math.min(Number(t.radius), 8)}px`,
    `--pk-max:${WIDTHS[t.width] ?? WIDTHS.normal}`,
    `--pk-art-shadow:${shadow}`,
  ].join(';');
  const light = palette(t, false);
  const dark = palette(t, true);
  // The theme's colour mode is the default. A visitor's choice (the header switch) sets data-mode on
  // <html> before first paint and wins; without JavaScript the default (or the device) applies.
  if (t.color_mode === 'light') return `:root{${shared};${light}}:root[data-mode=dark]{${dark}}`;
  if (t.color_mode === 'dark') return `:root{${shared};${dark}}:root[data-mode=light]{${light}}`;
  return `:root{${shared};${light}}:root[data-mode=dark]{${dark}}@media (prefers-color-scheme:dark){:root:not([data-mode]){${dark}}}`;
}

/** Google Fonts stylesheet URL for the theme's fonts, or null when only system fonts are used. */
export function googleFontsUrl(theme: ResolvedTheme): string | null {
  const wanted = new Map<string, Set<number>>();
  const add = (font: FontDef, weights: number[]) => {
    if (!font.google) return;
    const set = wanted.get(font.google) ?? new Set<number>();
    for (const w of weights) {
      // Use the closest weight the family actually has.
      const best = font.weights.reduce((a, b) => (Math.abs(b - w) < Math.abs(a - w) ? b : a));
      set.add(best);
    }
    wanted.set(font.google, set);
  };
  const heading = findFont(theme.tokens.heading_font);
  const body = findFont(theme.tokens.body_font);
  const hw = Number(theme.tokens.heading_weight) || 700;
  add(heading, theme.tokens.header_style === 'masthead' ? [hw, 900] : [hw]);
  add(body, [400, 600, 700]);
  if (!wanted.size) return null;
  const families = [...wanted.entries()].map(([name, ws]) => {
    const list = [...ws].sort((a, b) => a - b);
    const fam = name.replace(/ /g, '+');
    const only400 = list.length === 1 && list[0] === 400;
    return `family=${fam}${only400 ? '' : ':wght@' + list.join(';')}`;
  });
  return `https://fonts.googleapis.com/css2?${families.join('&')}&display=swap`;
}

/** Parse the `nav_links` token ("Label = URL" per line). Only http(s) and site-relative URLs survive. */
export function parseNavLinks(value: string): { label: string; href: string }[] {
  const out: { label: string; href: string }[] = [];
  for (const line of (value || '').split(/\r?\n|\s\|\s/)) {
    const m = /^\s*(.+?)\s*=\s*(\S+)\s*$/.exec(line);
    if (!m) continue;
    const href = m[2];
    if (!/^(https?:\/\/|\/(?!\/))/i.test(href)) continue;
    out.push({ label: m[1].slice(0, 60), href });
    if (out.length >= 8) break;
  }
  return out;
}
