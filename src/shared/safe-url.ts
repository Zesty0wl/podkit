/**
 * URL checks shared by the public site, the show-notes sanitiser and the admin's Markdown renderer.
 * Only http(s) URLs, site-relative paths and (where allowed) mailto: and #fragment links pass.
 */

/** What a browser's URL parser actually sees: tabs and newlines anywhere are ignored, as are leading/trailing controls and spaces. */
export function normaliseUrl(url: string): string {
  return url.replace(/[\t\n\r]/g, '').replace(/^[\u0000- ]+|[\u0000- ]+$/g, '');
}

/**
 * True for `/path` but not for protocol-relative forms such as `//evil.example` or `/\evil.example`
 * (browsers treat a backslash like a slash in http(s) URLs).
 */
export function isSiteRelative(url: string): boolean {
  return url.startsWith('/') && !/^\/[/\\]/.test(url);
}

/** Returns the normalised URL when it is safe for an href/src, else null. */
export function safeLink(url: string | null | undefined, opts: { mailto?: boolean; fragment?: boolean } = {}): string | null {
  if (!url) return null;
  const u = normaliseUrl(url);
  if (/^https?:\/\//i.test(u)) return u;
  if (isSiteRelative(u)) return u;
  if (opts.mailto && /^mailto:/i.test(u)) return u;
  if (opts.fragment && u.startsWith('#')) return u;
  return null;
}
