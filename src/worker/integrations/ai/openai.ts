/** OpenAI Responses API over fetch (no SDK). */
import type { AiResult, GenerateRequest, ModelInfo } from './types';
import { errorFromResponse } from './errors';

const API = 'https://api.openai.com/v1';

/** Reasoning tokens count against max_output_tokens on GPT-5.x/o-series; leave room for them. */
export const OPENAI_REASONING_HEADROOM = 8000;

function isReasoningModel(model: string): boolean {
  return /^(gpt-5|o\d)/i.test(model);
}

export function buildOpenAiBody(req: GenerateRequest): Record<string, unknown> {
  // effort is a Claude setting; OpenAI models keep their own defaults.
  const body: Record<string, unknown> = {
    model: req.model,
    input: req.prompt,
    max_output_tokens: req.maxTokens + (isReasoningModel(req.model) ? OPENAI_REASONING_HEADROOM : 0),
  };
  if (req.system) body.instructions = req.system;
  return body;
}

interface ResponsesPayload {
  status?: string;
  model?: string;
  incomplete_details?: { reason?: string } | null;
  output_text?: string;
  output?: { type?: string; text?: string; content?: { type?: string; text?: string }[] }[];
  usage?: { input_tokens?: number; output_tokens?: number; output_tokens_details?: { reasoning_tokens?: number } };
}

export function parseOpenAiResponse(r: ResponsesPayload, model: string): AiResult {
  let text = '';
  for (const item of r.output ?? []) {
    if (item.type === 'message') {
      for (const c of item.content ?? []) if (c.type === 'output_text' || typeof c.text === 'string') text += c.text ?? '';
    } else if (typeof item.text === 'string') {
      text += item.text;
    }
  }
  if (!text && r.output_text) text = r.output_text;
  const reason = r.incomplete_details?.reason;
  return {
    text,
    model,
    inputTokens: r.usage?.input_tokens ?? 0,
    outputTokens: r.usage?.output_tokens ?? 0,
    reasoningTokens: r.usage?.output_tokens_details?.reasoning_tokens ?? 0,
    truncated: r.status === 'incomplete' && (!reason || reason === 'max_output_tokens' || reason === 'max_tokens'),
  };
}

export async function openAiGenerate(apiKey: string, req: GenerateRequest): Promise<AiResult> {
  const res = await fetch(`${API}/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(buildOpenAiBody(req)),
  });
  if (!res.ok) throw await errorFromResponse(res, 'OpenAI');
  return parseOpenAiResponse((await res.json()) as ResponsesPayload, req.model);
}

/** 'gpt-5.2-pro' -> 'GPT-5.2 Pro', 'o3-mini' -> 'O3 Mini'. */
export function humaniseOpenAiId(id: string): string {
  const parts = id.split('-').map((p) => {
    const low = p.toLowerCase();
    if (low === 'gpt') return 'GPT';
    if (low === 'chatgpt') return 'ChatGPT';
    if (/^o\d+$/i.test(p)) return p.toUpperCase();
    if (/^\d/.test(p)) return p;
    return p.charAt(0).toUpperCase() + p.slice(1);
  });
  if (parts.length >= 2 && (parts[0] === 'GPT' || parts[0] === 'ChatGPT')) {
    return `${parts[0]}-${parts[1]} ${parts.slice(2).join(' ')}`.trim();
  }
  return parts.join(' ');
}

function sortKey(id: string): [number, number, number, string] {
  const m = id.toLowerCase();
  const family = m.includes('pro') ? 0 : m.startsWith('o') && !m.startsWith('chatgpt') ? 1 : m.startsWith('gpt-5') ? 2 : m.startsWith('gpt-4') ? 3 : m.startsWith('chatgpt') ? 4 : 5;
  const size = m.includes('nano') ? 2 : m.includes('mini') ? 1 : 0;
  const v = /(\d+(?:\.\d+)?)/.exec(m);
  return [family, size, v ? -parseFloat(v[1]) : 0, m];
}

export function filterOpenAiModels(ids: string[]): ModelInfo[] {
  const exclude = ['embedding', 'whisper', 'tts', 'audio', 'realtime', 'image', 'dall-e', 'moderation', 'transcribe', 'search', 'computer-use', 'codex'];
  const include = ['gpt-', 'o1', 'o3', 'o4', 'chatgpt-'];
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  // Aliases before dated snapshots so the snapshot check sees them.
  for (const id of [...ids].sort((a, b) => a.length - b.length)) {
    const low = id.toLowerCase();
    if (!include.some((p) => low.startsWith(p)) || exclude.some((s) => low.includes(s))) continue;
    const alias = id.replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-\d{8}$/, '');
    if (alias !== id && seen.has(alias)) continue;
    seen.add(id);
    out.push({ id, name: humaniseOpenAiId(id) });
  }
  return out.sort((a, b) => {
    const ka = sortKey(a.id);
    const kb = sortKey(b.id);
    for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return (ka[i] as number) - (kb[i] as number);
    return ka[3] < kb[3] ? -1 : ka[3] > kb[3] ? 1 : 0;
  });
}

export async function openAiListModels(apiKey: string): Promise<ModelInfo[]> {
  const res = await fetch(`${API}/models`, { headers: { authorization: `Bearer ${apiKey}` } });
  if (!res.ok) throw await errorFromResponse(res, 'OpenAI');
  const data = (await res.json()) as { data?: { id: string }[] };
  return filterOpenAiModels((data.data ?? []).map((m) => m.id));
}

export async function openAiTest(apiKey: string): Promise<void> {
  const res = await fetch(`${API}/models`, { headers: { authorization: `Bearer ${apiKey}` } });
  if (!res.ok) throw await errorFromResponse(res, 'OpenAI');
}
