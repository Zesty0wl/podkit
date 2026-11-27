/** Edit the prompts behind Zen's analyses and AI descriptions, with reset to default. */
import { useEffect, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { InputArea } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Loader } from '@cloudflare/kumo/components/loader';
import { ArrowLeft } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { Link } from '../../lib/router';
import { useConfirm } from '../../components/ConfirmDialog';
import { errorMessage, formatDateTime } from './common';

interface PromptRow {
  type: string;
  label: string;
  group: string;
  placeholders: string[];
  text: string;
  default_text: string;
  customised: boolean;
  updated_at: string | null;
}

function PromptEditor({ prompt, onSaved }: { prompt: PromptRow; onSaved: () => void }) {
  const [text, setText] = useState(prompt.text);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; msg: string } | null>(null);
  const [confirmEl, confirm] = useConfirm();
  useEffect(() => setText(prompt.text), [prompt.text]);
  const dirty = text !== prompt.text;

  const save = async () => {
    setSaving(true);
    setStatus(null);
    try {
      await api.put(`/api/zen/prompts/${prompt.type}`, { text });
      setStatus({ kind: 'ok', msg: 'Saved' });
      onSaved();
    } catch (e) {
      setStatus({ kind: 'error', msg: errorMessage(e) });
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    const ok = await confirm({ title: 'Reset this prompt to the built-in default?', description: 'Your version will be lost.', confirmLabel: 'Reset', destructive: true });
    if (!ok) return;
    setSaving(true);
    setStatus(null);
    try {
      const r = await api.post<{ default_text: string }>(`/api/zen/prompts/${prompt.type}/reset`);
      setText(r.default_text);
      setStatus({ kind: 'ok', msg: 'Reset to default' });
      onSaved();
    } catch (e) {
      setStatus({ kind: 'error', msg: errorMessage(e) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <LayerCard>
      {confirmEl}
      <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">{prompt.label}</span>
        <span className="flex items-center gap-2">
          {prompt.customised ? <Badge variant="purple">Customised</Badge> : <Badge variant="neutral">Default</Badge>}
          {prompt.updated_at && <span className="text-xs text-kumo-subtle">Updated {formatDateTime(prompt.updated_at)}</span>}
        </span>
      </LayerCard.Secondary>
      <LayerCard.Primary className="flex flex-col gap-3">
        <InputArea aria-label={prompt.label} value={text} onValueChange={setText} rows={12} className="font-mono text-xs" />
        {prompt.placeholders.length > 0 && (
          <p className="text-xs text-kumo-subtle">
            Placeholders: {prompt.placeholders.map((p) => `{${p}}`).join(', ')}. Unknown placeholders are left blank; write {'{{'} and {'}}'} for literal braces.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" loading={saving} disabled={!dirty || !text.trim()} onClick={() => void save()}>
            Save
          </Button>
          <Button variant="secondary" size="sm" disabled={saving || (!prompt.customised && text === prompt.default_text)} onClick={() => void reset()}>
            Reset to default
          </Button>
          {dirty && (
            <Button variant="ghost" size="sm" onClick={() => setText(prompt.text)}>
              Discard changes
            </Button>
          )}
          {status && <span className={`text-sm ${status.kind === 'ok' ? 'text-kumo-success' : 'text-kumo-danger'}`}>{status.msg}</span>}
        </div>
      </LayerCard.Primary>
    </LayerCard>
  );
}

export default function ZenPrompts() {
  const { data, error, loading, reload } = useApi<{ prompts: PromptRow[] }>('/api/zen/prompts');
  const groups = new Map<string, PromptRow[]>();
  for (const p of data?.prompts ?? []) (groups.get(p.group) ?? groups.set(p.group, []).get(p.group)!).push(p);

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6 p-4 sm:p-6">
      <Link href="/admin/zen" className="flex items-center gap-1 text-sm text-kumo-link">
        <ArrowLeft size={14} /> Zen insights
      </Link>
      <header>
        <h1 className="text-2xl font-semibold text-kumo-strong">Zen prompts</h1>
        <p className="mt-1 text-sm text-kumo-subtle">
          The instructions sent with each analysis. PodKit adds the data brief through the placeholders, and appends its own length and chart-format guide to the
          analysis prompts, so charts keep working whatever you write here.
        </p>
      </header>
      {error && <Banner variant="error" title="Couldn't load prompts" description={error.message} />}
      {loading && !data && (
        <div className="flex justify-center p-12">
          <Loader size="lg" />
        </div>
      )}
      {[...groups.entries()].map(([group, prompts]) => (
        <section key={group} className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold text-kumo-strong">{group}</h2>
          {prompts.map((p) => (
            <PromptEditor key={p.type} prompt={p} onSaved={() => void reload()} />
          ))}
        </section>
      ))}
    </div>
  );
}
