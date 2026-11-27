/**
 * Anthropic Messages API over fetch (no SDK). Requests stream (SSE) so long reports with
 * thinking never hit a non-streaming timeout; the stream is folded into one AiResult.
 */
import { AiError, type AiResult, type GenerateRequest, type ModelInfo } from './types';
import { errorFromResponse } from './errors';

const API = 'https://api.anthropic.com/v1';
const VERSION = '2026-10-21';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Extra output budget for models that think by default: thinking shares max_tokens with the answer. */
export const ANTHROPIC_THINKING_HEADROOM = 16000;

// Claude models that accept output_config.effort (older ones reject it with a 400).
const EFFORT_MARKERS = ['opus-4-6', 'opus-4-7', 'opus-4-8', 'opus-5', 'sonnet-4-6', 'sonnet-5', 'haiku-5', 'fable', 'mythos'];
// Models that support server-side refusal fallbacks (`fallbacks: "default"`).
const FALLBACK_MARKERS = ['fable', 'mythos', 'opus-5', 'sonnet-5-5'];

export function supportsEffort(model: string): boolean {
  const m = (model || '').toLowerCase();
  return EFFORT_MARKERS.some((k) => m.includes(k));
}

export function supportsFallbacks(model: string): boolean {
  const m = (model || '').toLowerCase();
  return FALLBACK_MARKERS.some((k) => m.includes(k));
}

function headers(apiKey: string, beta?: string): HeadersInit {
  const h: Record<string, string> = {
    'x-api-key': apiKey,
    'anthropic-version': VERSION,
    'content-type': 'application/json',
  };
  if (beta) h['anthropic-beta'] = beta;
  return h;
}

/** Request body for /v1/messages. Exported for tests. */
export function buildAnthropicBody(req: GenerateRequest, withFallbacks: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    // max_tokens is only a ceiling: give thinking room so the answer isn't cut short.
    max_tokens: req.maxTokens + ANTHROPIC_THINKING_HEADROOM,
    stream: true,
    messages: [{ role: 'user', content: req.prompt }],
  };
  if (req.system) body.system = req.system;
  if (req.effort && supportsEffort(req.model)) body.output_config = { effort: req.effort };
  if (withFallbacks) body.fallbacks = 'default';
  return body;
}

interface StreamState {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  stopReason: string | null;
  servedBy?: string;
  blockTypes: Map<number, string>;
}

function applyEvent(st: StreamState, ev: Record<string, any>): void {
  switch (ev.type) {
    case 'message_start': {
      const m = ev.message ?? {};
      if (m.model) st.model = m.model;
      const u = m.usage ?? {};
      st.inputTokens = Math.max(st.inputTokens, (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0));
      st.outputTokens = Math.max(st.outputTokens, u.output_tokens ?? 0);
      break;
    }
    case 'content_block_start': {
      const b = ev.content_block ?? {};
      st.blockTypes.set(ev.index, b.type);
      if (b.type === 'fallback') {
        // A declined model's partial answer is discarded; the fallback model starts again.
        st.text = '';
        st.servedBy = b.to?.model ?? st.servedBy;
      } else if (b.type === 'text' && typeof b.text === 'string') {
        st.text += b.text;
      }
      break;
    }
    case 'content_block_delta': {
      const d = ev.delta ?? {};
      if (d.type === 'text_delta' && st.blockTypes.get(ev.index) !== 'thinking') st.text += d.text ?? '';
      break;
    }
    case 'message_delta': {
      if (ev.delta?.stop_reason) st.stopReason = ev.delta.stop_reason;
      const u = ev.usage ?? {};
      if (typeof u.output_tokens === 'number') st.outputTokens = Math.max(st.outputTokens, u.output_tokens);
      const inTok = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      if (inTok) st.inputTokens = Math.max(st.inputTokens, inTok);
      break;
    }
    case 'error': {
      const e = ev.error ?? {};
      const type = String(e.type ?? 'error');
      const transient = /overloaded|rate_limit|api_error|timeout/.test(type);
      throw new AiError(`Anthropic stream error: ${e.message ?? type}`, transient && type.includes('overloaded') ? 529 : null, transient);
    }
  }
}

/** Fold an SSE body into the final result. Exported for tests. */
export async function readAnthropicStream(body: ReadableStream<Uint8Array>, requestedModel: string): Promise<AiResult> {
  const st: StreamState = { text: '', model: requestedModel, inputTokens: 0, outputTokens: 0, stopReason: null, blockTypes: new Map() };
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  const flush = (chunk: string) => {
    const data = chunk
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') return;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    applyEvent(st, ev);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value.replace(/\r\n/g, '\n');
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      flush(buf.slice(0, i));
      buf = buf.slice(i + 2);
    }
  }
  if (buf.trim()) flush(buf);
  return {
    text: st.text,
    model: requestedModel,
    servedBy: st.servedBy ?? (st.model !== requestedModel ? st.model : undefined),
    inputTokens: st.inputTokens,
    outputTokens: st.outputTokens,
    reasoningTokens: 0,
    truncated: st.stopReason === 'max_tokens',
    refused: st.stopReason === 'refusal',
  };
}

export async function anthropicGenerate(apiKey: string, req: GenerateRequest): Promise<AiResult> {
  const send = (withFallbacks: boolean) =>
    fetch(`${API}/messages`, {
      method: 'POST',
      headers: headers(apiKey, withFallbacks ? FALLBACK_BETA : undefined),
      body: JSON.stringify(buildAnthropicBody(req, withFallbacks)),
    });

  let withFallbacks = supportsFallbacks(req.model);
  let res = await send(withFallbacks);
  if (res.status === 400 && withFallbacks) {
    // An account or model that doesn't accept server-side fallbacks: retry without them.
    const err = await errorFromResponse(res, 'Anthropic');
    if (!/fallback/i.test(err.message)) throw err;
    withFallbacks = false;
    res = await send(false);
  }
  if (!res.ok || !res.body) throw await errorFromResponse(res, 'Anthropic');
  return readAnthropicStream(res.body, req.model);
}

export async function anthropicListModels(apiKey: string): Promise<ModelInfo[]> {
  const res = await fetch(`${API}/models?limit=100`, { headers: headers(apiKey) });
  if (!res.ok) throw await errorFromResponse(res, 'Anthropic');
  const data = (await res.json()) as { data?: { id: string; display_name?: string; lifecycle?: { status?: string } }[] };
  const families = ['fable', 'mythos', 'opus', 'sonnet', 'haiku'];
  const models = (data.data ?? [])
    .filter((m) => families.some((f) => m.id.includes(f)))
    .filter((m) => m.lifecycle?.status !== 'deprecated')
    .map((m) => ({ id: m.id, name: m.display_name || m.id }));
  const familyOf = (id: string) => families.findIndex((f) => id.includes(f));
  return models.sort((a, b) => familyOf(a.id) - familyOf(b.id) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

export async function anthropicTest(apiKey: string): Promise<void> {
  const res = await fetch(`${API}/models?limit=1`, { headers: headers(apiKey) });
  if (!res.ok) throw await errorFromResponse(res, 'Anthropic');
}
