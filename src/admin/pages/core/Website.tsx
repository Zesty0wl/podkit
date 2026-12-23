/**
 * Website: theme editor generated from THEME_TOKENS / THEME_PRESETS beside a live preview of the
 * public site (theme CSS injected into a same-origin iframe as you edit), plus web analytics.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Select } from '@cloudflare/kumo/components/select';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { ChevronRightIcon, LinkExternalIcon, SyncIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { setSearchParams, useSearchParams } from '../../lib/router';
import {
  googleFontsUrl,
  resolveTheme,
  themeCss,
  THEME_PRESETS,
  THEME_TOKEN_GROUPS,
  THEME_TOKENS,
  type ThemeConfig,
  type ThemeTokenDef,
} from '../../../shared/theme';
import type { WebsiteAnalytics } from '../../../shared/website-settings';
import { useConfirm } from '../../components/ConfirmDialog';
import { notify } from '../../components/toast';
import { ErrorState, Loading, PageHeader, SaveBar } from '../../components/ui';
import { SettingsGroup, SettingsPage, SettingsSwitchRow } from './settings-ui';

interface Resp {
  theme: ThemeConfig;
  analytics: WebsiteAnalytics;
  public_url: string;
}

interface Draft {
  preset: string;
  tokens: Record<string, string>;
  custom_css: string;
}

function toDraft(t: ThemeConfig): Draft {
  const tokens: Record<string, string> = {};
  for (const layer of [t.options, t.tokens]) {
    if (layer && typeof layer === 'object') for (const [k, v] of Object.entries(layer)) tokens[k] = String(v);
  }
  return { preset: t.preset || 'default', tokens, custom_css: t.custom_css ?? '' };
}

/** Sets a CSS property from JS (the console avoids inline style attributes). */
const paint = (prop: string, value: string | undefined) => (el: HTMLElement | null) => {
  if (el && value) el.style.setProperty(prop, value);
};

// ---------------------------------------------------------------------------
// Which tokens the preview can show before saving
// ---------------------------------------------------------------------------

/** Some other valid value for a token, to test whether it changes the theme CSS. */
function otherValue(def: ThemeTokenDef, current: string): string {
  switch (def.type) {
    case 'color':
      return current.toLowerCase() === '#010203' ? '#030201' : '#010203';
    case 'select':
    case 'font':
      return def.options?.find((o) => o.value !== current)?.value ?? current;
    case 'number':
      return String(Number(current) === def.min ? def.max : def.min);
    case 'boolean':
      return current === 'true' ? 'false' : 'true';
    default:
      return `${current}x`;
  }
}

/**
 * Tokens that only change CSS custom properties can be previewed live (the CSS is injected into
 * the frame); the rest change the server-rendered markup and show after saving. Worked out from the
 * theme contract itself, so new tokens are handled without changes here.
 */
