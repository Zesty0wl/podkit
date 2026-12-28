/** The emails PodKit sends about accounts, through Cloudflare Email Service. */
import { getPodcast } from '../lib/podcast';
import { getSignInConfig, methodsOn, type EmailSettings } from './settings';

export interface Mail {
  subject: string;
  /** Paragraphs of plain text. */
  lines: string[];
  code?: string;
  button?: { label: string; url: string };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

export function render(show: string, m: Mail): { text: string; html: string } {
  const text = [...(m.code ? [m.code] : []), ...m.lines, ...(m.button ? [`${m.button.label}: ${m.button.url}`] : []), `${show} on PodKit`].join('\n\n');
  const p = (s: string) => `<p style="margin:0 0 16px">${esc(s)}</p>`;
  const html = `<!doctype html><html lang="en-GB"><body style="margin:0;padding:32px 16px;background:#f5f5f5">
<div style="max-width:440px;margin:auto;padding:32px;background:#fff;border-radius:12px;font:16px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;color:#1d1d1d">
<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3">${esc(m.subject)}</h1>
${m.code ? `<p style="margin:0 0 16px;font:600 32px/1.2 ui-monospace,Menlo,Consolas,monospace;letter-spacing:6px">${esc(m.code)}</p>` : ''}
${m.lines.map(p).join('\n')}
${m.button ? `<p style="margin:24px 0"><a href="${esc(m.button.url)}" style="display:inline-block;padding:12px 20px;border-radius:8px;background:#1d1d1d;color:#fff;font-weight:600;text-decoration:none">${esc(m.button.label)}</a></p>` : ''}
<p style="margin:24px 0 0;font-size:13px;color:#666">${esc(show)} on PodKit</p>
</div></body></html>`;
  return { text, html };
}

/** Send with the given settings. Throws when Cloudflare refuses. */
export async function sendWith(env: Env, s: EmailSettings, to: string, m: Mail): Promise<void> {
  if (!env.EMAIL || !s.from) throw new Error('Email isn’t set up');
  const show = oneLine((await getPodcast(env.DB)).title) || 'PodKit';
  await env.EMAIL.send({ to, from: { email: s.from, name: show }, subject: oneLine(m.subject), ...render(show, m) });
}

/** Send if email is on. Returns whether it went; a failure is logged, never thrown. */
export async function sendMail(env: Env, to: string, m: Mail): Promise<boolean> {
  const s = await getSignInConfig(env.DB);
  if (!methodsOn(env, s).email) return false;
  try {
    await sendWith(env, s.email, to, m);
    return true;
  } catch (err) {
    console.error(JSON.stringify({ source: 'email', message: 'account email failed', subject: m.subject, error: String(err) }));
    return false;
  }
}
