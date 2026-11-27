/**
 * MCP JSON-RPC handling for the Streamable HTTP transport (JSON responses only).
 *
 * Dual-era server:
 *   - Modern (2026-07-28): stateless. Every request carries its protocol version in
 *     params._meta["io.modelcontextprotocol/protocolVersion"], mirrored in the MCP-Protocol-Version,
 *     Mcp-Method and Mcp-Name headers. Supports server/discover, tools/list, tools/call, ping.
 *     Results carry resultType and serverInfo; list/discover results carry caching hints.
 *   - Legacy (2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05): initialize handshake (negotiating
 *     down to the client's version), notifications, tools/list, tools/call, ping, empty
 *     resources/prompts lists, and JSON-RPC batches as Docker PodKit accepted them.
 * No sessions are minted in either era, so there is nothing to DELETE and no GET stream.
 */
import { ToolContext } from './context';
import { allows, describeTool, ToolError, UnknownToolError, validateArgs } from './registry';
import { TOOLS, TOOLS_BY_NAME } from './tools';

export const MODERN_VERSIONS = ['2026-07-28'];
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const SUPPORTED_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];
/** Version assumed for legacy requests that omit MCP-Protocol-Version (per the 2025-06-18 spec). */
const DEFAULT_LEGACY_VERSION = '2025-03-26';

export const SERVER_VERSION = '1.0.0';

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPS = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';

export const SERVER_INSTRUCTIONS =
  'PodKit hosts a podcast: its RSS feed, website and download analytics. Start with get_podcast for the show ' +
  '(including its timezone), list_episodes to find episodes (refer to them by id or slug), and stats_overview for ' +
  "headline numbers. Dates are YYYY-MM-DD days in the show's timezone; analytics periods default to the last 30 " +
  'days. Download figures include YouTube views as the "YouTube" platform when that integration is enabled. New ' +
  'episodes are drafts until you publish them with set_episode_status, or create them with a status and an ' +
  'audio_url (they go live once the audio has downloaded).';

const E = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  HEADER_MISMATCH: -32020,
  UNSUPPORTED_VERSION: -32022,
} as const;

type Id = string | number | null;
type Json = Record<string, unknown>;

/** What the HTTP layer sends: a JSON body with a status, or 202 with no body. */
export interface RpcReply {
  status: number;
  body: unknown | null;
}

class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
    public data?: unknown,
    public httpStatus = 200,
  ) {
    super(message);
  }
}

function errorBody(id: Id, code: number, message: string, data?: unknown): Json {
  const error: Json = { code, message };
  if (data !== undefined) error.data = data;
  return id === null ? { jsonrpc: '2.0', error } : { jsonrpc: '2.0', id, error };
}

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Decode an Mcp-Name / Mcp-Param value that may use the =?base64?…?= sentinel. */
export function decodeHeaderValue(v: string): string {
  const m = /^=\?base64\?(.*)\?=$/.exec(v);
  if (!m) return v;
  try {
    const bin = atob(m[1]);
    return new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
  } catch {
    return '\u0000invalid';
  }
}

export interface RequestInfo {
  headers: Headers;
  body: string;
}

export async function handleMcpPost(req: RequestInfo, ctx: ToolContext): Promise<RpcReply> {
  let payload: unknown;
  try {
    payload = JSON.parse(req.body || 'null');
  } catch {
    return { status: 400, body: errorBody(null, E.PARSE, 'Parse error') };
  }
  const headerVersion = req.headers.get('MCP-Protocol-Version')?.trim() || null;

  if (Array.isArray(payload)) {
    // JSON-RPC batches existed only in 2025-03-26; Docker PodKit accepted them from any legacy client.
    if (headerVersion && MODERN_VERSIONS.includes(headerVersion)) {
      return { status: 400, body: errorBody(null, E.INVALID_REQUEST, `JSON-RPC batches are not supported in protocol version ${headerVersion}`) };
    }
    if (!payload.length) return { status: 400, body: errorBody(null, E.INVALID_REQUEST, 'Empty batch') };
    if (headerVersion && !LEGACY_VERSIONS.includes(headerVersion)) return unsupportedHeader(headerVersion);
    const out: Json[] = [];
    for (const m of payload) {
      const r = await handleLegacy(m, ctx);
      if (r) out.push(r);
    }
    return out.length ? { status: 200, body: out } : { status: 202, body: null };
  }

  if (!isObject(payload) || payload.jsonrpc !== '2.0') {
    return { status: 400, body: errorBody(null, E.INVALID_REQUEST, 'Invalid request') };
  }
  if (typeof payload.method !== 'string') {
    // A response to a server request; this server never sends any.
    return { status: 202, body: null };
  }
  const params = isObject(payload.params) ? payload.params : {};
  const meta = isObject(params._meta) ? params._meta : null;
  const modern =
    (meta !== null && META_VERSION in meta) ||
    (headerVersion !== null && MODERN_VERSIONS.includes(headerVersion) && payload.method !== 'initialize');

  if (modern) return handleModern(payload, params, meta, req.headers, headerVersion, ctx);

  if (headerVersion && !SUPPORTED_VERSIONS.includes(headerVersion)) return unsupportedHeader(headerVersion);
  const reply = await handleLegacy(payload, ctx);
  return reply ? { status: 200, body: reply } : { status: 202, body: null };
}

