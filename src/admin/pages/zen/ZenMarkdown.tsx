/** Safe rendering of Zen responses, step 2: node tree -> React elements (never raw HTML). */
import { lazy, Suspense, useMemo, type ReactNode } from 'react';
import { Link } from '../../lib/router';
import { markdownToTree, type MdNode, type StatItem } from '../../../shared/zen-markdown';

const ZenChart = lazy(() => import('./ZenChart'));

const CLASSES: Partial<Record<string, string>> = {
  p: 'my-3 leading-relaxed',
  h2: 'mt-8 mb-3 text-xl font-semibold text-kumo-strong first:mt-0',
  h3: 'mt-6 mb-2 text-lg font-semibold text-kumo-strong',
  h4: 'mt-5 mb-2 font-semibold text-kumo-strong',
  h5: 'mt-4 mb-1 font-semibold',
  ul: 'my-3 list-disc space-y-1 pl-6',
  ol: 'my-3 list-decimal space-y-1 pl-6',
  li: 'leading-relaxed',
  blockquote: 'my-4 border-l-2 border-kumo-line pl-4 text-kumo-subtle',
  hr: 'my-6 border-kumo-line',
  table: 'w-full border-collapse text-sm',
  th: 'border-b border-kumo-line px-3 py-2 text-left font-semibold whitespace-nowrap',
  td: 'border-b border-kumo-hairline px-3 py-2 align-top',
  code: 'rounded bg-kumo-recessed px-1 py-0.5 font-mono text-[0.9em]',
  strong: 'font-semibold text-kumo-strong',
  a: 'text-kumo-link underline underline-offset-2',
};

function StatsRow({ items }: { items: StatItem[] }) {
  return (
    <div className="my-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {items.map((s, i) => (
        <div key={i} className="rounded-lg border border-kumo-line bg-kumo-elevated p-3">
          <div className="text-xs text-kumo-subtle">{s.label}</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-xl font-semibold tabular-nums text-kumo-strong">{s.value}</span>
            {s.delta !== null && (
              <span className={`text-xs font-medium tabular-nums ${s.delta >= 0 ? 'text-kumo-success' : 'text-kumo-danger'}`}>
                {s.delta >= 0 ? '+' : ''}
                {Math.round(s.delta * 10) / 10}%
              </span>
            )}
          </div>
          {s.note && <div className="mt-1 text-xs text-kumo-subtle">{s.note}</div>}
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
          <pre key={key} className="my-4 overflow-x-auto rounded-lg bg-kumo-recessed p-3 text-sm">
            <code>{n.v}</code>
          </pre>
        );
      case 'chart':
        return (
          <Suspense key={key} fallback={<div className="my-4 h-[280px] animate-pulse rounded-lg bg-kumo-recessed" />}>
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
              <div key={key} className="my-4 overflow-x-auto rounded-lg border border-kumo-line">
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
  return <div className={`text-kumo-default ${className}`}>{render(tree)}</div>;
}
