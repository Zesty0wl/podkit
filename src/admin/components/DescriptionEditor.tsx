/**
 * Show-notes editor: HTML source with a small formatting toolbar, a sandboxed preview, the plain
 * text podcast apps show, and a one-click Markdown → HTML conversion (marked, loaded on demand).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { BoldIcon, ItalicIcon, LinkIcon, ListOrderedIcon, ListUnorderedIcon } from '@primer/octicons-react';
import { usePrompt } from './ConfirmDialog';
import { notify } from './toast';

export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(
    html.replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6])>/gi, '\n'),
    'text/html',
  );
  return (doc.body.textContent ?? '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/** The preview follows the console's light/dark mode (data-mode on <html>), not the OS setting. */
function previewCss(dark: boolean): string {
  const [fg, bg, link] = dark ? ['#e6e6e6', 'transparent', '#8ab4ff'] : ['#1f2328', 'transparent', '#0a5bd8'];
  return `html{color-scheme:${dark ? 'dark' : 'light'}}body{font:16px/1.6 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;margin:16px;color:${fg};background:${bg}}
a{color:${link}}img{max-width:100%}p{margin:0 0 .8em}ul,ol{padding-left:1.4em}`;
}

function useDarkMode(): boolean {
  const read = () => document.documentElement.getAttribute('data-mode') === 'dark';
  const [dark, setDark] = useState(read);
  useEffect(() => {
    const mo = new MutationObserver(() => setDark(read()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
    return () => mo.disconnect();
  }, []);
  return dark;
}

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
  const dark = useDarkMode();
  const srcDoc = useMemo(() => `<!doctype html><meta charset="utf-8"><style>${previewCss(dark)}</style><base target="_blank">${full}`, [full, dark]);
  const plain = useMemo(() => (tab === 'text' ? htmlToText(full) : ''), [full, tab]);

  const tool = (label: string, icon: React.ReactNode, onClick: () => void) => (
    <Button size="sm" variant="ghost" shape="square" icon={icon} aria-label={label} title={label} disabled={disabled} onClick={onClick} />
  );

  return (
    <div className="overflow-hidden rounded-lg bg-kumo-base ring ring-kumo-line">
      {promptEl}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-line px-2 py-1.5">
        <Tabs
          variant="segmented"
          size="sm"
          value={tab}
          onValueChange={setTab}
          tabs={[
            { value: 'write', label: 'Edit' },
            { value: 'preview', label: 'Preview' },
            { value: 'text', label: 'Plain text' },
          ]}
        />
        {tab === 'write' && !disabled && (
          <div className="flex flex-wrap items-center gap-0.5" role="toolbar" aria-label="Formatting">
            {tool('Bold', <BoldIcon size={16} />, () => wrap('<strong>', '</strong>', 'bold'))}
            {tool('Italic', <ItalicIcon size={16} />, () => wrap('<em>', '</em>', 'italic'))}
            {tool('Link', <LinkIcon size={16} />, async () => {
              const url = await ask({ title: 'Add a link', label: 'Link address', type: 'url', defaultValue: 'https://', confirmLabel: 'Add link' });
              if (url) wrap(`<a href="${url.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`, '</a>', 'link text');
            })}
            {tool('Bulleted list', <ListUnorderedIcon size={16} />, () => list('ul'))}
            {tool('Numbered list', <ListOrderedIcon size={16} />, () => list('ol'))}
            <span className="mx-1 h-5 w-px bg-kumo-line" aria-hidden />
            <Button size="sm" variant="ghost" onClick={() => wrap('<p>', '</p>')} title="Wrap the selection in a paragraph">
              Paragraph
            </Button>
            <Button size="sm" variant="ghost" disabled={!value} title="Convert Markdown in the box to HTML" onClick={fromMarkdown}>
              Convert Markdown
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
          aria-label="Show notes (HTML)"
          placeholder="Write the show notes in HTML, paste Markdown and convert it, or generate them from the transcript."
          className="block w-full resize-y bg-kumo-base p-4 font-mono text-sm leading-relaxed text-kumo-default placeholder:text-kumo-subtle focus:outline-none"
        />
      )}
      {tab === 'preview' && <iframe title="Show notes preview" sandbox="allow-popups" srcDoc={srcDoc} className="block h-96 w-full bg-kumo-base" />}
      {tab === 'text' && (
        <pre className="max-h-96 overflow-auto bg-kumo-base p-4 font-sans text-base whitespace-pre-wrap text-kumo-default">{plain || 'Nothing yet.'}</pre>
      )}
      <p className="border-t border-kumo-line px-4 py-2 text-xs text-kumo-subtle tabular-nums">
        {htmlToText(value).length.toLocaleString('en-GB')} characters{footer ? ' · the show’s footer is added in the feed' : ''}
      </p>
    </div>
  );
}
