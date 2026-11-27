/**
 * /api/mcp: MCP server settings for admins (enable switch, API tokens, client setup snippets).
 *
 *   GET    /api/mcp              settings, tokens, users who can own tokens, tools, client snippets
 *   PUT    /api/mcp/settings     { enabled }
 *   POST   /api/mcp/tokens       { name, user_id?, read_only? } -> { token, raw_token } (raw shown once)
 *   DELETE /api/mcp/tokens/:id   revoke
 *
 * Token management needs a signed-in admin in the browser: an API token can't mint or revoke tokens.
 */
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../lib/auth';
import { all, first, run } from '../lib/db';
import { badRequest, forbidden, jsonBody, notFound } from '../lib/http';
import { logEvent } from '../lib/events';
import { getMcpSettings, issueToken, setMcpEnabled } from './tokens';
import { toolGroups } from './tools';
import { SUPPORTED_VERSIONS } from './server';

export interface McpTokenRow {
  id: number;
  name: string;
  token_prefix: string;
  read_only: boolean;
  last_used_at: string | null;
  created_at: string;
  user: { id: number; username: string; role: string; is_active: boolean } | null;
}

export interface McpClientSnippet {
  id: string;
  label: string;
  lang: 'bash' | 'jsonc';
  /** Contains {{endpoint}} and {{token}} placeholders. */
  template: string;
}

const CLIENTS: McpClientSnippet[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    lang: 'bash',
    template: 'claude mcp add --transport http podkit {{endpoint}} --header "Authorization: Bearer {{token}}"',
  },
  {
    id: 'json',
    label: 'Other clients (JSON config)',
    lang: 'jsonc',
    template: JSON.stringify(
      { mcpServers: { podkit: { type: 'http', url: '{{endpoint}}', headers: { Authorization: 'Bearer {{token}}' } } } },
      null,
      2,
    ),
  },
  {
    id: 'mcp-remote',
    label: 'Clients that only run local (stdio) servers',
    lang: 'bash',
    template: 'npx mcp-remote {{endpoint}} --header "Authorization: Bearer {{token}}"',
  },
];

function requireBrowserSession(c: Context<AppEnv>) {
  if (c.var.authMethod === 'token') forbidden('Manage MCP tokens from the admin console');
}

export const mcpAdminApi = new Hono<AppEnv>()
  .use('*', requireRole('admin'))
  .get('/', async (c) => {
    const settings = await getMcpSettings(c.env.DB);
    const rows = await all<{
      id: number;
      name: string;
      token_prefix: string;
      read_only: number;
      last_used_at: string | null;
      created_at: string;
      user_id: number;
      username: string | null;
      role: string | null;
      is_active: number | null;
    }>(
      c.env.DB,
      `SELECT t.id, t.name, t.token_prefix, t.read_only, t.last_used_at, t.created_at, t.user_id,
              u.username, u.role, u.is_active
         FROM api_tokens t LEFT JOIN users u ON u.id = t.user_id
        WHERE t.revoked = 0 ORDER BY t.created_at DESC, t.id DESC`,
    );
    const users = await all<{ id: number; username: string; role: string }>(
      c.env.DB,
      `SELECT id, username, role FROM users WHERE is_active = 1 ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, username`,
    );
    const tokens: McpTokenRow[] = rows.map((r) => ({
      id: r.id,
      name: r.name,
      token_prefix: r.token_prefix,
      read_only: !!r.read_only,
      last_used_at: r.last_used_at,
      created_at: r.created_at,
      user: r.username ? { id: r.user_id, username: r.username, role: r.role!, is_active: !!r.is_active } : null,
    }));
    return c.json({
      enabled: !!settings.enabled,
      endpoint: `${new URL(c.req.url).origin}/mcp`,
      protocol_versions: SUPPORTED_VERSIONS,
      tokens,
      users,
      tool_groups: toolGroups(),
      clients: CLIENTS,
    });
  })
  .put('/settings', async (c) => {
    requireBrowserSession(c);
    const body = await jsonBody<{ enabled?: unknown }>(c.req);
    if (typeof body.enabled !== 'boolean') badRequest('enabled must be true or false');
    await setMcpEnabled(c.env.DB, body.enabled);
    await logEvent(c.env.DB, 'mcp', `MCP server ${body.enabled ? 'enabled' : 'disabled'}`, { userId: c.var.user!.id });
    return c.json({ enabled: body.enabled });
  })
  .post('/tokens', async (c) => {
    requireBrowserSession(c);
    const body = await jsonBody<{ name?: unknown; user_id?: unknown; read_only?: unknown }>(c.req);
    const name = String(body.name ?? '').trim().slice(0, 100) || 'MCP client';
    const userId = body.user_id === undefined || body.user_id === null || body.user_id === '' ? c.var.user!.id : Number(body.user_id);
    if (!Number.isInteger(userId)) badRequest('user_id must be a user id');
    const owner = await first<{ id: number; username: string; role: string; is_active: number }>(
      c.env.DB,
      'SELECT id, username, role, is_active FROM users WHERE id = ?',
      userId,
    );
    if (!owner || !owner.is_active) badRequest('Choose an active user for the token');
    const readOnly = body.read_only === true;
    const issued = await issueToken(c.env.DB, owner.id, name, readOnly);
    await logEvent(c.env.DB, 'mcp', `MCP token "${name}" created for ${owner.username}${readOnly ? ' (read-only)' : ''}`, {
      userId: c.var.user!.id,
      data: { tokenId: issued.id, prefix: issued.prefix },
    });
    const token: McpTokenRow = {
      id: issued.id,
      name,
      token_prefix: issued.prefix,
      read_only: readOnly,
      last_used_at: null,
      created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      user: { id: owner.id, username: owner.username, role: owner.role, is_active: true },
    };
    return c.json({ token, raw_token: issued.token }, 201);
  })
  .delete('/tokens/:id', async (c) => {
    requireBrowserSession(c);
    const id = Number(c.req.param('id'));
    const tok = await first<{ id: number; name: string }>(c.env.DB, 'SELECT id, name FROM api_tokens WHERE id = ? AND revoked = 0', id);
    if (!tok) notFound('Token not found');
    await run(c.env.DB, 'UPDATE api_tokens SET revoked = 1 WHERE id = ?', id);
    await logEvent(c.env.DB, 'mcp', `MCP token "${tok.name}" revoked`, { userId: c.var.user!.id, data: { tokenId: id } });
    return c.json({ ok: true });
  });
