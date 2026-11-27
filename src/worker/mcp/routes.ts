/**
 * /mcp: Model Context Protocol server (Streamable HTTP, JSON responses, no sessions).
 * Auth: Authorization: Bearer pk_… (tokens from Admin > MCP server). `loadUser` has already run.
 *
 * Order of checks follows Docker PodKit: disabled → 404, foreign Origin → 403, no valid token → 401,
 * then anything other than POST → 405 (no GET stream; no sessions to DELETE).
 */
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types';
import { getPodcast } from '../lib/podcast';
import { ToolContext } from './context';
import { handleMcpPost } from './server';
import { isMcpEnabled } from './tokens';

const MAX_BODY_BYTES = 10 * 1024 * 1024;

async function originAllowed(c: Context<AppEnv>): Promise<boolean> {
  const origin = c.req.header('Origin');
  if (!origin) return true;
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const allowed = new Set([new URL(c.req.url).host.toLowerCase()]);
  try {
    const base = (await getPodcast(c.env.DB)).base_url;
    if (base) allowed.add(new URL(base).host.toLowerCase());
  } catch {
    /* no base_url */
  }
  return allowed.has(host);
}

function unauthorized(message: string): Response {
  return new Response(JSON.stringify({ error: 'unauthorized', error_description: message }), {
    status: 401,
    headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer realm="PodKit MCP"' },
  });
}

export const mcpRoutes = new Hono<AppEnv>();

mcpRoutes.all('/mcp', async (c) => {
  if (!(await isMcpEnabled(c.env.DB))) return c.json({ error: 'MCP server is disabled' }, 404);
  if (!(await originAllowed(c))) {
    return c.json({ jsonrpc: '2.0', error: { code: -32600, message: 'Origin not allowed' } }, 403);
  }
  const user = c.var.user;
  if (!user || c.var.authMethod !== 'token') {
    const auth = c.req.header('Authorization') ?? '';
    return unauthorized(auth.toLowerCase().startsWith('bearer ') ? 'Invalid or revoked token, or its user is inactive' : 'Missing bearer token');
  }
  if (c.req.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  }
  if (Number(c.req.header('Content-Length') || 0) > MAX_BODY_BYTES) {
    return c.json({ jsonrpc: '2.0', error: { code: -32600, message: 'Request too large' } }, 413);
  }

  const ctx = new ToolContext(c.env, user, c.var.readOnly, c.req.url, (p) => c.executionCtx.waitUntil(p));
  const reply = await handleMcpPost({ headers: c.req.raw.headers, body: await c.req.text() }, ctx);
  if (reply.body === null) return new Response(null, { status: reply.status });
  return new Response(JSON.stringify(reply.body), {
    status: reply.status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
});