function unsupportedHeader(v: string): RpcReply {
  return {
    status: 400,
    body: errorBody(null, E.UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: SUPPORTED_VERSIONS, requested: v }),
  };
}

async function serverInfo(ctx: ToolContext) {
  let title = 'PodKit';
  try {
    title = `PodKit: ${(await ctx.podcast()).title}`;
  } catch {
    /* no podcast row yet */
  }
  return { name: 'podkit', title, version: SERVER_VERSION };
}

function visibleTools(ctx: ToolContext) {
  return TOOLS.filter((t) => allows(ctx.user, ctx.readOnly, t.access ?? 'read')).map(describeTool);
}

async function callTool(params: Json, ctx: ToolContext): Promise<Json> {
  const name = params.name;
  if (typeof name !== 'string' || !name) throw new RpcError(E.INVALID_PARAMS, 'Missing tool name');
  const args = params.arguments ?? {};
  if (!isObject(args)) throw new RpcError(E.INVALID_PARAMS, 'Tool arguments must be an object');
  const tool = TOOLS_BY_NAME.get(name);
  // Tools the caller may not use look exactly like unknown ones.
  if (!tool || !allows(ctx.user, ctx.readOnly, tool.access ?? 'read')) throw new UnknownToolError(name);
  const started = Date.now();
  try {
    const a = { ...args };
    validateArgs(tool, a);
    const data = await tool.handler(a, ctx);
    console.log(JSON.stringify({ source: 'mcp', message: 'tool call', tool: name, user: ctx.user.username, ms: Date.now() - started }));
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
  } catch (err) {
    if (err instanceof ToolError) {
      return { content: [{ type: 'text', text: err.message }], isError: true };
    }
    console.error(JSON.stringify({ source: 'mcp', message: 'tool crashed', tool: name, user: ctx.user.username, error: String(err), stack: (err as Error).stack }));
    return { content: [{ type: 'text', text: `${name} failed: ${(err as Error).message ?? String(err)}` }], isError: true };
  }
}

// ---------------------------------------------------------------------------
// Modern (2026-07-28)
// ---------------------------------------------------------------------------

