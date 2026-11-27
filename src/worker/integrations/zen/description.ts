/**
 * Episode descriptions written by the AI: turn the model's output into safe show-notes HTML and
 * keep the "Hosts / Duration / Release" metadata block accurate.
 */

const ALLOWED = new Set(['p', 'br', 'strong', 'b', 'em', 'i', 'u', 'ul', 'ol', 'li', 'h2', 'h3', 'h4', 'a', 'blockquote']);
const DROP_WITH_CONTENT = new Set(['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'svg', 'math', 'head', 'title']);
const SAFE_HREF = /^(https?:\/\/|mailto:)/i;

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Strip a ```html fence and any document wrapper the model added. */
function unwrap(text: string): string {
  let t = text.trim();
  const fence = /^```[a-z]*\s*\n([\s\S]*?)\n```\s*$/i.exec(t);
  if (fence) t = fence[1].trim();
  return t.replace(/<!doctype[^>]*>/gi, '').trim();
}

export function looksLikeHtml(text: string): boolean {
  return /<(p|h[1-6]|ul|ol|li|strong|em|br|div|a)\b[^>]*>/i.test(text);
}

/** Plain text -> paragraphs; single newlines become <br>. */
export function plainToHtml(text: string): string {
  return text
    .trim()
    .split(/\n{2,}/)
    .map((para) => para.trim())
    .filter(Boolean)
    .map((para) => `<p>${escapeHtml(para).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

/** Allow-list sanitiser for model-written HTML (runs in the Worker with HTMLRewriter). */
export async function sanitiseHtml(html: string): Promise<string> {
  const rewriter = new HTMLRewriter()
    .on('*', {
      element(el) {
        const tag = el.tagName.toLowerCase();
        if (DROP_WITH_CONTENT.has(tag)) {
          el.remove();
          return;
        }
        if (!ALLOWED.has(tag)) {
          el.removeAndKeepContent();
          return;
        }
        const names = [...el.attributes].map(([n]) => n);
        for (const n of names) {
          if (tag === 'a' && n === 'href') continue;
          el.removeAttribute(n);
        }
        if (tag === 'a') {
          const href = (el.getAttribute('href') ?? '').trim();
          if (!SAFE_HREF.test(href)) el.removeAttribute('href');
          else el.setAttribute('rel', 'noopener');
        }
      },
      comments(c) {
        c.remove();
      },
    });
  const out = await rewriter.transform(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })).text();
  return out.replace(/<\/?(html|body)>/gi, '').trim();
}

/** Model output -> show-notes HTML. */
export async function descriptionToHtml(text: string): Promise<string> {
  const t = unwrap(text);
  return looksLikeHtml(t) ? sanitiseHtml(t) : plainToHtml(t);
}

/** '~94 minutes' from a duration in seconds, or null if unknown. */
export function durationLabel(seconds: number | null | undefined): string | null {
  if (!seconds || seconds <= 0) return null;
  return `~${Math.max(1, Math.round(seconds / 60))} minutes`;
}

/** '22 June 2026' for a live or scheduled episode, else 'Not scheduled'. */
export function releaseLabel(publishedAt: string | null | undefined, status: string, tz = 'Europe/London'): string {
  if (publishedAt && (status === 'published' || status === 'scheduled')) {
    const d = new Date(publishedAt);
    if (!Number.isNaN(d.getTime())) return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: tz });
  }
  return 'Not scheduled';
}

/**
 * Replace the values after <strong>Duration:</strong> and <strong>Release:</strong> in a
 * description's metadata block, leaving everything else alone. No-op when a label isn't present.
 * Call it when an episode is scheduled or published so "Release: Not scheduled" doesn't stick.
 */
export function correctMetadataBlock(html: string, values: { duration?: string | null; release?: string | null }): { html: string; changed: boolean } {
  if (!html) return { html, changed: false };
  let out = html;
  let changed = false;
  for (const [label, value] of [
    ['Duration', values.duration],
    ['Release', values.release],
  ] as const) {
    if (!value) continue;
    const re = new RegExp(`(<strong>${label}:</strong>)[^<]*`, 'g');
    const next = out.replace(re, (_m, tag: string) => `${tag} ${escapeHtml(value)}`);
    if (next !== out) changed = true;
    out = next;
  }
  return { html: out, changed };
}

/** Correct an episode description's metadata block from the episode's real data. */
export function correctEpisodeDescription(
  ep: { description: string; duration_seconds: number; published_at: string | null; status: string },
  tz?: string,
): { html: string; changed: boolean } {
  return correctMetadataBlock(ep.description || '', {
    duration: durationLabel(ep.duration_seconds),
    release: releaseLabel(ep.published_at, ep.status, tz),
  });
}
