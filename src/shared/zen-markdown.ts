/**
 * Shared by the admin console (ZenMarkdown) and the Worker tests.
 *
 * Safe rendering of Zen (AI) responses, step 1: Markdown -> a small, allow-listed node tree.
 *
 * AI output quotes text outsiders control (user agents, referrers, imported titles), so nothing
 * from it is ever inserted as HTML. The tree only has known tags, text nodes, links with safe
 * targets, and parsed ```chart / ```stats data blocks, which the React renderer draws. Raw HTML
 * in the Markdown becomes plain text and images are dropped.
 */
import { Lexer, type Token, type Tokens } from 'marked';
import { safeLink } from './safe-url';

export type BlockTag = 'p' | 'h2' | 'h3' | 'h4' | 'h5' | 'ul' | 'ol' | 'li' | 'blockquote' | 'hr' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td';
export type InlineTag = 'strong' | 'em' | 'code' | 'del' | 'br' | 'a';

export interface ChartSpec {
  type: 'bar' | 'line' | 'hbar';
  title: string;
  labels: string[];
  series: { name: string; data: (number | null)[] }[];
  unit: string;
  note: string;
  stacked: boolean;
}

export interface StatItem {
  label: string;
  value: string;
  delta: number | null;
  note: string;
}

export type MdNode =
  | { t: 'text'; v: string }
  | { t: 'el'; tag: BlockTag | InlineTag; href?: string; external?: boolean; start?: number; align?: 'left' | 'right' | 'center' | null; children: MdNode[] }
  | { t: 'code'; lang: string; v: string }
  | { t: 'chart'; spec: ChartSpec }
  | { t: 'stats'; items: StatItem[] };

export function safeHref(href: string | null | undefined): string | null {
  return safeLink(href, { mailto: true, fragment: true });
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;

/** Insert the blank line some Markdown parsers need before a list written straight under a line. */
export function separateLists(text: string): string {
  const out: string[] = [];
  let prev = '';
  let fenced = false;
  for (const line of (text ?? '').split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    else if (!fenced && LIST_ITEM.test(line) && prev.trim() && !LIST_ITEM.test(prev) && !/^[ \t]/.test(prev)) out.push('');
    out.push(line);
    prev = line;
  }
  return out.join('\n');
}

const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '').slice(0, max);

/** Validate a ```chart block. Returns null when it can't be drawn. */
export function parseChart(raw: string): ChartSpec | null {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object' || !Array.isArray(j.labels) || !Array.isArray(j.series)) return null;
  const labels = (j.labels as unknown[]).slice(0, 200).map((l) => str(l, 120));
  const series = (j.series as unknown[])
    .slice(0, 4)
    .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object' && Array.isArray((s as Record<string, unknown>).data))
    .map((s, i) => ({
      name: str(s.name, 80) || `Series ${i + 1}`,
      data: labels.map((_, k) => {
        const v = (s.data as unknown[])[k];
        const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(/,/g, '')) : NaN;
        return Number.isFinite(n) ? n : null;
      }),
    }));
  if (!labels.length || !series.length) return null;
  const type = j.type === 'line' || j.type === 'hbar' ? j.type : 'bar';
  return { type, title: str(j.title), labels, series, unit: str(j.unit, 40), note: str(j.note, 300), stacked: j.stacked === true };
}

/** Validate a ```stats block. Returns null when it isn't a list of figures. */
export function parseStats(raw: string): StatItem[] | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(j)) return null;
  const items = j
    .slice(0, 6)
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
    .map((x) => {
      const d = typeof x.delta === 'number' ? x.delta : typeof x.delta === 'string' ? Number(x.delta) : NaN;
      return { label: str(x.label, 120), value: str(x.value, 60), delta: Number.isFinite(d) ? d : null, note: str(x.note, 200) };
    })
    .filter((x) => x.label || x.value);
  return items.length ? items : null;
}

function inline(tokens: Token[] | undefined): MdNode[] {
  const out: MdNode[] = [];
  for (const tok of tokens ?? []) {
    switch (tok.type) {
      case 'text': {
        const t = tok as Tokens.Text;
        if (t.tokens?.length) out.push(...inline(t.tokens));
        else out.push({ t: 'text', v: decode(t.text) });
        break;
      }
      case 'escape':
        out.push({ t: 'text', v: (tok as Tokens.Escape).text });
        break;
      case 'strong':
        out.push({ t: 'el', tag: 'strong', children: inline((tok as Tokens.Strong).tokens) });
        break;
      case 'em':
        out.push({ t: 'el', tag: 'em', children: inline((tok as Tokens.Em).tokens) });
        break;
      case 'del':
        out.push({ t: 'el', tag: 'del', children: inline((tok as Tokens.Del).tokens) });
        break;
      case 'codespan':
        out.push({ t: 'el', tag: 'code', children: [{ t: 'text', v: decode((tok as Tokens.Codespan).text) }] });
        break;
      case 'br':
        out.push({ t: 'el', tag: 'br', children: [] });
        break;
      case 'link': {
        const l = tok as Tokens.Link;
        const href = safeHref(l.href);
        const children = inline(l.tokens);
        if (href) out.push({ t: 'el', tag: 'a', href, external: /^https?:/i.test(href), children });
        else out.push(...children);
        break;
      }
      case 'image':
        // Images are dropped: they would load third-party URLs chosen by the model.
        break;
      case 'html':
      case 'tag':
        out.push({ t: 'text', v: (tok as Tokens.HTML).raw });
        break;
      default:
        if ('raw' in tok && typeof tok.raw === 'string') out.push({ t: 'text', v: tok.raw });
    }
  }
  return out;
}

