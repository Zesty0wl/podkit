/** Token prices (USD per million input/output tokens) for cost estimates in the Zen history. */

type Price = readonly [input: number, output: number];

const OPENAI: Record<string, Price> = {
  'gpt-5.2': [1.75, 14.0],
  'gpt-5.2-pro': [21.0, 168.0],
  'gpt-5-mini': [0.25, 2.0],
  'gpt-5-nano': [0.05, 0.4],
};

// Longest prefix wins, so 'claude-opus-5-5' beats 'claude-opus-5'.
const ANTHROPIC: Record<string, Price> = {
  'claude-fable-5-2': [8.0, 40.0],
  'claude-fable-5-1': [10.0, 50.0],
  'claude-fable-5': [10.0, 50.0],
  'claude-mythos-5-2': [8.0, 40.0],
  'claude-mythos-5-1': [10.0, 50.0],
  'claude-mythos-5': [10.0, 50.0],
  'claude-opus-5-5': [4.0, 20.0],
  'claude-opus-5': [5.0, 25.0],
  'claude-opus-4-8': [5.0, 25.0],
  'claude-opus-4-7': [5.0, 25.0],
  'claude-opus-4-6': [5.0, 25.0],
  'claude-opus-4-5': [5.0, 25.0],
  'claude-opus-4-1': [15.0, 75.0],
  'claude-opus-4-0': [15.0, 75.0],
  'claude-opus-4': [15.0, 75.0],
  'claude-sonnet-5-5': [2.0, 10.0],
  'claude-sonnet-5': [2.0, 10.0],
  'claude-sonnet-4-6': [3.0, 15.0],
  'claude-sonnet-4-5': [3.0, 15.0],
  'claude-sonnet-4': [3.0, 15.0],
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-haiku-4-5': [1.0, 5.0],
  'claude-haiku-3-5': [0.8, 4.0],
  'claude-haiku-3': [0.25, 1.25],
};

const FALLBACK: Price = [3.0, 15.0];

function byPrefix(table: Record<string, Price>, id: string): Price | null {
  const base = id.replace(/-\d{8}$/, '').replace(/-\d{4}-\d{2}-\d{2}$/, '');
  if (table[base]) return table[base];
  let best: string | null = null;
  for (const k of Object.keys(table)) {
    if ((base === k || base.startsWith(k + '-')) && (!best || k.length > best.length)) best = k;
  }
  return best ? table[best] : null;
}

export function modelPrice(model: string): Price {
  const id = (model || '').toLowerCase();
  if (id.startsWith('claude-')) return byPrefix(ANTHROPIC, id) ?? FALLBACK;
  return OPENAI[id] ?? byPrefix(OPENAI, id) ?? FALLBACK;
}

/** Estimated cost of a call in USD. */
export function calculateCost(model: string, inputTokens: number, outputTokens: number): number {
  const [i, o] = modelPrice(model);
  return (inputTokens / 1_000_000) * i + (outputTokens / 1_000_000) * o;
}

export function formatCost(usd: number): string {
  return `$${usd.toFixed(4)}`;
}
