/**
 * MCP tool registry: definitions, access rules, argument checks.
 *
 * Each tool declares an access level:
 *   read   any active user (admin, editor, reporter), including read-only tokens
 *   edit   episode editors (admin, editor) on a token that isn't read-only
 *   admin  admins on a token that isn't read-only
 *   logs   admins on any token (read-only data, but raw logs can include IPs from the last 24 hours)
 *
 * Handlers return a JSON-serialisable object. Throw ToolError for problems the caller can fix;
 * it is reported as a tool result with isError: true so the model can correct itself.
 */
import { roleAtLeast } from '../lib/auth';
import type { SessionUser } from '../types';
import type { ToolContext } from './context';

export type Access = 'read' | 'edit' | 'admin' | 'logs';

export class ToolError extends Error {}

/** Thrown for a tool that doesn't exist or that the caller may not see (both look the same). */
export class UnknownToolError extends Error {
  constructor(public tool: string) {
    super(`Unknown tool: ${tool}`);
  }
}

export type JsonSchema = Record<string, unknown>;

export interface ToolDef {
  name: string;
  title?: string;
  description: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  access?: Access;
  destructive?: boolean;
  idempotent?: boolean;
  /** True when the tool reaches outside PodKit (downloads a URL, calls YouTube). */
  openWorld?: boolean;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<Record<string, unknown>>;
}

export interface ToolListing {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export function accessOf(t: ToolDef): Access {
  return t.access ?? 'read';
}

export function allows(user: SessionUser, readOnly: boolean, access: Access): boolean {
  if (access === 'read') return true;
  if (access === 'logs') return user.role === 'admin';
  if (readOnly) return false;
  if (access === 'edit') return roleAtLeast(user.role, 'editor');
  if (access === 'admin') return user.role === 'admin';
  return false;
}

function titleOf(t: ToolDef): string {
  if (t.title) return t.title;
  const s = t.name.replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function describeTool(t: ToolDef): ToolListing {
  const ro = accessOf(t) === 'read' || accessOf(t) === 'logs';
  const title = titleOf(t);
  return {
    name: t.name,
    title,
    description: t.description,
    inputSchema: {
      type: 'object',
      properties: t.properties ?? {},
      required: t.required ?? [],
      additionalProperties: false,
    },
    annotations: {
      title,
      readOnlyHint: ro,
      destructiveHint: !!t.destructive,
      idempotentHint: t.idempotent ?? ro,
      openWorldHint: !!t.openWorld,
    },
  };
}

// ---------------------------------------------------------------------------
// Argument checks (top level only; nested shapes are checked by the handlers)
// ---------------------------------------------------------------------------

function typeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'null':
      return value === null;
    default:
      return true;
  }
}

export function validateArgs(t: ToolDef, args: Record<string, unknown>): void {
  const props = t.properties ?? {};
  const unknown = Object.keys(args).filter((k) => !(k in props)).sort();
  if (unknown.length) throw new ToolError(`Unknown argument(s): ${unknown.join(', ')}`);
  const missing = (t.required ?? []).filter((k) => args[k] === undefined || args[k] === null || args[k] === '');
  if (missing.length) throw new ToolError(`Missing required argument(s): ${missing.join(', ')}`);
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    const schema = props[k];
    const type = schema.type as string | string[] | undefined;
    if (type) {
      const types = Array.isArray(type) ? type : [type];
      // Lenient: accept numeric strings for integer-only fields, which some clients send.
      if (!types.some((ty) => typeMatches(v, ty))) {
        if (types.includes('integer') && typeof v === 'string' && /^-?\d+$/.test(v.trim())) {
          args[k] = Number(v.trim());
          continue;
        }
        if (v === null && !types.includes('null')) {
          delete args[k];
          continue;
        }
        throw new ToolError(`${k} must be ${types.join(' or ')}`);
      }
    }
    const allowed = schema.enum as unknown[] | undefined;
    if (allowed && v !== null && !allowed.includes(v)) {
      throw new ToolError(`${k} must be one of ${allowed.join(', ')}`);
    }
    // minimum/maximum are advisory: handlers clamp limits, as the Docker version did.
  }
}
