/**
 * Show-notes editor: HTML source with a small formatting toolbar, a sandboxed preview, the plain
 * text podcast apps show, and a one-click Markdown → HTML conversion (marked, loaded on demand).
 */
import { useMemo, useRef, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { LinkSimple, ListBullets, ListNumbers, Paragraph, TextB, TextItalic, MarkdownLogo } from '@phosphor-icons/react';
import { usePrompt } from './ConfirmDialog';
import { notify } from './toast';

export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(
    html.replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6])>/gi, '\n'),
    'text/html',
  );
  return (doc.body.textContent ?? '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

const PREVIEW_CSS = `body{font:15px/1.6 system-ui,sans-serif;margin:12px;color:#1f2328;background:#fff}
@media (prefers-color-scheme:dark){body{color:#e6e6e6;background:#161616}a{color:#8ab4ff}}
img{max-width:100%}p{margin:0 0 .8em}`;

export function DescriptionEditor({
  value,
  onChange,
  footer,
  disabled,
  id = 'description',
}: {
  value: string;
  onChange: (v: string) => void;
  /** Show-wide footer appended in the feed (shown in the preview). */
  footer?: string;
  disabled?: boolean;
  id?: string;
}) {
  const [tab, setTab] = useState('write');
  const area = useRef<HTMLTextAreaElement>(null);
  const [promptEl, ask] = usePrompt();

  const wrap = (before: string, after: string, placeholder = '') => {
    const el = area.current;
    if (!el) return;
    const { selectionStart: s, selectionEnd: e } = el;
    const selected = value.slice(s, e) || placeholder;
    const next = value.slice(0, s) + before + selected + after + value.slice(e);
    onChange(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(s + before.length, s + before.length + selected.length);
    });
  };

  const list = (tag: 'ul' | 'ol') => {
    const el = area.current;
    if (!el) return;
    const { selectionStart: s, selectionEnd: e } = el;
    const sel = value.slice(s, e);
    const items = (sel || 'Item').split('\n').filter(Boolean).map((l) => `  <li>${l}</li>`).join('\n');
    const markup = `<${tag}>\n${items}\n</${tag}>`;
    onChange(value.slice(0, s) + markup + value.slice(e));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(s, s + markup.length);
    });
  };

  const fromMarkdown = async () => {
    try {
      const { marked } = await import('marked');
      onChange(await marked.parse(value, { gfm: true, breaks: false }));
      notify.success('Converted Markdown to HTML');
    } catch (e) {
      notify.error(e, 'Conversion failed');
    }
  };

  const full = footer ? `${value}\n${footer}` : value;
  const srcDoc = useMemo(() => `<!doctype html><meta charset="utf-8"><style>${PREVIEW_CSS}</style><base target="_blank">${full}`, [full]);
  const plain = useMemo(() => (tab === 'text' ? htmlToText(full) : ''), [full, tab]);

  return (
    <div className="overflow-hidden rounded-lg border border-kumo-line">
      {promptEl}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-line bg-kumo-recessed px-2 py-1.5">
        <Tabs
          variant="segmented"
          size="sm"
          value={tab}
          onValueChange={setTab}
          tabs={[
            { value: 'write', label: 'HTML' },
            { value: 'preview', label: 'Preview' },
            { value: 'text', label: 'Plain text' },
          ]}
        />
        {tab === 'write' && (
          <div className="flex flex-wrap items-center gap-0.5" role="toolbar" aria-label="Formatting">
            <Button size="xs" variant="ghost" shape="square" icon={TextB} aria-label="Bold" title="Bold" disabled={disabled} onClick={() => wrap('<strong>', '</strong>', 'bold')} />
            <Button size="xs" variant="ghost" shape="square" icon={TextItalic} aria-label="Italic" title="Italic" disabled={disabled} onClick={() => wrap('<em>', '</em>', 'italic')} />
            <Button
              size="xs"
              variant="ghost"
              shape="square"
              icon={LinkSimple}
              aria-label="Link"
              title="Link"
              disabled={disabled}
              onClick={async () => {
                const url = await ask({ title: 'Add a link', label: 'Link address', type: 'url', defaultValue: 'https://', confirmLabel: 'Add link' });
                if (url) wrap(`<a href="${url.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`, '</a>', 'link text');
              }}
            />
            <Button size="xs" variant="ghost" shape="square" icon={Paragraph} aria-label="Paragraph" title="Paragraph" disabled={disabled} onClick={() => wrap('<p>', '</p>')} />
            <Button size="xs" variant="ghost" shape="square" icon={ListBullets} aria-label="Bulleted list" title="Bulleted list" disabled={disabled} onClick={() => list('ul')} />
            <Button size="xs" variant="ghost" shape="square" icon={ListNumbers} aria-label="Numbered list" title="Numbered list" disabled={disabled} onClick={() => list('ol')} />
            <Button size="xs" variant="ghost" icon={MarkdownLogo} disabled={disabled || !value} title="Convert Markdown to HTML" onClick={fromMarkdown}>
              Markdown → HTML
            </Button>
          </div>
        )}
      </div>
      {tab === 'write' && (
        <textarea
          id={id}
          ref={area}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          rows={14}
          spellCheck
          placeholder="Write the show notes (HTML), paste Markdown and convert it, or generate them from the transcript."
          className="block w-full resize-y bg-kumo-base p-3 font-mono text-sm text-kumo-default focus:outline-none"
        />
      )}
      {tab === 'preview' && (
        <iframe title="Show notes preview" sandbox="allow-popups" srcDoc={srcDoc} className="block h-80 w-full bg-white" />
      )}
      {tab === 'text' && (
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap bg-kumo-base p-3 text-sm text-kumo-default">{plain || 'Nothing yet.'}</pre>
      )}
      <p className="border-t border-kumo-line px-3 py-1.5 text-xs text-kumo-subtle">
        {htmlToText(value).length.toLocaleString('en-GB')} characters{footer ? ' · the show footer is added in the feed' : ''}
      </p>
    </div>
  );
}
