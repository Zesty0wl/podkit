/** Request body helpers for uploads handled inside a single request (artwork, transcripts). */
import type { Context } from 'hono';
import { badRequest } from '../../lib/http';

export interface UploadedFile {
  bytes: Uint8Array;
  name: string;
  type: string;
}

/** Read a file from multipart/form-data (field `file`) or a raw request body. */
export async function readUploadedFile(c: Context, maxBytes: number): Promise<UploadedFile> {
  const len = Number(c.req.header('Content-Length') ?? 0);
  if (len > maxBytes + 64 * 1024) badRequest(`File is too large (limit ${Math.round(maxBytes / 1048576)} MB)`);
  const ct = c.req.header('Content-Type') ?? '';
  if (ct.startsWith('multipart/form-data')) {
    const form = await c.req.formData();
    const f = form.get('file');
    if (!f || typeof f === 'string') badRequest('Attach a file in the "file" field');
    const file = f as File;
    if (file.size > maxBytes) badRequest(`File is too large (limit ${Math.round(maxBytes / 1048576)} MB)`);
    return { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name, type: file.type };
  }
  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (!buf.byteLength) badRequest('The upload was empty');
  if (buf.byteLength > maxBytes) badRequest(`File is too large (limit ${Math.round(maxBytes / 1048576)} MB)`);
  return { bytes: buf, name: c.req.header('X-Filename') ?? 'upload', type: ct };
}