async function handleModern(
  msg: Json,
  params: Json,
  meta: Json | null,
  headers: Headers,
  headerVersion: string | null,
  ctx: ToolContext,
): Promise<RpcReply> {
  const method = msg.method as string;
  if (!('id' in msg) || msg.id === null || msg.id === undefined) return { status: 202, body: null }; // notification
  const id = msg.id as Id;
  const fail = (code: number, message: string, status: number, data?: unknown): RpcReply => ({ status, body: errorBody(id, code, message, data) });

  const version = meta?.[META_VERSION];
  if (typeof version !== 'string') return fail(E.INVALID_PARAMS, `Missing _meta["${META_VERSION}"]`, 400);
  if (!MODERN_VERSIONS.includes(version)) {
    return fail(E.UNSUPPORTED_VERSION, 'Unsupported protocol version', 400, { supported: SUPPORTED_VERSIONS, requested: version });
  }
  if (!isObject(meta![META_CAPS])) return fail(E.INVALID_PARAMS, `Missing _meta["${META_CAPS}"]`, 400);

  if (headerVersion !== version) {
    return fail(E.HEADER_MISMATCH, headerVersion ? `Header mismatch: MCP-Protocol-Version '${headerVersion}' does not match _meta '${version}'` : 'Missing MCP-Protocol-Version header', 400);
  }
  const hMethod = headers.get('Mcp-Method');
  if (hMethod !== method) {
    return fail(E.HEADER_MISMATCH, hMethod === null ? 'Missing Mcp-Method header' : `Header mismatch: Mcp-Method header value '${hMethod}' does not match body value '${method}'`, 400);
  }
  if (method === 'tools/call') {
    const raw = headers.get('Mcp-Name');
    const hName = raw === null ? null : decodeHeaderValue(raw);
    if (hName !== params.name) {
      return fail(E.HEADER_MISMATCH, hName === null ? 'Missing Mcp-Name header' : `Header mismatch: Mcp-Name header value '${hName}' does not match body value '${String(params.name)}'`, 400);
    }
  }

  const info = await serverInfo(ctx);
  const complete = (result: Json): RpcReply => ({
    status: 200,
    body: { jsonrpc: '2.0', id, result: { resultType: 'complete', ...result, _meta: { [META_SERVER]: info } } },
  });

  try {
    switch (method) {
      case 'server/discover':
        return complete({
          supportedVersions: SUPPORTED_VERSIONS,
          capabilities: { tools: { listChanged: false } },
          instructions: SERVER_INSTRUCTIONS,
          ttlMs: 3_600_000,
          cacheScope: 'public',
        });
      case 'ping':
        return complete({});
      case 'tools/list':
        // The list depends on the token's role, so it must not be shared between callers.
        return complete({ tools: visibleTools(ctx), ttlMs: 300_000, cacheScope: 'private' });
      case 'tools/call':
        return complete(await callTool(params, ctx));
      default:
        return fail(E.METHOD_NOT_FOUND, `Method not found: ${method}`, 404);
    }
  } catch (err) {
    if (err instanceof UnknownToolError) return fail(E.INVALID_PARAMS, err.message, 200);
    if (err instanceof RpcError) return fail(err.code, err.message, err.httpStatus, err.data);
    console.error(JSON.stringify({ source: 'mcp', message: `${method} failed`, error: String(err) }));
    return fail(E.INTERNAL, 'Internal error', 500);
  }
}

// ---------------------------------------------------------------------------
// Legacy (initialize handshake, 2024-11-05 to 2025-11-25)
// ---------------------------------------------------------------------------

async function handleLegacy(msg: unknown, ctx: ToolContext): Promise<Json | null> {
  if (!isObject(msg) || msg.jsonrpc !== '2.0') return errorBody(null, E.INVALID_REQUEST, 'Invalid request');
  if (typeof msg.method !== 'string') return null; // a response; we never send requests
  if (!('id' in msg)) return null; // notification (initialized, cancelled, …)
  const id = (msg.id ?? null) as Id;
  const method = msg.method;
  const params = isObject(msg.params) ? msg.params : {};
  try {
    let result: Json;
    switch (method) {
      case 'initialize': {
        const requested = params.protocolVersion;
        const version = typeof requested === 'string' && LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
        result = {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: await serverInfo(ctx),
          instructions: SERVER_INSTRUCTIONS,
        };
        break;
      }
      case 'ping':
        result = {};
        break;
      case 'tools/list':
        result = { tools: visibleTools(ctx) };
        break;
      case 'tools/call':
        result = await callTool(params, ctx);
        break;
      case 'resources/list':
        result = { resources: [] };
        break;
      case 'resources/templates/list':
        result = { resourceTemplates: [] };
        break;
      case 'prompts/list':
        result = { prompts: [] };
        break;
      default:
        return errorBody(id, E.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
    return { jsonrpc: '2.0', id, result };
  } catch (err) {
    if (err instanceof UnknownToolError) return errorBody(id, E.INVALID_PARAMS, err.message);
    if (err instanceof RpcError) return errorBody(id, err.code, err.message, err.data);
    console.error(JSON.stringify({ source: 'mcp', message: `${method} failed`, error: String(err) }));
    return errorBody(id, E.INTERNAL, 'Internal error');
  }
}
