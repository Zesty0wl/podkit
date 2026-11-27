/**
 * Versioned URLs for the site's static files (served from public/static/site by the asset store).
 * The version is a hash of each file's contents, computed when the Worker is bundled, so a changed
 * file always gets a new URL and the files can be cached for a year.
 */
import css from '../../../public/static/site/site.css?raw';
import js from '../../../public/static/site/site.js?raw';

function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export const SITE_CSS = `/static/site/site.css?v=${fnv1a(css)}`;
export const SITE_JS = `/static/site/site.js?v=${fnv1a(js)}`;
export const PLATFORM_ICON_BASE = '/static/site/platforms/';

/** The one inline script: marks the page as script-enabled before first paint (no layout jump). */
export const INLINE_JS = "document.documentElement.classList.add('js')";
