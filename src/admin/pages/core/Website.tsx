/**
 * Website: theme editor generated from THEME_TOKENS / THEME_PRESETS, live preview of the public
 * site (theme CSS injected into a same-origin iframe as you edit), and web analytics.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { ArrowClockwise, ArrowCounterClockwise, ArrowSquareOut, Check } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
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
import { ErrorState, FieldGrid, Loading, NativeSelect, PageHeader, SaveBar, Section } from '../../components/ui';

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

function TokenControl({ def, value, overridden, onChange, onReset }: { def: ThemeTokenDef; value: string; overridden: boolean; onChange: (v: string) => void; onReset: () => void }) {
  const id = `tok-${def.key}`;
  const reset = overridden && (
    <button type="button" onClick={onReset} className="ml-2 inline-flex items-center gap-0.5 text-xs font-normal text-kumo-link hover:underline">
      <ArrowCounterClockwise size={12} aria-hidden /> Reset
    </button>
  );
  const label = (
    <label htmlFor={id} className="mb-1.5 flex items-center text-sm font-medium text-kumo-default">
      {def.label}
      {def.unit ? <span className="ml-1 font-normal text-kumo-subtle">({def.unit})</span> : null}
      {reset}
    </label>
  );
  const help = def.description && <p className="mt-1 text-xs text-kumo-subtle">{def.description}</p>;
  switch (def.type) {
    case 'boolean':
      return (
        <div>
          <div className="flex items-center">
            <Switch label={def.label} checked={value === 'true'} onCheckedChange={(v: boolean) => onChange(v ? 'true' : 'false')} />
            {reset}
          </div>
          {help}
        </div>
      );
    case 'color':
      return (
        <div>
          {label}
          <div className="flex items-center gap-2">
            <input
              id={id}
              type="color"
              value={/^#[0-9a-f]{6}$/i.test(value) ? value : '#000000'}
              onChange={(e) => onChange(e.target.value)}
              className="h-9 w-12 shrink-0 cursor-pointer rounded-md border border-kumo-line bg-kumo-base p-0.5"
            />
            <Input aria-label={`${def.label} hex value`} size="sm" value={value} onChange={(e) => onChange(e.target.value)} className="font-mono" />
          </div>
          {help}
        </div>
      );
    case 'select':
    case 'font':
      return (
        <div>
          {label}
          <NativeSelect id={id} label={def.label} className="w-full" value={value} onChange={onChange} options={def.options ?? []} />
          {help}
        </div>
      );
    case 'number':
      return (
        <div>
          {label}
          <div className="flex items-center gap-3">
            <input
              id={id}
              type="range"
              min={def.min}
              max={def.max}
              step={def.step ?? 1}
              value={Number(value) || 0}
              onChange={(e) => onChange(e.target.value)}
              className="min-w-0 flex-1 accent-current"
            />
            <span className="w-12 text-right text-sm tabular-nums text-kumo-subtle">{value}</span>
          </div>
          {help}
        </div>
      );
    default:
      return def.multiline ? (
        <div>
          {label}
          <textarea
            id={id}
            rows={4}
            value={value}
            placeholder={def.placeholder}
            onChange={(e) => onChange(e.target.value)}
            className="block w-full rounded-lg border border-kumo-line bg-kumo-base p-2 font-mono text-sm text-kumo-default focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
          />
          {help}
        </div>
      ) : (
        <div>
          {label}
          <Input id={id} aria-label={def.label} value={value} placeholder={def.placeholder} onChange={(e) => onChange(e.target.value)} />
          {help}
        </div>
      );
  }
}

/** Same-origin iframe of the public site with the draft theme's CSS injected. */
function Preview({ draft, path, onPath }: { draft: Draft; path: string; onPath: (p: string) => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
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
  useEffect(inject, [css, fonts]);

  return (
    <div className="overflow-hidden rounded-xl border border-kumo-line bg-kumo-base">
      <div className="flex items-center gap-2 border-b border-kumo-line px-3 py-2">
        <NativeSelect
          label="Preview page"
          value={path}
          onChange={onPath}
          options={[
            { value: '/', label: 'Home' },
            { value: '/podcast', label: 'Show page' },
          ]}
        />
        <span className="flex-1 truncate text-xs text-kumo-subtle">Colours, fonts and sizes update as you edit; layout options show after saving.</span>
        <Button size="sm" variant="ghost" shape="square" icon={ArrowClockwise} aria-label="Reload preview" onClick={() => setNonce((n) => n + 1)} />
      </div>
      {blocked ? (
        <div className="p-6 text-sm text-kumo-subtle">
          The preview can't be shown here (the public site doesn't allow being framed, or it is on another address).{' '}
          <a href={path} target="_blank" rel="noreferrer" className="text-kumo-link hover:underline">
            Open the site in a new tab
          </a>
          .
        </div>
      ) : null}
      <iframe
        key={`${path}-${nonce}`}
        ref={frame}
        title="Website preview"
        src={path}
        onLoad={inject}
        className={`h-[70vh] w-full bg-white ${blocked ? 'hidden' : ''}`}
      />
    </div>
  );
}

