/**
 * Allow-list HTML sanitiser for show notes and show descriptions, built on HTMLRewriter (a real
 * streaming HTML parser in the Workers runtime). Unknown elements are unwrapped, dangerous ones are
 * removed with their content, and only a few attributes survive (URLs must be http(s), mailto,
 * site-relative or fragments).
 */
import { safeLink } from '../../shared/safe-url';
import { decodeEntities } from './text';

const ALLOWED = new Set([
  'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup',
  'a', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote', 'q', 'cite', 'abbr', 'time', 'code', 'pre',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'span', 'div', 'figure', 'figcaption', 'img',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
]);

const DROP = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'form', 'input',
  'button', 'textarea', 'select', 'option', 'noscript', 'template', 'svg', 'math', 'link', 'meta',
  'base', 'title', 'head', 'audio', 'video', 'source', 'track', 'canvas', 'dialog', 'portal',
  // Raw-text elements: unwrapping them would turn their text into live markup.
  'xmp', 'plaintext', 'noembed', 'noframes', 'listing',
]);

const ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'title']),
  img: new Set(['src', 'alt', 'title', 'width', 'height']),
  td: new Set(['colspan', 'rowspan']),
  th: new Set(['colspan', 'rowspan', 'scope']),
  time: new Set(['datetime']),
  abbr: new Set(['title']),
  ol: new Set(['start', 'reversed']),
  blockquote: new Set(['cite']),
  q: new Set(['cite']),
};

const URL_ATTRS = new Set(['href', 'src', 'cite']);
const VOID = new Set(['br', 'hr', 'img']);

/** An allowed URL for an attribute value that has already been entity-decoded. */
function safeHref(value: string, img: boolean): string | null {
  return safeLink(value, { mailto: !img, fragment: !img });
}

function escapeAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Sanitise admin-authored HTML for display. `headingFloor` demotes headings (h1 -> h2 by default).
 *
 * HTMLRewriter is used only as the parser: the output is re-serialised from scratch rather than
 * taken from the rewriter, so every tag in it is one we wrote, every attribute is double-quoted and
 * escaped, text can't contain `<` or `>`, stray end tags vanish and open elements are closed.
 */
export async function sanitizeHtml(html: string | null | undefined, headingFloor = 2): Promise<string> {
  if (!html || !html.trim()) return '';
  const out: string[] = [];
  /** Open allowed elements, innermost last. Entries are objects so an end tag closes exactly its own element. */
  const stack: { tag: string }[] = [];
  let dropping = false;

  const close = (entry: { tag: string }) => {
    const at = stack.lastIndexOf(entry);
    if (at < 0) return;
    for (const e of stack.splice(at).reverse()) out.push(`</${e.tag}>`);
  };

  const rewriter = new HTMLRewriter()
    .on('*', {
      element(el) {
        if (dropping) return;
        const tag = el.tagName.toLowerCase();
        if (DROP.has(tag)) {
          // Drop the element and everything in it, until the parser closes it.
          try {
            el.onEndTag(() => {
              dropping = false;
            });
            dropping = true;
          } catch {
            /* void or self-closing: nothing inside it */
          }
          return;
        }
        if (!ALLOWED.has(tag)) return; // unwrapped: its content is kept
        const allowed = ATTRS[tag];
        const attrs: [string, string][] = [];
        const seen = new Set<string>();
        for (const [name, raw] of el.attributes) {
          const n = name.toLowerCase();
          if (!allowed?.has(n) || seen.has(n)) continue;
          seen.add(n);
          let value = decodeEntities(raw);
          if (URL_ATTRS.has(n)) {
            const safe = safeHref(value, tag === 'img');
            if (safe === null) continue;
            value = safe;
          }
          attrs.push([n, value]);
        }
        if (tag === 'a') {
          const href = attrs.find(([n]) => n === 'href')?.[1];
          if (href && /^https?:/i.test(href)) attrs.push(['rel', 'noopener nofollow ugc']);
        }
        if (tag === 'img') {
          if (!attrs.some(([n]) => n === 'src')) return;
          attrs.push(['loading', 'lazy'], ['decoding', 'async']);
        }
        const level = /^h([1-6])$/.exec(tag);
        const outTag = level && Number(level[1]) < headingFloor ? `h${headingFloor}` : tag;
        out.push(`<${outTag}${attrs.map(([n, v]) => ` ${n}="${escapeAttr(v)}"`).join('')}>`);
        if (VOID.has(tag)) return;
        const entry = { tag: outTag };
        try {
          el.onEndTag(() => close(entry));
        } catch {
          /* written as self-closing: stays open until its parent closes */
        }
        stack.push(entry);
      },
    })
    .onDocument({
      text(t) {
        if (!dropping && t.text) out.push(t.text.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
      },
    });
  // Run the parser for its handlers; its own output is discarded.
  await rewriter.transform(new Response(html)).arrayBuffer();
  out.push(...stack.reverse().map((e) => `</${e.tag}>`));
  return out.join('');
}
