/**
 * Low-level helpers that reproduce the exact text output of Docker PodKit's feed generator,
 * which was built on Python's xml.etree.ElementTree. Every function here mirrors a specific
 * Python behaviour so that a migrated show's feed stays byte-for-byte identical.
 */

/** ElementTree's _escape_cdata: element text escapes only &, < and >. */
export function escapeText(s: string): string {
  if (s.includes('&')) s = s.replaceAll('&', '&amp;');
  if (s.includes('<')) s = s.replaceAll('<', '&lt;');
  if (s.includes('>')) s = s.replaceAll('>', '&gt;');
  return s;
}

/** ElementTree's _escape_attrib (Python 3.8+). */
export function escapeAttr(s: string): string {
  if (s.includes('&')) s = s.replaceAll('&', '&amp;');
  if (s.includes('<')) s = s.replaceAll('<', '&lt;');
  if (s.includes('>')) s = s.replaceAll('>', '&gt;');
  if (s.includes('"')) s = s.replaceAll('"', '&quot;');
  if (s.includes('\r')) s = s.replaceAll('\r', '&#13;');
  if (s.includes('\n')) s = s.replaceAll('\n', '&#10;');
  if (s.includes('\t')) s = s.replaceAll('\t', '&#09;');
  return s;
}

// Python's str.isspace() / re's \s for str patterns. JavaScript's \s differs (it includes
// U+FEFF and omits U+001C-U+001F and U+0085), so spell the class out.
const PY_WS = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const PY_WS_RUN = new RegExp(`[${PY_WS}]+`, 'g');
const PY_WS_EDGES = new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, 'g');

/**
 * PodcastFeed._strip_html: plain-text version of an HTML description, used for
 * <description> and <itunes:summary>. Limited to 400 characters (code points, as in Python).
 */
export function stripHtml(html: string | null | undefined): string {
  if (!html) return '';
  let text = html.replace(/<[^>]+>/g, '');
  text = text.replaceAll('&lt;', '<').replaceAll('&gt;', '>');
  text = text.replaceAll('&amp;', '&').replaceAll('&nbsp;', ' ');
  text = text.replaceAll('&quot;', '"').replaceAll('&#39;', "'");
  text = text.replaceAll('&apos;', "'");
  text = text.replace(PY_WS_RUN, ' ').replace(PY_WS_EDGES, '');
  if (text.length > 400) {
    const cps = Array.from(text);
    if (cps.length > 400) text = cps.slice(0, 397).join('') + '...';
  }
  return text;
}

const CDATA_MARKER = /__CDATA_START__([\s\S]+?)__CDATA_END__/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F]/g;

/**
 * PodcastFeed._inject_cdata_sections: content:encoded text is written with markers, escaped
 * like any other text, then turned into CDATA here (unescaping, dropping control characters
 * and splitting any literal "]]>").
 */
export function injectCdata(xml: string): string {
  return xml.replace(CDATA_MARKER, (_m, content: string) => {
    content = content
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&')
      .replaceAll('&quot;', '"')
      .replaceAll('&apos;', "'")
      .replace(CONTROL_CHARS, '');
    if (content.includes(']]>')) content = content.replaceAll(']]>', ']]]]><![CDATA[>');
    return `<![CDATA[${content}]]>`;
  });
}

export const CDATA_START = '__CDATA_START__';
export const CDATA_END = '__CDATA_END__';

/** Python's repr()/str() of a float: shortest round-trip digits, always with ".0" or an exponent. */
export function pyFloatRepr(n: number): string {
  if (Number.isNaN(n)) return 'nan';
  if (n === Infinity) return 'inf';
  if (n === -Infinity) return '-inf';
  if (n === 0) return Object.is(n, -0) ? '-0.0' : '0.0';
  const abs = Math.abs(n);
  if (abs >= 1e16 || abs < 1e-4) {
    // Python: 1e+16, 1.5e-05 (at least two exponent digits).
    const [mant, exp] = n.toExponential().split('e');
    const sign = exp[0] === '-' ? '-' : '+';
    const digits = exp.replace(/^[+-]/, '').padStart(2, '0');
    return `${mant}e${sign}${digits}`;
  }
  const s = String(n);
  return Number.isInteger(n) ? `${s}.0` : s;
}