/** marked escapes some entities in text tokens; turn them back into characters (React re-escapes). */
function decode(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e] ?? _m);
}

function blocks(tokens: Token[]): MdNode[] {
  const out: MdNode[] = [];
  for (const tok of tokens) {
    switch (tok.type) {
      case 'space':
      case 'def':
        break;
      case 'heading': {
        const h = tok as Tokens.Heading;
        const tag = (['h2', 'h2', 'h3', 'h4', 'h5', 'h5'] as const)[Math.min(Math.max(h.depth, 1), 6) - 1];
        out.push({ t: 'el', tag, children: inline(h.tokens) });
        break;
      }
      case 'paragraph':
        out.push({ t: 'el', tag: 'p', children: inline((tok as Tokens.Paragraph).tokens) });
        break;
      case 'text': {
        const t = tok as Tokens.Text;
        out.push({ t: 'el', tag: 'p', children: t.tokens ? inline(t.tokens) : [{ t: 'text', v: t.text }] });
        break;
      }
      case 'hr':
        out.push({ t: 'el', tag: 'hr', children: [] });
        break;
      case 'blockquote':
        out.push({ t: 'el', tag: 'blockquote', children: blocks((tok as Tokens.Blockquote).tokens) });
        break;
      case 'list': {
        const l = tok as Tokens.List;
        out.push({
          t: 'el',
          tag: l.ordered ? 'ol' : 'ul',
          start: l.ordered && typeof l.start === 'number' && l.start !== 1 ? l.start : undefined,
          children: l.items.map((it) => ({ t: 'el' as const, tag: 'li' as const, children: listItem(it) })),
        });
        break;
      }
      case 'table': {
        const t = tok as Tokens.Table;
        out.push({
          t: 'el',
          tag: 'table',
          children: [
            { t: 'el', tag: 'thead', children: [{ t: 'el', tag: 'tr', children: t.header.map((c) => ({ t: 'el' as const, tag: 'th' as const, align: c.align, children: inline(c.tokens) })) }] },
            {
              t: 'el',
              tag: 'tbody',
              children: t.rows.map((r) => ({ t: 'el' as const, tag: 'tr' as const, children: r.map((c) => ({ t: 'el' as const, tag: 'td' as const, align: c.align, children: inline(c.tokens) })) })),
            },
          ],
        });
        break;
      }
      case 'code': {
        const c = tok as Tokens.Code;
        const lang = (c.lang ?? '').trim().toLowerCase();
        if (lang === 'chart') {
          const spec = parseChart(c.text);
          if (spec) {
            out.push({ t: 'chart', spec });
            break;
          }
        } else if (lang === 'stats') {
          const items = parseStats(c.text);
          if (items) {
            out.push({ t: 'stats', items });
            break;
          }
        }
        out.push({ t: 'code', lang, v: c.text });
        break;
      }
      case 'html':
        out.push({ t: 'el', tag: 'p', children: [{ t: 'text', v: (tok as Tokens.HTML).raw }] });
        break;
      default:
        if ('raw' in tok && typeof tok.raw === 'string' && tok.raw.trim()) out.push({ t: 'el', tag: 'p', children: [{ t: 'text', v: tok.raw }] });
    }
  }
  return out;
}

function listItem(it: Tokens.ListItem): MdNode[] {
  // Tight list items hold a single text token; render its inline children directly.
  const nodes = blocks(it.tokens);
  if (!it.loose && nodes.length >= 1 && nodes[0].t === 'el' && nodes[0].tag === 'p') {
    const [firstP, ...rest] = nodes;
    return [...(firstP as { children: MdNode[] }).children, ...rest];
  }
  return nodes;
}

/** Markdown -> safe node tree. */
export function markdownToTree(text: string): MdNode[] {
  const tokens = new Lexer({ gfm: true, breaks: false }).lex(separateLists(text ?? ''));
  return blocks(tokens);
}

/** Plain-text summary (first paragraph) for previews. */
export function plainSummary(text: string, max = 220): string {
  const s = (text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#+\s.*$/gm, ' ')
    .replace(/[*_`>#|-]+/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/**
 * The report's opening as readable prose for list previews: the first paragraph (or first few
 * bullet points) after any heading, with Markdown removed and hyphenated words intact.
 */
export function reportExcerpt(text: string, max = 320): string {
  const body = (text ?? '')
    .replace(/```[\s\S]*?```/g, '\n\n')
    .replace(/```[\s\S]*$/, '') // a fence cut off by a length limit
    .replace(/\r/g, '');
  const paras = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  let pick = '';
  for (const p of paras) {
    if (/^#{1,6}\s/.test(p) && !p.includes('\n')) continue; // a heading on its own
    if (/^\|/.test(p) || /^(-{3,}|\*{3,})$/.test(p)) continue; // table or rule
    const lines = p.split('\n').filter((l) => !/^#{1,6}\s/.test(l));
    const bullets = lines.filter((l) => /^\s*([-*+]|\d+\.)\s+/.test(l));
    pick = bullets.length === lines.length && bullets.length
      ? bullets.slice(0, 3).map((l) => l.replace(/^\s*([-*+]|\d+\.)\s+/, '')).join(' ')
      : lines.join(' ');
    if (pick.trim()) break;
  }
  const plain = pick
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])([*_])(\S(?:.*?\S)?)\2(?=[\s.,;:!?)]|$)/g, '$1$3')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^>\s?/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), max * 0.6)).replace(/[\s,;:–-]+$/, '') + '…';
}

/** Headline figures from the report's first ```stats block, if it has one. */
export function reportStats(text: string): StatItem[] {
  const m = /```stats[^\n]*\n([\s\S]*?)```/.exec(text ?? '');
  return (m && parseStats(m[1])) || [];
}
