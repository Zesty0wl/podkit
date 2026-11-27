import { AiError } from './types';

export const TRANSIENT_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const TRANSIENT_MARKERS = [
  'overloaded',
  'rate limit',
  'rate_limit',
  'temporarily unavailable',
  'timeout',
  'timed out',
  'connection error',
  'connection reset',
  'network connection lost',
];

/** Whether retrying a failed provider call can reasonably succeed. */
export function isTransientAiError(err: unknown): boolean {
  if (err instanceof AiError) {
    if (err.transient) return true;
    if (err.status !== null && TRANSIENT_STATUS.has(err.status)) return true;
  }
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  return TRANSIENT_MARKERS.some((m) => msg.includes(m));
}

/** Build an AiError from a failed HTTP response, using the provider's error message when present. */
export async function errorFromResponse(res: Response, provider: string): Promise<AiError> {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const j = JSON.parse(text) as { error?: { message?: string; type?: string } | string };
      detail = typeof j.error === 'string' ? j.error : j.error?.message || j.error?.type || '';
    } catch {
      detail = text.slice(0, 300);
    }
  } catch {
    /* body unreadable */
  }
  const status = res.status;
  const msg = `${provider} HTTP ${status}${detail ? `: ${detail}` : ''}`;
  return new AiError(msg, status, TRANSIENT_STATUS.has(status) || /overloaded/i.test(detail));
}