export default function Website() {
  const { data, error, loading, reload, setData } = useApi<Resp>('/api/podcast/website');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [analytics, setAnalytics] = useState<WebsiteAnalytics | null>(null);
  const [saving, setSaving] = useState(false);
  const [path, setPath] = useState('/');
  const [previewKey, setPreviewKey] = useState(0);
  const [confirmEl, confirm] = useConfirm();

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
  const resetToken = (k: string) => {
    const tokens = { ...draft.tokens };
    delete tokens[k];
    setDraft({ ...draft, tokens });
  };
  const choosePreset = async (id: string) => {
    if (id === draft.preset) return;
    const n = Object.keys(draft.tokens).length;
    if (n) {
      const keep = await confirm({
        title: 'Keep your adjustments?',
        description: `You have ${n} custom setting${n === 1 ? '' : 's'} on top of the current style. Keep them with the new style, or start clean?`,
        confirmLabel: 'Keep them',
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

  return (
    <>
      {confirmEl}
      <PageHeader
        title="Website"
        description="The public site at your show's address: style, layout and analytics."
        actions={
          <a href={data.public_url} target="_blank" rel="noreferrer">
            <Button variant="secondary" icon={ArrowSquareOut} tabIndex={-1}>
              Open site
            </Button>
          </a>
        }
      />
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="space-y-5">
          <Section title="Style" description="Start from a style, then adjust anything below.">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {THEME_PRESETS.map((p) => {
                const t = resolveTheme({ preset: p.id }).tokens;
                const active = p.id === draft.preset;
                return (
                  <button
                    key={p.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => choosePreset(p.id)}
                    className={`rounded-lg border p-3 text-left transition-colors hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-focus ${active ? 'border-kumo-brand ring-1 ring-kumo-brand' : 'border-kumo-line'}`}
                  >
                    <div className="mb-2 flex h-8 overflow-hidden rounded-md border border-kumo-line" aria-hidden>
                      {[t.bg, t.surface, t.text, t.accent, t.accent_2, t.dark_bg].map((c, i) => (
                        <span key={i} className="flex-1" ref={(el) => el?.style.setProperty('background', c)} />
                      ))}
                    </div>
                    <span className="flex items-center gap-1 font-medium text-kumo-default">
                      {active && <Check size={14} aria-hidden />}
                      {p.name}
                    </span>
                    <span className="mt-0.5 block text-xs text-kumo-subtle">{p.description}</span>
                  </button>
                );
              })}
            </div>
          </Section>

          {THEME_TOKEN_GROUPS.map((group) => {
            const defs = THEME_TOKENS.filter((d) => d.group === group && visible(d));
            if (!defs.length) return null;
            const changedCount = defs.filter((d) => d.key in draft.tokens).length;
            return (
              <div key={group} className="rounded-xl border border-kumo-line bg-kumo-base">
                <Collapsible.Root defaultOpen={group === 'Colours'}>
                  <Collapsible.DefaultTrigger className="w-full px-5 py-4 text-left font-semibold">
                    {group}
                    {changedCount ? <span className="ml-2 text-xs font-normal text-kumo-subtle">{changedCount} changed</span> : null}
                  </Collapsible.DefaultTrigger>
                  <Collapsible.DefaultPanel className="px-5 pb-5">
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      {defs.map((def) => (
                        <div key={def.key} className={def.multiline || def.type === 'text' ? 'sm:col-span-2' : ''}>
                          <TokenControl
                            def={def}
                            value={resolved.tokens[def.key] ?? ''}
                            overridden={def.key in draft.tokens}
                            onChange={(v) => setToken(def.key, v)}
                            onReset={() => resetToken(def.key)}
                          />
                        </div>
                      ))}
                    </div>
                  </Collapsible.DefaultPanel>
                </Collapsible.Root>
              </div>
            );
          })}

          <Section title="Custom CSS" description="Advanced: added after the theme. HTML tags are not allowed.">
            <textarea
              aria-label="Custom CSS"
              rows={6}
              value={draft.custom_css}
              onChange={(e) => setDraft({ ...draft, custom_css: e.target.value })}
              placeholder=".episode-title { letter-spacing: 0; }"
              className="block w-full rounded-lg border border-kumo-line bg-kumo-base p-2 font-mono text-sm text-kumo-default focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
            />
          </Section>

          <Section title="Web analytics" description="Visitor analytics for the website (podcast downloads are counted separately).">
            <div className="space-y-3 rounded-lg border border-kumo-line p-4">
              <Switch label="Quick Web Analytics" checked={analytics.qwa_enabled} onCheckedChange={(v: boolean) => setA('qwa_enabled', v)} />
              {analytics.qwa_enabled && (
                <FieldGrid>
                  <Input label="Site" placeholder="example.com" value={analytics.qwa_site} onChange={(e) => setA('qwa_site', e.target.value)} />
                  <Input
                    label="Script URL"
                    placeholder="https://analytics.example.com/t.js"
                    required
                    value={analytics.qwa_script_url}
                    onChange={(e) => setA('qwa_script_url', e.target.value)}
                    description="The tracker script of the QWA instance you use."
                  />
                </FieldGrid>
              )}
              <p className="text-xs text-kumo-subtle">Takes over from Plausible when both are on.</p>
            </div>
            <div className="space-y-3 rounded-lg border border-kumo-line p-4">
              <Switch label="Plausible" checked={analytics.plausible_enabled} onCheckedChange={(v: boolean) => setA('plausible_enabled', v)} />
              {analytics.plausible_enabled && (
                <FieldGrid>
                  <Input label="Domain" placeholder="example.com" value={analytics.plausible_domain} onChange={(e) => setA('plausible_domain', e.target.value)} />
                  <Input label="Script URL" placeholder="https://plausible.io/js/script.js" value={analytics.plausible_script_url} onChange={(e) => setA('plausible_script_url', e.target.value)} />
                </FieldGrid>
              )}
            </div>
            <div className="space-y-3 rounded-lg border border-kumo-line p-4">
              <Switch label="Google Analytics" checked={analytics.ga_enabled} onCheckedChange={(v: boolean) => setA('ga_enabled', v)} />
              {analytics.ga_enabled && (
                <Input label="Measurement ID" placeholder="G-XXXXXXXXXX" value={analytics.ga_measurement_id} onChange={(e) => setA('ga_measurement_id', e.target.value)} />
              )}
            </div>
          </Section>
        </div>

        <div className="xl:sticky xl:top-0 xl:self-start">
          <Preview key={previewKey} draft={draft} path={path} onPath={setPath} />
        </div>
      </div>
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
          Save website
        </Button>
      </SaveBar>
    </>
  );
}
