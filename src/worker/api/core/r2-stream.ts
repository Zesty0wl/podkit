/**
 * Stream an arbitrary-length body into R2 without buffering the whole file: bytes are collected
 * into fixed-size parts (R2 requires every part except the last to be the same size) and sent as a
 * multipart upload. Small bodies become a single put.
 */

export const STREAM_PART_SIZE = 10 * 1024 * 1024;

export interface StreamToR2Options {
  contentType?: string;
  partSize?: number;
  /** Abort with an error once more than this many bytes have arrived. */
  maxBytes?: number;
  /** Called after each part is stored with the running byte count. */
  onProgress?: (bytes: number) => Promise<void> | void;
  customMetadata?: Record<string, string>;
}

export async function streamToR2(
  bucket: R2Bucket,
  key: string,
  body: ReadableStream<Uint8Array>,
  opts: StreamToR2Options = {},
): Promise<{ size: number; etag: string }> {
  const partSize = opts.partSize ?? STREAM_PART_SIZE;
  const httpMetadata = opts.contentType ? { contentType: opts.contentType } : undefined;
  const reader = body.getReader();
  let buf = new Uint8Array(partSize);
  let fill = 0;
  let total = 0;
  let upload: R2MultipartUpload | null = null;
  const parts: R2UploadedPart[] = [];

  const flush = async (bytes: Uint8Array) => {
    if (!upload) upload = await bucket.createMultipartUpload(key, { httpMetadata, customMetadata: opts.customMetadata });
    parts.push(await upload.uploadPart(parts.length + 1, bytes));
    await opts.onProgress?.(total);
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (opts.maxBytes && total > opts.maxBytes) throw new Error(`File is larger than the ${Math.round(opts.maxBytes / 1048576)} MB limit`);
      let offset = 0;
      while (offset < value.byteLength) {
        const n = Math.min(partSize - fill, value.byteLength - offset);
        buf.set(value.subarray(offset, offset + n), fill);
        fill += n;
        offset += n;
        if (fill === partSize) {
          await flush(buf);
          buf = new Uint8Array(partSize);
          fill = 0;
        }
      }
    }
    if (!upload) {
      const obj = await bucket.put(key, buf.subarray(0, fill), { httpMetadata, customMetadata: opts.customMetadata });
      await opts.onProgress?.(total);
      return { size: total, etag: obj.etag };
    }
    if (fill > 0) await flush(buf.subarray(0, fill));
    const obj = await (upload as R2MultipartUpload).complete(parts);
    return { size: total, etag: obj.etag };
  } catch (err) {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    if (upload) {
      try {
        await (upload as R2MultipartUpload).abort();
      } catch {
        /* ignore */
      }
    }
    throw err;
  }
}

/** Fetch a remote URL as a stream, refusing obvious non-media responses. */
export async function fetchRemote(url: string, accept = '*/*'): Promise<Response> {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'PodKit/2 (+podcast import)', Accept: accept },
  });
  if (!res.ok) throw new Error(`${url} returned HTTP ${res.status}`);
  return res;
}

/**
 * Read a response body into memory, giving up (and cancelling the download) as soon as it passes
 * `maxBytes`, so a hostile or broken server can't make us buffer an unbounded body.
 */
export async function readCapped(res: Response, maxBytes: number, what: string): Promise<Uint8Array> {
  const tooBig = () => new Error(`The ${what} is larger than the ${Math.round(maxBytes / 1048576)} MB limit`);
  const declared = Number(res.headers.get('Content-Length') ?? 0);
  if (declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooBig();
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooBig();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}
