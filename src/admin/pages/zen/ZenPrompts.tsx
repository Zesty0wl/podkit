/** Edit the prompts behind Zen's analyses and AI descriptions, with reset to default. */
import { useEffect, useState } from 'react';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { InputArea } from '@cloudflare/kumo/components/input';
import { Loader } from '@cloudflare/kumo/components/loader';
import { ChevronLeftIcon } from '@primer/octicons-react';
import { ChevronRightIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { Link } from '../../lib/router';
import { useConfirm } from '../../components/ConfirmDialog';
import { PageHeader } from '../../components/ui';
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
    <div className="flex flex-col gap-3 border-t border-kumo-line px-5 py-4 sm:px-6">
      {confirmEl}
      <InputArea
        aria-label={prompt.label}
        value={text}
        onValueChange={setText}
        rows={18}
        className="w-full font-mono text-sm leading-relaxed"
      />
      {prompt.placeholders.length > 0 && (
        <p className="text-sm text-kumo-subtle">
          Placeholders:{' '}
          {prompt.placeholders.map((p, i) => (
            <span key={p}>
              {i > 0 && ', '}
              <code className="rounded bg-kumo-recessed px-1 py-0.5 font-mono text-xs text-kumo-default">{`{${p}}`}</code>
            </span>
          ))}
          . Unknown placeholders are left blank; write {'{{'} and {'}}'} for literal braces.
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {status ? (
          <span role="status" className={`mr-auto text-sm ${status.kind === 'ok' ? 'text-kumo-success' : 'text-kumo-danger'}`}>
            {status.msg}
          </span>
        ) : (
          dirty && <span className="mr-auto text-sm text-kumo-subtle">Unsaved changes</span>
        )}
        <Button variant="secondary-destructive" disabled={saving || (!prompt.customised && text === prompt.default_text)} onClick={() => void reset()}>
          Reset to default
        </Button>
        {dirty && (
          <Button variant="secondary" onClick={() => setText(prompt.text)}>
            Discard
          </Button>
        )}
        <Button variant="primary" loading={saving} disabled={!dirty || !text.trim()} onClick={() => void save()}>
          Save
        </Button>
      </div>
    </div>
  );
}

/** One prompt as a row that opens into its editor. */
function PromptItem({ prompt, open, onToggle, onSaved }: { prompt: PromptRow; open: boolean; onToggle: () => void; onSaved: () => void }) {
  const id = `prompt-${prompt.type}`;
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
        className="flex w-full items-center gap-4 px-5 py-4 text-left transition-colors hover:bg-kumo-tint focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-kumo-focus sm:px-6"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="font-medium text-kumo-strong">{prompt.label}</span>
          <span className="text-sm text-kumo-subtle">
            {prompt.customised ? (
              <>
                <span className="text-kumo-default">Customised</span>
                {prompt.updated_at && <> · {formatDateTime(prompt.updated_at)}</>}
              </>
            ) : (
              'Built-in default'
            )}
          </span>
        </span>
        <ChevronRightIcon size={16} className={`shrink-0 text-kumo-subtle transition-transform ${open ? 'rotate-90' : ''}`} />
      </button>
      {open && (
        <div id={id}>
          <PromptEditor prompt={prompt} onSaved={onSaved} />
        </div>
      )}
    </li>
  );
}

export default function ZenPrompts() {
  const { data, error, loading, reload } = useApi<{ prompts: PromptRow[] }>('/api/zen/prompts');
  const [open, setOpen] = useState<string | null>(null);
  const groups = new Map<string, PromptRow[]>();
  for (const p of data?.prompts ?? []) (groups.get(p.group) ?? groups.set(p.group, []).get(p.group)!).push(p);

  return (
    <div className="mx-auto flex max-w-4xl flex-col">
      <PageHeader
        back={
          <Link href="/admin/zen" className="inline-flex items-center gap-1 text-kumo-link hover:underline">
            <ChevronLeftIcon size={16} />
            Zen insights
          </Link>
        }
        title="Zen prompts"
        description="The instructions sent with each analysis. PodKit fills in the data through the placeholders and adds its own length and chart guide, so charts keep working whatever you write."
      />
      {error && <Banner variant="error" title="Couldn't load prompts" description={error.message} />}
      {loading && !data && (
        <div className="flex justify-center p-12">
          <Loader size="lg" />
        </div>
      )}
      <div className="flex flex-col gap-8">
        {[...groups.entries()].map(([group, prompts]) => (
          <section key={group} className="flex flex-col gap-3">
            <h2 className="text-lg font-semibold text-kumo-strong">{group}</h2>
            <ul className="divide-y divide-kumo-line overflow-hidden rounded-xl bg-kumo-base ring ring-kumo-line">
              {prompts.map((p) => (
                <PromptItem
                  key={p.type}
                  prompt={p}
                  open={open === p.type}
                  onToggle={() => setOpen((o) => (o === p.type ? null : p.type))}
                  onSaved={() => void reload()}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