/** A JSON value whose numbers have been kept as their source text (see parseJsonKeepNumbers). */
export type NumberLexeme = { $num: string };

export function isNumberLexeme(v: unknown): v is NumberLexeme {
  return typeof v === 'object' && v !== null && typeof (v as NumberLexeme).$num === 'string';
}

const NUM_TAG = '\u0000#num#';

/**
 * JSON.parse that keeps each number's source text, because Python's str() of a parsed JSON
 * number depends on how it was written (1394.0 stays "1394.0", 1394 stays "1394").
 */
export function parseJsonKeepNumbers(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    const tagged = raw.replace(
      /("(?:[^"\\]|\\.)*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
      (m, str: string | undefined, num: string | undefined) => (str !== undefined ? str : JSON.stringify(NUM_TAG + num)),
    );
    return JSON.parse(tagged, (_k, v) =>
      typeof v === 'string' && v.startsWith(NUM_TAG) ? ({ $num: v.slice(NUM_TAG.length) } satisfies NumberLexeme) : v,
    );
  } catch {
    return null;
  }
}

/** Python's str() of a value that came from json.loads. */
export function pyStr(v: unknown): string {
  if (isNumberLexeme(v)) {
    const lex = v.$num;
    if (/^-?\d+$/.test(lex)) return lex === '-0' ? '0' : lex;
    return pyFloatRepr(Number(lex));
  }
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : pyFloatRepr(v);
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (v === null || v === undefined) return 'None';
  return String(v);
}

/** Python truthiness of a json.loads value. */
export function pyTruthy(v: unknown): boolean {
  if (isNumberLexeme(v)) return Number(v.$num) !== 0;
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === 'object') return Object.keys(v).length > 0;
  return !!v;
}

/**
 * Minimal ElementTree-style serialiser. Elements are written in the order they are added;
 * an element with no text and no children is written as `<tag attr="..." />`, like ET.
 * Namespace prefixes that are actually used are recorded so the root can declare only those.
 */
export class XmlWriter {
  private parts: string[] = [];
  readonly prefixes = new Set<string>();

  private note(tag: string, attrs?: Attrs) {
    const i = tag.indexOf(':');
    if (i > 0) this.prefixes.add(tag.slice(0, i));
    if (attrs) {
      for (const [k] of attrs) {
        const j = k.indexOf(':');
        if (j > 0) this.prefixes.add(k.slice(0, j));
      }
    }
  }

  private attrs(attrs?: Attrs): string {
    if (!attrs || !attrs.length) return '';
    let s = '';
    for (const [k, v] of attrs) s += ` ${k}="${escapeAttr(v)}"`;
    return s;
  }

  /** Element with optional text and no children. Empty or missing text gives a short tag. */
  leaf(tag: string, text?: string | null, attrs?: Attrs): this {
    this.note(tag, attrs);
    if (text) this.parts.push(`<${tag}${this.attrs(attrs)}>${escapeText(text)}</${tag}>`);
    else this.parts.push(`<${tag}${this.attrs(attrs)} />`);
    return this;
  }

  /** Opening tag of an element that will have children (always written in long form). */
  open(tag: string, attrs?: Attrs): this {
    this.note(tag, attrs);
    this.parts.push(`<${tag}${this.attrs(attrs)}>`);
    return this;
  }

  close(tag: string): this {
    this.parts.push(`</${tag}>`);
    return this;
  }

  toString(): string {
    return this.parts.join('');
  }
}

export type Attrs = [string, string][];
