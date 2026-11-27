/**
 * Artwork processing (port of utils.validate_and_optimize_artwork):
 * validate JPEG/PNG and at least 1400 px, centre-crop to square, scale down to 3000 px, re-encode as
 * JPEG under Apple's 512 KB limit, and write a 400 px `_thumb.webp` next to it. Uses the Images
 * binding; if a transformation is unavailable or fails, the original file is kept and a warning is
 * returned instead of failing the upload.
 */
import { thumbKey } from '../../lib/podcast';

export const ART_MIN = 1400;
export const ART_MAX = 3000;
export const ART_MAX_BYTES = 512 * 1024;
const THUMB_SIZE = 400;

export class ArtworkError extends Error {}

export interface StoredArtwork {
  key: string;
  thumb_key: string | null;
  width: number;
  height: number;
  size: number;
  warnings: string[];
}

interface Dims {
  format: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
  width: number;
  height: number;
}

/** Read the format and pixel size from the file header (JPEG, PNG, WebP, GIF). */
export function sniffImage(b: Uint8Array): Dims | null {
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { format: 'image/png', width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = (b[i + 2] << 8) | b[i + 3];
      if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: 'image/jpeg', height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] };
      }
      i += 2 + len;
    }
    return null;
  }
  if (b.length > 30 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP') {
    const chunk = String.fromCharCode(...b.subarray(12, 16));
    if (chunk === 'VP8X') {
      return { format: 'image/webp', width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    }
    if (chunk === 'VP8 ') return { format: 'image/webp', width: (b[26] | (b[27] << 8)) & 0x3fff, height: (b[28] | (b[29] << 8)) & 0x3fff };
    if (chunk === 'VP8L') {
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
      return { format: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  if (b.length > 10 && String.fromCharCode(...b.subarray(0, 3)) === 'GIF') {
    return { format: 'image/gif', width: b[6] | (b[7] << 8), height: b[8] | (b[9] << 8) };
  }
  return null;
}

const streamOf = (b: Uint8Array) => new Response(b).body as ReadableStream<Uint8Array>;

async function transform(env: Env, bytes: Uint8Array, t: ImageTransform, format: ImageOutputOptions['format'], quality: number): Promise<Uint8Array> {
  const out = await env.IMAGES.input(streamOf(bytes)).transform(t).output({ format, quality });
  return new Uint8Array(await new Response(out.image()).arrayBuffer());
}

/**
 * Validate, optimise and store artwork at `${baseKey}.jpg` (or the original extension when it had
 * to be kept as-is). `strict` enforces Apple's rules (uploads); imports use lenient mode.
 */
export async function storeArtwork(env: Env, bytes: Uint8Array, baseKey: string, opts: { strict: boolean }): Promise<StoredArtwork> {
  const warnings: string[] = [];
  let dims = sniffImage(bytes);
  if (!dims) {
    try {
      const info = await env.IMAGES.info(streamOf(bytes));
      if ('width' in info) dims = { format: info.format as Dims['format'], width: info.width, height: info.height };
    } catch {
      /* not an image */
    }
  }
  if (!dims) throw new ArtworkError('That file is not a JPEG or PNG image.');
  if (opts.strict && dims.format !== 'image/jpeg' && dims.format !== 'image/png') {
    throw new ArtworkError('Artwork must be a JPEG or PNG image.');
  }
  const side = Math.min(dims.width, dims.height);
  if (opts.strict && side < ART_MIN) {
    throw new ArtworkError(
      `Artwork must be at least ${ART_MIN} × ${ART_MIN} pixels; this image is ${dims.width} × ${dims.height}.`,
    );
  }

  const target = Math.min(side, ART_MAX);
  const needsWork = dims.width !== dims.height || side > ART_MAX || dims.format !== 'image/jpeg' || bytes.byteLength > ART_MAX_BYTES;
  let out = bytes;
  let ext = dims.format === 'image/png' ? 'png' : dims.format === 'image/jpeg' ? 'jpg' : dims.format === 'image/webp' ? 'webp' : 'gif';
  let outSide = { w: dims.width, h: dims.height };
  if (needsWork) {
    try {
      let quality = 92;
      for (;;) {
        out = await transform(env, bytes, { width: target, height: target, fit: 'cover', gravity: 'center' }, 'image/jpeg', quality);
        if (out.byteLength <= ART_MAX_BYTES || quality <= 70) break;
        quality -= 6;
      }
      ext = 'jpg';
      outSide = { w: target, h: target };
      if (out.byteLength > ART_MAX_BYTES) {
        if (opts.strict) {
          throw new ArtworkError(
            `Even at reduced quality this artwork is ${Math.round(out.byteLength / 1024)} KB; Apple's limit is 512 KB. Try a simpler image.`,
          );
        }
        warnings.push('Artwork is larger than 512 KB; Apple Podcasts may reject it.');
      }
    } catch (err) {
      if (err instanceof ArtworkError) throw err;
      out = bytes;
      warnings.push('The image could not be optimised (image transformations are unavailable), so the original file was kept.');
      if (dims.width !== dims.height) warnings.push(`Artwork should be square; this image is ${dims.width} × ${dims.height}.`);
      if (bytes.byteLength > ART_MAX_BYTES) warnings.push('Artwork is larger than 512 KB; Apple Podcasts may reject it.');
    }
  }

  const key = `${baseKey}.${ext}`;
  const contentType = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
  await env.MEDIA.put(key, out, { httpMetadata: { contentType, cacheControl: 'public, max-age=31536000, immutable' } });

  let thumb: string | null = null;
  try {
    const t = await transform(env, out, { width: THUMB_SIZE, height: THUMB_SIZE, fit: 'cover', gravity: 'center' }, 'image/webp', 80);
    thumb = thumbKey(key);
    await env.MEDIA.put(thumb, t, { httpMetadata: { contentType: 'image/webp', cacheControl: 'public, max-age=31536000, immutable' } });
  } catch {
    thumb = null;
  }
  return { key, thumb_key: thumb, width: outSide.w, height: outSide.h, size: out.byteLength, warnings };
}

/** Delete an image and its thumbnail (ignores missing objects). */
export async function deleteArtwork(env: Env, key: string | null | undefined): Promise<void> {
  if (!key) return;
  await env.MEDIA.delete([key, thumbKey(key)]);
}
