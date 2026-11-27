/** Shared helpers for the Zen and transcript tests (not a test file itself). */
import { env } from 'cloudflare:test';
import type { WorkflowStep } from 'cloudflare:workers';
import { sha256Hex } from '../src/worker/lib/crypto';

let seq = 0;

/** Create a user and a session; returns headers for cookie-authenticated same-origin requests. */
export async function sessionHeaders(role: 'admin' | 'editor' | 'report' = 'admin'): Promise<Record<string, string>> {
  seq++;
  const name = `u${seq}-${role}-${crypto.randomUUID().slice(0, 6)}`;
  const user = await env.DB.prepare('INSERT INTO users (username, email, role) VALUES (?, ?, ?) RETURNING id').bind(name, `${name}@example.test`, role).first<{ id: number }>();
  const token = `tok-${crypto.randomUUID()}`;
  await env.DB.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)').bind(await sha256Hex(token), user!.id, '2099-01-01T00:00:00Z').run();
  return { Cookie: `pk_session=${token}`, 'Sec-Fetch-Site': 'same-origin' };
}

export async function insertEpisode(fields: Partial<Record<string, string | number | null>> = {}): Promise<number> {
  seq++;
  const slug = (fields.slug as string) ?? `ep-${seq}-${crypto.randomUUID().slice(0, 6)}`;
  const row = {
    title: `Episode ${seq}`,
    slug,
    guid: `guid-${slug}`,
    status: 'published',
    published_at: '2026-10-01T09:00:00Z',
    duration_seconds: 3600,
    ...fields,
  };
  const cols = Object.keys(row);
  const r = await env.DB.prepare(`INSERT INTO episodes (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`)
    .bind(...cols.map((c) => (row as Record<string, unknown>)[c] as string | number | null))
    .first<{ id: number }>();
  return r!.id;
}

/** A WorkflowStep stand-in that runs every step inline and delivers events immediately. */
export function fakeStep(opts: { waitForEvent?: () => Promise<unknown> } = {}): WorkflowStep & { names: string[] } {
  const names: string[] = [];
  const step = {
    names,
    do: async (name: string, a: unknown, b?: unknown) => {
      names.push(name);
      const fn = (typeof a === 'function' ? a : b) as (ctx: unknown) => Promise<unknown>;
      return fn({ attempt: 1 });
    },
    sleep: async () => undefined,
    sleepUntil: async () => undefined,
    waitForEvent: async (name: string) => {
      names.push(name);
      if (opts.waitForEvent) return opts.waitForEvent();
      return { payload: { status: 'completed' }, timestamp: new Date(), type: 'transcript' };
    },
  };
  return step as unknown as WorkflowStep & { names: string[] };
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function sse(events: Record<string, unknown>[]): Response {
  const body = events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** A typical successful Claude stream. */
export function claudeStream(text: string, opts: { model?: string; input?: number; output?: number; stop?: string } = {}): Response {
  return sse([
    { type: 'message_start', message: { id: 'msg_1', model: opts.model ?? 'claude-opus-5-5', usage: { input_tokens: opts.input ?? 1200, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.slice(0, 5) } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.slice(5) } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: opts.stop ?? 'end_turn' }, usage: { output_tokens: opts.output ?? 345 } },
    { type: 'message_stop' },
  ]);
}

export const noProgress = async () => undefined;