function liveTokens(): Set<string> {
  const base = resolveTheme({ preset: 'default' });
  const css = themeCss(base);
  const live = new Set<string>();
  for (const def of THEME_TOKENS) {
    const alt = otherValue(def, base.tokens[def.key] ?? '');
    if (themeCss(resolveTheme({ preset: 'default', tokens: { [def.key]: alt } })) !== css) live.add(def.key);
  }
  return live;
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

function ColourSwatch({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const valid = /^#[0-9a-f]{6}$/i.test(value);
  return (
    <label className="relative block size-8 shrink-0 cursor-pointer rounded-lg ring ring-kumo-line focus-within:ring-2 focus-within:ring-kumo-focus" title={`${label}: ${value}`}>
      <span className="absolute inset-0.5 rounded-md" ref={paint('background', valid ? value : undefined)} aria-hidden />
      <input type="color" aria-label={label} value={valid ? value : '#000000'} onChange={(e) => onChange(e.target.value)} className="absolute inset-0 size-full cursor-pointer opacity-0" />
    </label>
  );
}

/** "#4B4FD6" text field that only commits valid hex colours. */
function HexInput({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <Input
      aria-label={`${label} hex value`}
      className="w-24 font-mono uppercase"
      value={text}
      spellCheck={false}
      onChange={(e) => {
        const v = e.target.value.trim();
        setText(v);
        const hex = v.startsWith('#') ? v : `#${v}`;
        if (/^#[0-9a-f]{6}$/i.test(hex)) onChange(hex.toLowerCase());
      }}
      onBlur={() => setText(value)}
    />
  );
}

function ResetLink({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={`Reset ${label}`} className="text-sm text-kumo-link hover:underline focus-visible:underline focus-visible:outline-none">
      Reset
    </button>
  );
}

/** Label column used by every token row: name, optional help, and a Reset link when overridden. */
function TokenLabel({ def, htmlFor, overridden, onReset, afterSave }: { def: ThemeTokenDef; htmlFor?: string; overridden: boolean; onReset: () => void; afterSave?: boolean }) {
  const Tag = htmlFor ? 'label' : 'span';
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <Tag htmlFor={htmlFor} className="text-base font-medium text-kumo-strong">
          {def.label}
        </Tag>
        {overridden && <ResetLink onClick={onReset} label={def.label} />}
      </div>
      {def.description && <p className="mt-0.5 text-sm text-kumo-subtle">{def.description}</p>}
      {afterSave && <p className="mt-0.5 text-xs text-kumo-subtle">Shows in the preview after saving</p>}
    </div>
  );
}

function TokenRow({
  def,
  value,
  overridden,
  onChange,
  onReset,
  afterSave,
}: {
  def: ThemeTokenDef;
  value: string;
  overridden: boolean;
  onChange: (v: string) => void;
  onReset: () => void;
  afterSave: boolean;
}) {
  const id = `tok-${def.key}`;
  const label = <TokenLabel def={def} htmlFor={def.type === 'select' || def.type === 'font' ? undefined : id} overridden={overridden} onReset={onReset} afterSave={afterSave} />;
  switch (def.type) {
    case 'boolean':
      return (
        <div className="flex items-center justify-between gap-4 px-4 py-3">
          {label}
          {/* shrink-0: a long description must not squash the switch. */}
          <div className="shrink-0">
            <Switch id={id} checked={value === 'true'} onCheckedChange={(v: boolean) => onChange(v ? 'true' : 'false')} aria-label={def.label} />
          </div>
        </div>
      );
    case 'color':
      return (
        <div className="flex items-center justify-between gap-4 px-4 py-3">
          {label}
          <div className="flex items-center gap-2">
            <ColourSwatch label={def.label} value={value} onChange={onChange} />
            <HexInput label={def.label} value={value} onChange={onChange} />
          </div>
        </div>
      );
    case 'select':
    case 'font':
      return (
        <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          {label}
          <Select
            aria-label={def.label}
            className="w-full shrink-0 sm:w-52"
            value={value}
            onValueChange={(v) => v != null && onChange(String(v))}
            items={Object.fromEntries((def.options ?? []).map((o) => [o.value, o.label]))}
          />
        </div>
      );
    case 'number':
      return (
        <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          {label}
          <div className="flex w-full shrink-0 items-center gap-3 sm:w-52">
            <input
              id={id}
              type="range"
              min={def.min}
              max={def.max}
              step={def.step ?? 1}
              value={Number(value) || 0}
              onChange={(e) => onChange(e.target.value)}
              className="h-5 min-w-0 flex-1 cursor-pointer accent-kumo-brand"
            />
            <span className="w-12 text-right text-sm text-kumo-default tabular-nums">
              {value}
              {def.unit ? <span className="text-kumo-subtle"> {def.unit}</span> : null}
            </span>
          </div>
        </div>
      );
    default:
      return (
        <div className="flex flex-col gap-2 px-4 py-3">
          {label}
          {def.multiline ? (
            <textarea
              id={id}
              rows={4}
              value={value}
              placeholder={def.placeholder}
              spellCheck={false}
              onChange={(e) => onChange(e.target.value)}
              className="block w-full rounded-lg bg-kumo-control px-3 py-2 font-mono text-sm text-kumo-default ring ring-kumo-line placeholder:text-kumo-placeholder focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
            />
          ) : (
            <Input id={id} className="w-full" value={value} placeholder={def.placeholder} onChange={(e) => onChange(e.target.value)} />
          )}
        </div>
      );
  }
}

/**
 * Light and dark colour pairs side by side ("bg" + "dark_bg"), so one row edits both modes.
 */
function ColourPairRow({
  light,
  dark,
  tokens,
  draft,
  onChange,
  onReset,
}: {
  light: ThemeTokenDef;
  dark: ThemeTokenDef | null;
  tokens: Record<string, string>;
  draft: Record<string, string>;
  onChange: (k: string, v: string) => void;
  onReset: (k: string) => void;
}) {
  const overridden = light.key in draft || (!!dark && dark.key in draft);
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <TokenLabel
        def={light}
        overridden={overridden}
        onReset={() => {
          onReset(light.key);
          if (dark) onReset(dark.key);
        }}
      />
      <div className="grid shrink-0 grid-cols-2 gap-3">
        <div className="flex justify-center">
          <ColourSwatch label={`${light.label}, light mode`} value={tokens[light.key] ?? ''} onChange={(v) => onChange(light.key, v)} />
        </div>
        <div className="flex justify-center">
          {dark ? (
            <ColourSwatch label={`${light.label}, dark mode`} value={tokens[dark.key] ?? ''} onChange={(v) => onChange(dark.key, v)} />
          ) : (
            <span className="flex size-8 items-center justify-center text-sm text-kumo-subtle" title="Used in both modes">
              –
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function Disclosure({ title, meta, defaultOpen, children }: { title: string; meta?: ReactNode; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(!!defaultOpen);
  const id = `grp-${title.replace(/\W+/g, '-').toLowerCase()}`;
  return (
    <section className="rounded-xl bg-kumo-base ring ring-kumo-line">
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className="flex w-full items-center gap-2 rounded-xl px-4 py-3.5 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-kumo-focus"
        >
          <ChevronRightIcon size={16} className={`shrink-0 text-kumo-subtle transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden />
          <span className="flex-1 text-base font-medium text-kumo-strong">{title}</span>
          {meta && <span className="text-sm text-kumo-subtle">{meta}</span>}
        </button>
      </h3>
      {open && (
        <div id={id} className="divide-y divide-kumo-line border-t border-kumo-line">
          {children}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

const DESKTOP_WIDTH = 1280;
const PHONE_WIDTH = 390;

/** Same-origin iframe of the public site with the draft theme's CSS injected, scaled to fit. */
function Preview({ draft, publicUrl }: { draft: Draft; publicUrl: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [path, setPath] = useState('/');
  const [device, setDevice] = useState<'desktop' | 'phone'>('desktop');
  const [mode, setMode] = useState<'light' | 'dark'>(() => (document.documentElement.getAttribute('data-mode') === 'dark' ? 'dark' : 'light'));
  const [blocked, setBlocked] = useState(false);
  const [nonce, setNonce] = useState(0);
  const resolved = useMemo(() => resolveTheme({ preset: draft.preset, tokens: draft.tokens, custom_css: draft.custom_css }), [draft]);
  const css = useMemo(() => themeCss(resolved) + (resolved.custom_css ? `\n${resolved.custom_css}` : ''), [resolved]);
  const fonts = useMemo(() => googleFontsUrl(resolved), [resolved]);

  const inject = () => {
    try {
      const doc = frame.current?.contentDocument;
      if (!doc || !doc.body || !doc.body.childElementCount) {
        setBlocked(true);
        return;
      }
      setBlocked(false);
      // Show the chosen mode without touching the visitor's saved preference in the frame.
      doc.documentElement.setAttribute('data-mode', mode);
      let style = doc.getElementById('pk-admin-preview') as HTMLStyleElement | null;
      if (!style) {
        style = doc.createElement('style');
        style.id = 'pk-admin-preview';
        doc.head.appendChild(style);
      }
      style.textContent = css;
      let link = doc.getElementById('pk-admin-preview-fonts') as HTMLLinkElement | null;
      if (fonts) {
        if (!link) {
          link = doc.createElement('link');
          link.id = 'pk-admin-preview-fonts';
          link.rel = 'stylesheet';
          doc.head.appendChild(link);
        }
        if (link.href !== fonts) link.href = fonts;
      }
    } catch {
      setBlocked(true);
    }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(inject, [css, fonts, mode]);

  // Render the page at a real desktop or phone width and scale it down to fit the pane.
  useEffect(() => {
    const el = box.current;
    const f = frame.current;
    if (!el || !f) return;
    const fit = () => {
      const w = device === 'desktop' ? DESKTOP_WIDTH : PHONE_WIDTH;
      const avail = el.clientWidth - (device === 'phone' ? 32 : 0);
      const scale = Math.min(1, avail / w);
      f.style.width = `${w}px`;
      f.style.height = `${(el.clientHeight - (device === 'phone' ? 32 : 0)) / scale}px`;
      f.style.transform = `scale(${scale})`;
      f.style.left = device === 'phone' ? `${Math.max(16, (el.clientWidth - w * scale) / 2)}px` : '0px';
      f.style.top = device === 'phone' ? '16px' : '0px';
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [device, nonce, path, blocked]);

  return (
    <div className="flex h-full min-h-[28rem] flex-col overflow-hidden rounded-xl bg-kumo-base ring ring-kumo-line">
      <div className="flex flex-wrap items-center gap-2 border-b border-kumo-line px-3 py-2">
        <Tabs
          variant="segmented"
          value={path}
          onValueChange={setPath}
          tabs={[
            { value: '/', label: 'Home' },
            { value: '/podcast', label: 'Show page' },
          ]}
        />
        <div className="ml-auto flex items-center gap-2">
          <Tabs
            variant="segmented"
            value={device}
            onValueChange={(v) => setDevice(v as 'desktop' | 'phone')}
            tabs={[
              { value: 'desktop', label: 'Desktop' },
              { value: 'phone', label: 'Phone' },
            ]}
          />
          <Tabs
            variant="segmented"
            value={mode}
            onValueChange={(v) => setMode(v as 'light' | 'dark')}
            tabs={[
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' },
            ]}
          />
          <Button variant="ghost" shape="square" icon={<SyncIcon size={16} />} aria-label="Reload preview" title="Reload preview" onClick={() => setNonce((n) => n + 1)} />
        </div>
      </div>
      <div ref={box} className={`relative min-h-0 flex-1 overflow-hidden ${device === 'phone' ? 'bg-kumo-recessed' : ''}`}>
        {blocked && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-kumo-base p-8 text-center">
            <p className="max-w-sm text-base text-kumo-subtle">
              The preview can't be shown here: the site is on another address or doesn't allow framing.{' '}
              <a href={`${publicUrl}${path === '/' ? '' : path}`} target="_blank" rel="noreferrer" className="text-kumo-link hover:underline">
                Open the site in a new tab
              </a>
              .
            </p>
          </div>
        )}
        <iframe
          key={`${path}-${nonce}`}
          ref={frame}
          title="Website preview"
          src={path}
          onLoad={inject}
          className={`absolute origin-top-left border-0 bg-white ${device === 'phone' ? 'rounded-2xl shadow-lg ring ring-kumo-line' : ''}`}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Preset tiles
// ---------------------------------------------------------------------------

function PresetTile({ preset, active, onPick }: { preset: (typeof THEME_PRESETS)[number]; active: boolean; onPick: () => void }) {
  const t = resolveTheme({ preset: preset.id }).tokens;
  const half = (bg: string, surface: string, text: string, muted: string, accent: string) => (
    <div className="flex flex-1 items-center gap-2 p-2.5" ref={paint('background', bg)}>
      <span className="size-7 shrink-0 rounded-md" ref={paint('background', accent)} />
      <span className="flex min-w-0 flex-1 flex-col gap-1.5 rounded-md p-1.5" ref={paint('background', surface)}>
        <span className="h-1.5 w-4/5 rounded-full" ref={paint('background', text)} />
        <span className="h-1.5 w-1/2 rounded-full" ref={paint('background', muted)} />
      </span>
    </div>
  );
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      onClick={onPick}
      className={`flex min-w-0 flex-col gap-3 rounded-lg p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-focus ${
        active ? 'bg-kumo-base ring-2 ring-kumo-brand' : 'bg-kumo-base ring ring-kumo-line hover:bg-kumo-tint'
      }`}
    >
      <div className="flex overflow-hidden rounded-md ring ring-kumo-line" aria-hidden>
        {half(t.bg, t.surface, t.text, t.muted, t.accent)}
        {half(t.dark_bg, t.dark_surface, t.dark_text, t.dark_muted, t.dark_accent)}
      </div>
      <span className="flex flex-col gap-0.5">
        <span className="font-medium text-kumo-strong">{preset.name}</span>
        <span className="line-clamp-2 text-sm text-kumo-subtle">{preset.description}</span>
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function Website() {
  const { data, error, loading, reload, setData } = useApi<Resp>('/api/podcast/website');
  const sp = useSearchParams();
  const view = sp.get('view') === 'analytics' ? 'analytics' : 'appearance';
  const [draft, setDraft] = useState<Draft | null>(null);
  const [analytics, setAnalytics] = useState<WebsiteAnalytics | null>(null);
  const [saving, setSaving] = useState(false);
  const [previewKey, setPreviewKey] = useState(0);
  const [confirmEl, confirm] = useConfirm();
  const live = useMemo(liveTokens, []);

  useEffect(() => {
    if (data) {
      setDraft(toDraft(data.theme));
      setAnalytics(data.analytics);
    }
  }, [data]);

  const original = useMemo(() => (data ? toDraft(data.theme) : null), [data]);
  const resolved = useMemo(() => (draft ? resolveTheme({ preset: draft.preset, tokens: draft.tokens }) : null), [draft]);
  const presetTokens = useMemo(() => (draft ? resolveTheme({ preset: draft.preset }).tokens : {}), [draft]);
  const dirty = !!data && (JSON.stringify(draft) !== JSON.stringify(original) || JSON.stringify(analytics) !== JSON.stringify(data.analytics));

  if (error) return <ErrorState error={error} retry={reload} />;
  if (!data || !draft || !analytics || !resolved) return loading ? <Loading /> : null;

  const setToken = (k: string, v: string) => {
    const tokens = { ...draft.tokens };
    if (v === presetTokens[k]) delete tokens[k];
    else tokens[k] = v;
    setDraft({ ...draft, tokens });
  };
  const resetToken = (k: string) =>
    setDraft((d) => {
      if (!d) return d;
      const tokens = { ...d.tokens };
      delete tokens[k];
      return { ...d, tokens };
    });
  const choosePreset = async (id: string) => {
    if (id === draft.preset) return;
    const n = Object.keys(draft.tokens).length;
    if (n) {
      const keep = await confirm({
        title: 'Keep your adjustments?',
        description: `You have ${n} custom setting${n === 1 ? '' : 's'} on top of the current style. Keep them with the new style, or start clean.`,
        confirmLabel: 'Keep them',
        cancelLabel: 'Start clean',
      });
      setDraft({ ...draft, preset: id, tokens: keep ? draft.tokens : {} });
    } else setDraft({ ...draft, preset: id });
  };
  const setA = <K extends keyof WebsiteAnalytics>(k: K, v: WebsiteAnalytics[K]) => setAnalytics({ ...analytics, [k]: v });

  const save = async () => {
    setSaving(true);
    try {
      const r = await api.put<Pick<Resp, 'theme' | 'analytics'>>('/api/podcast/website', {
        theme: { preset: draft.preset, tokens: draft.tokens, custom_css: draft.custom_css },
        analytics,
      });
      setData({ ...data, ...r });
      setPreviewKey((k) => k + 1);
      notify.success('Website saved');
    } catch (e) {
      notify.error(e, 'Not saved');
    } finally {
      setSaving(false);
    }
  };

  const visible = (def: ThemeTokenDef) => !def.showIf || def.showIf.values.includes(resolved.tokens[def.showIf.key]);
  const byKey = new Map(THEME_TOKENS.map((d) => [d.key, d]));
  // Dark colours that pair with a light one are edited on the light colour's row.
  const paired = new Set(THEME_TOKENS.filter((d) => d.type === 'color' && byKey.get(`dark_${d.key}`)?.type === 'color').map((d) => `dark_${d.key}`));

  const header = (
    <PageHeader
      title="Website"
      description="The public site at your show's address: its look, layout and visitor analytics."
      actions={
        <>
          <Tabs
            variant="segmented"
            value={view}
            onValueChange={(v) => setSearchParams({ view: v === 'analytics' ? 'analytics' : null })}
            tabs={[
              { value: 'appearance', label: 'Appearance' },
              { value: 'analytics', label: 'Analytics' },
            ]}
          />
          <a
            href={data.public_url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-base text-kumo-link hover:bg-kumo-tint focus-visible:outline-2 focus-visible:outline-kumo-focus"
          >
            Open site <LinkExternalIcon size={16} aria-hidden />
          </a>
        </>
      }
    />
  );

  const saveBar = (
    <SaveBar dirty={dirty}>
      <Button
        variant="secondary"
        disabled={!dirty || saving}
        onClick={() => {
          setDraft(original);
          setAnalytics(data.analytics);
        }}
      >
        Discard changes
      </Button>
      <Button variant="primary" loading={saving} disabled={!dirty} onClick={save}>
        Save changes
      </Button>
    </SaveBar>
  );

  if (view === 'analytics') {
    return (
      <SettingsPage header={header}>
        <SettingsGroup
          title="Visitor analytics"
          description="Count visits to the website. Podcast downloads are counted separately, on the Analytics page."
          footer="When Quick Web Analytics and Plausible are both on, Quick Web Analytics is used."
        >
          <SettingsSwitchRow label="Quick Web Analytics" help="Privacy-friendly analytics you host yourself." checked={analytics.qwa_enabled} onChange={(v) => setA('qwa_enabled', v)}>
            <div className="grid gap-3 sm:grid-cols-2">
              <Input label="Site" placeholder="example.com" value={analytics.qwa_site} onChange={(e) => setA('qwa_site', e.target.value)} />
              <Input
                label="Script URL"
                placeholder="https://analytics.example.com/t.js"
                required
                value={analytics.qwa_script_url}
                onChange={(e) => setA('qwa_script_url', e.target.value)}
                description="The tracker script of your QWA instance."
              />
            </div>
          </SettingsSwitchRow>
          <SettingsSwitchRow label="Plausible" checked={analytics.plausible_enabled} onChange={(v) => setA('plausible_enabled', v)}>
            <div className="grid gap-3 sm:grid-cols-2">
              <Input label="Domain" placeholder="example.com" value={analytics.plausible_domain} onChange={(e) => setA('plausible_domain', e.target.value)} />
              <Input label="Script URL" placeholder="https://plausible.io/js/script.js" value={analytics.plausible_script_url} onChange={(e) => setA('plausible_script_url', e.target.value)} />
            </div>
          </SettingsSwitchRow>
          <SettingsSwitchRow label="Google Analytics" checked={analytics.ga_enabled} onChange={(v) => setA('ga_enabled', v)}>
            <Input label="Measurement ID" className="sm:w-64" placeholder="G-XXXXXXXXXX" value={analytics.ga_measurement_id} onChange={(e) => setA('ga_measurement_id', e.target.value)} />
          </SettingsSwitchRow>
        </SettingsGroup>
        {saveBar}
      </SettingsPage>
    );
  }

  return (
    <div>
      {confirmEl}
      {header}
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,24rem)_minmax(0,1fr)] 2xl:grid-cols-[minmax(0,28rem)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-6">
          <section aria-labelledby="web-style" className="flex flex-col gap-3">
            <div>
              <h2 id="web-style" className="text-lg font-semibold text-kumo-strong">
                Style
              </h2>
              <p className="mt-0.5 text-sm text-kumo-subtle">Start from a style, then fine-tune it below.</p>
            </div>
            <div role="radiogroup" aria-label="Style" className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {THEME_PRESETS.map((p) => (
                <PresetTile key={p.id} preset={p} active={p.id === draft.preset} onPick={() => void choosePreset(p.id)} />
              ))}
            </div>
          </section>

          <section aria-labelledby="web-adjust" className="flex flex-col gap-3">
            <div className="flex items-baseline justify-between gap-3">
              <h2 id="web-adjust" className="text-lg font-semibold text-kumo-strong">
                Adjustments
              </h2>
              {Object.keys(draft.tokens).length > 0 && (
                <button type="button" className="text-sm text-kumo-link hover:underline" onClick={() => setDraft({ ...draft, tokens: {} })}>
                  Reset all
                </button>
              )}
            </div>
            {THEME_TOKEN_GROUPS.map((group) => {
              const defs = THEME_TOKENS.filter((d) => d.group === group && visible(d) && !paired.has(d.key));
              if (!defs.length) return null;
              const groupKeys = THEME_TOKENS.filter((d) => d.group === group || (paired.has(d.key) && defs.some((x) => `dark_${x.key}` === d.key))).map((d) => d.key);
              const changed = groupKeys.filter((k) => k in draft.tokens).length;
              const hasPairs = defs.some((d) => paired.has(`dark_${d.key}`));
              const allAfterSave = defs.every((d) => !live.has(d.key));
              return (
                <Disclosure key={group} title={group} defaultOpen={group === 'Colours'} meta={[changed ? `${changed} changed` : '', allAfterSave ? 'previews after saving' : ''].filter(Boolean).join(' · ').replace(/^./, (c) => c.toUpperCase()) || undefined}>
                  {hasPairs && (
                    <div className="flex justify-end px-4 py-2">
                      <div className="grid grid-cols-2 gap-3 text-xs text-kumo-subtle">
                        <span className="w-8 text-center">Light</span>
                        <span className="w-8 text-center">Dark</span>
                      </div>
                    </div>
                  )}
                  {defs.map((def) => {
                    const dark = byKey.get(`dark_${def.key}`);
                    if (hasPairs && def.type === 'color') {
                      return (
                        <ColourPairRow
                          key={def.key}
                          light={def}
                          dark={dark && paired.has(dark.key) ? dark : null}
                          tokens={resolved.tokens}
                          draft={draft.tokens}
                          onChange={setToken}
                          onReset={resetToken}
                        />
                      );
                    }
                    return (
                      <TokenRow
                        key={def.key}
                        def={def}
                        value={resolved.tokens[def.key] ?? ''}
                        overridden={def.key in draft.tokens}
                        onChange={(v) => setToken(def.key, v)}
                        onReset={() => resetToken(def.key)}
                        afterSave={!allAfterSave && !live.has(def.key)}
                      />
                    );
                  })}
                </Disclosure>
              );
            })}
            <Disclosure title="Custom CSS" meta={draft.custom_css.trim() ? 'In use' : undefined}>
              <div className="flex flex-col gap-2 px-4 py-3">
                <p className="text-sm text-kumo-subtle">Added after the theme, for anything the settings above don't cover. HTML tags aren't allowed.</p>
                <textarea
                  aria-label="Custom CSS"
                  rows={8}
                  spellCheck={false}
                  value={draft.custom_css}
                  onChange={(e) => setDraft({ ...draft, custom_css: e.target.value })}
                  placeholder=".episode-title { letter-spacing: 0; }"
                  className="block w-full rounded-lg bg-kumo-control px-3 py-2 font-mono text-sm text-kumo-default ring ring-kumo-line placeholder:text-kumo-placeholder focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
                />
              </div>
            </Disclosure>
          </section>
        </div>

        <div className="lg:sticky lg:top-6 lg:h-[calc(100dvh-12.5rem)]">
          <Preview key={previewKey} draft={draft} publicUrl={data.public_url} />
        </div>
      </div>
      {saveBar}
    </div>
  );
}
