/**
 * Allow-list HTML sanitiser for show notes and show descriptions, built on HTMLRewriter (a real
 * streaming HTML parser in the Workers runtime). Unknown elements are unwrapped, dangerous ones are
 * removed with their content, and only a few attributes survive (URLs must be http(s), mailto,
 * site-relative or fragments).
 */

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

function safeHref(value: string, img: boolean): boolean {
  // Browsers ignore control characters and whitespace inside schemes ("java\nscript:").
  const v = value.replace(/[\u0000-\u0020\u007f-\u009f]/g, '').toLowerCase();
  if (v.startsWith('https:') || v.startsWith('http:')) return true;
  if (v.startsWith('/') && !v.startsWith('//')) return true;
  if (!img && (v.startsWith('mailto:') || v.startsWith('#'))) return true;
  return false;
}

/** Sanitise admin-authored HTML for display. `headingFloor` demotes headings (h1 -> h2 by default). */
export async function sanitizeHtml(html: string | null | undefined, headingFloor = 2): Promise<string> {
  if (!html || !html.trim()) return '';
  const rewriter = new HTMLRewriter()
    .on('*', {
      element(el) {
        const tag = el.tagName.toLowerCase();
        if (DROP.has(tag)) {
          el.remove();
          return;
        }
        if (!ALLOWED.has(tag)) {
          el.removeAndKeepContent();
          return;
        }
        const allowed = ATTRS[tag];
        const attrs = [...el.attributes];
        for (const [name, value] of attrs) {
          const n = name.toLowerCase();
          if (!allowed?.has(n) || (URL_ATTRS.has(n) && !safeHref(value, tag === 'img'))) el.removeAttribute(name);
        }
        const level = /^h([1-6])$/.exec(tag);
        if (level && Number(level[1]) < headingFloor) el.tagName = `h${headingFloor}`;
        if (tag === 'a' && el.getAttribute('href')) {
          const href = el.getAttribute('href') || '';
          if (/^https?:/i.test(href)) el.setAttribute('rel', 'noopener nofollow ugc');
        }
        if (tag === 'img') {
          if (!el.getAttribute('src')) {
            el.remove();
            return;
          }
          el.setAttribute('loading', 'lazy');
          el.setAttribute('decoding', 'async');
        }
      },
      comments(c) {
        c.remove();
      },
    })
    .onDocument({
      comments(c) {
        c.remove();
      },
      doctype() {
        /* ignored */
      },
    });
  const out = await rewriter.transform(new Response(html)).text();
  return balanceTags(out);
}

const VOID = new Set(['br', 'hr', 'img']);
const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*\/?>/g;

/**
 * Drop end tags that close nothing (a stray `</div>` or `</main>` would otherwise close the page's
 * own containers) and close anything left open, so the fragment is self-contained.
 */
export function balanceTags(html: string): string {
  const stack: string[] = [];
  const out = html.replace(TAG_RE, (m, close: string, name: string) => {
    const tag = name.toLowerCase();
    if (!ALLOWED.has(tag)) return '';
    if (VOID.has(tag)) return close ? '' : m;
    if (!close) {
      stack.push(tag);
      return m;
    }
    const at = stack.lastIndexOf(tag);
    if (at < 0) return '';
    // Close any elements opened inside it that were left open.
    const closing = stack.splice(at).reverse();
    return closing.map((t) => `</${t}>`).join('');
  });
  return out + stack.reverse().map((t) => `</${t}>`).join('');
}
