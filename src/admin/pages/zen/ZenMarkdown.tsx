/** Safe rendering of Zen responses, step 2: node tree -> React elements (never raw HTML). */
import { lazy, Suspense, useMemo, type ReactNode } from 'react';
import { Link } from '../../lib/router';
import { markdownToTree, type MdNode, type StatItem } from '../../../shared/zen-markdown';

const ZenChart = lazy(() => import('./ZenChart'));

// Typeset for reading: 17 px body on a ~70-character measure, clear heading steps, quiet tables.
const CLASSES: Partial<Record<string, string>> = {
  p: 'my-4',
  h1: 'mt-12 mb-4 text-3xl font-semibold tracking-tight text-kumo-strong first:mt-0',
  h2: 'mt-12 mb-4 text-2xl font-semibold tracking-tight text-kumo-strong first:mt-0',
  h3: 'mt-9 mb-3 text-xl font-semibold text-kumo-strong first:mt-0',
  h4: 'mt-7 mb-2 text-[17px] font-semibold text-kumo-strong',
  h5: 'mt-6 mb-2 font-semibold text-kumo-strong',
  ul: 'my-4 list-disc space-y-2 pl-6 marker:text-kumo-subtle',
  ol: 'my-4 list-decimal space-y-2 pl-6 marker:text-kumo-subtle',
  li: 'pl-1',
  blockquote: 'my-6 border-l-2 border-kumo-line pl-5 text-kumo-subtle',
  hr: 'my-10 border-kumo-line',
  table: 'w-full border-collapse text-[15px] leading-normal tabular-nums [&_tbody_tr:last-child_td]:border-0',
  th: 'border-b border-kumo-line px-3 py-2.5 text-left text-sm font-medium whitespace-nowrap text-kumo-subtle',
  td: 'border-b border-kumo-line px-3 py-2.5 align-top',
  code: 'rounded bg-kumo-recessed px-1 py-0.5 font-mono text-[0.85em]',
  strong: 'font-semibold text-kumo-strong',
  em: 'italic',
  a: 'text-kumo-link underline decoration-kumo-link/40 underline-offset-2 hover:decoration-kumo-link',
};

/** Headline figures: label, big number, change and a short note, separated by hairlines rather than boxes. */
function StatsRow({ items }: { items: StatItem[] }) {
  return (
    <div className="my-8 grid grid-cols-2 gap-x-6 gap-y-6 border-y border-kumo-line py-6 sm:grid-cols-4">
      {items.map((s, i) => (
        <div key={i} className="min-w-0">
          <div className="text-sm text-kumo-subtle">{s.label}</div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-2">
            <span className="text-2xl leading-tight font-semibold tracking-tight text-kumo-strong tabular-nums">{s.value}</span>
            {s.delta !== null && (
              <span className={`text-sm font-medium tabular-nums ${s.delta >= 0 ? 'text-kumo-success' : 'text-kumo-danger'}`}>
                {s.delta >= 0 ? '+' : '−'}
                {Math.abs(Math.round(s.delta * 10) / 10)}%
              </span>
            )}
          </div>
          {s.note && <div className="mt-1 text-sm leading-snug text-kumo-subtle">{s.note}</div>}
        </div>
      ))}
    </div>
  );
}

function render(nodes: MdNode[], keyPrefix = ''): ReactNode[] {
  return nodes.map((n, i) => {
    const key = `${keyPrefix}${i}`;
    switch (n.t) {
      case 'text':
        return n.v;
      case 'code':
        return (
          <pre key={key} className="my-6 overflow-x-auto rounded-lg bg-kumo-recessed p-4 text-sm leading-relaxed">
            <code>{n.v}</code>
          </pre>
        );
      case 'chart':
        return (
          <Suspense key={key} fallback={<div className="my-8 h-[280px] animate-pulse rounded-lg bg-kumo-recessed" />}>
            <ZenChart spec={n.spec} />
          </Suspense>
        );
      case 'stats':
        return <StatsRow key={key} items={n.items} />;
      case 'el': {
        const children = render(n.children, `${key}.`);
        const className = CLASSES[n.tag];
        switch (n.tag) {
          case 'br':
            return <br key={key} />;
          case 'hr':
            return <hr key={key} className={className} />;
          case 'a':
            if (n.href?.startsWith('/admin')) {
              return (
                <Link key={key} href={n.href} className={className}>
                  {children}
                </Link>
              );
            }
            return (
              <a key={key} href={n.href} className={className} rel="noopener noreferrer" target={n.external ? '_blank' : undefined}>
                {children}
              </a>
            );
          case 'table':
            return (
              <div key={key} className="my-6 overflow-x-auto">
                <table className={className}>{children}</table>
              </div>
            );
          case 'th':
          case 'td': {
            const Tag = n.tag;
            return (
              <Tag key={key} className={className} style={n.align ? { textAlign: n.align } : undefined}>
                {children}
              </Tag>
            );
          }
          case 'ol':
            return (
              <ol key={key} className={className} start={n.start}>
                {children}
              </ol>
            );
          default: {
            const Tag = n.tag;
            return (
              <Tag key={key} className={className}>
                {children}
              </Tag>
            );
          }
        }
      }
    }
  });
}

/** Render a Zen response's Markdown safely, with charts and headline-figure rows. */
export default function ZenMarkdown({ text, className = '' }: { text: string; className?: string }) {
  const tree = useMemo(() => markdownToTree(text), [text]);
  return <div className={`text-[17px] leading-[1.65] text-kumo-default ${className}`}>{render(tree)}</div>;
}
