import { HTTPException } from 'hono/http-exception';

export function badRequest(message: string): never {
  throw new HTTPException(400, { message });
}
export function notFound(message = 'Not found'): never {
  throw new HTTPException(404, { message });
}
export function forbidden(message = 'Forbidden'): never {
  throw new HTTPException(403, { message });
}
export function conflict(message: string): never {
  throw new HTTPException(409, { message });
}

/** Read a JSON body; 400 on malformed input. */
export async function jsonBody<T = Record<string, unknown>>(req: { json: () => Promise<unknown> }): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    badRequest('Expected a JSON body');
  }
}

export function clientIp(req: Request): string {
  return req.headers.get('CF-Connecting-IP') ?? req.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ?? '';
}
