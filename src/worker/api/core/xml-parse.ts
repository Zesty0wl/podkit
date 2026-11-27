/**
 * Minimal, forgiving XML parser for RSS feeds (workerd has no DOMParser). Handles elements,
 * attributes, text, CDATA, comments, processing instructions, doctype and entities. Element names
 * keep their namespace prefix as written (e.g. "itunes:image").
 */
import { decodeEntities } from './text';

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

export function parseXml(src: string): XmlNode {
  const root: XmlNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  const s = src.replace(/^﻿/, '');
  let i = 0;
  const n = s.length;
  while (i < n) {
    const lt = s.indexOf('<', i);
    const top = stack[stack.length - 1];
    if (lt < 0) {
      top.text += decodeEntities(s.slice(i));
      break;
    }
    if (lt > i) top.text += decodeEntities(s.slice(i, lt));
    if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9);
      top.text += s.slice(lt + 9, end < 0 ? n : end);
      i = end < 0 ? n : end + 3;
    } else if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
    } else if (s.startsWith('<?', lt)) {
      const end = s.indexOf('?>', lt + 2);
      i = end < 0 ? n : end + 2;
    } else if (s.startsWith('<!', lt)) {
      // DOCTYPE (may contain an internal subset in brackets)
      let depth = 0;
      let j = lt + 2;
      for (; j < n; j++) {
        if (s[j] === '[') depth++;
        else if (s[j] === ']') depth--;
        else if (s[j] === '>' && depth <= 0) break;
      }
      i = j + 1;
    } else if (s[lt + 1] === '/') {
      const end = s.indexOf('>', lt);
      const name = s.slice(lt + 2, end < 0 ? n : end).trim();
      // Pop to the matching element (tolerates unclosed tags).
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
      i = end < 0 ? n : end + 1;
    } else {
      // Start tag: find the closing '>' outside quotes.
      let j = lt + 1;
      let quote = '';
      for (; j < n; j++) {
        const ch = s[j];
        if (quote) {
          if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '>') break;
      }
      let inner = s.slice(lt + 1, j);
      const selfClosing = inner.endsWith('/');
      if (selfClosing) inner = inner.slice(0, -1);
      const m = /^([^\s/>]+)/.exec(inner);
      if (!m) {
        top.text += '<';
        i = lt + 1;
        continue;
      }
      const node: XmlNode = { name: m[1], attrs: {}, children: [], text: '' };
      const attrRe = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
      let a: RegExpExecArray | null;
      const rest = inner.slice(m[1].length);
      while ((a = attrRe.exec(rest))) node.attrs[a[1]] = decodeEntities(a[3] ?? a[4] ?? a[5] ?? '');
      top.children.push(node);
      if (!selfClosing) stack.push(node);
      i = j + 1;
    }
  }
  return root;
}

/** First direct child with one of the given names. */
export function child(node: XmlNode | undefined, ...names: string[]): XmlNode | undefined {
  return node?.children.find((c) => names.includes(c.name));
}

export function children(node: XmlNode | undefined, ...names: string[]): XmlNode[] {
  return node ? node.children.filter((c) => names.includes(c.name)) : [];
}

/** Trimmed text of the first matching child. */
export function childText(node: XmlNode | undefined, ...names: string[]): string {
  return child(node, ...names)?.text.trim() ?? '';
}

/** Depth-first search for the first descendant with a name. */
export function find(node: XmlNode, name: string): XmlNode | undefined {
  for (const c of node.children) {
    if (c.name === name) return c;
    const f = find(c, name);
    if (f) return f;
  }
  return undefined;
}
