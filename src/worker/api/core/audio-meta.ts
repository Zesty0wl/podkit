/**
 * Read an audio file's duration without decoding it: MP3 (Xing/Info/VBRI headers, or a CBR
 * estimate) and MP4/M4A (the moov/mvhd box). Works on any random-access source, e.g. ranged R2
 * reads, so a 200 MB episode costs a few small reads.
 */

export type ByteReader = (offset: number, length: number) => Promise<Uint8Array>;

export interface AudioInfo {
  format: 'mp3' | 'mp4' | 'unknown';
  duration: number | null; // seconds
  mime: string;
}

export function r2Reader(bucket: R2Bucket, key: string): ByteReader {
  return async (offset, length) => {
    const obj = await bucket.get(key, { range: { offset, length } });
    if (!obj) throw new Error(`Object ${key} not found`);
    return new Uint8Array(await obj.arrayBuffer());
  };
}

export function bufferReader(bytes: Uint8Array): ByteReader {
  return async (offset, length) => bytes.subarray(offset, Math.min(bytes.byteLength, offset + length));
}

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));
const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];

export async function readAudioInfo(read: ByteReader, size: number): Promise<AudioInfo> {
  if (size < 16) return { format: 'unknown', duration: null, mime: 'application/octet-stream' };
  const head = await read(0, Math.min(size, 64 * 1024));
  if (ascii(head, 4, 4) === 'ftyp') {
    return { format: 'mp4', duration: await mp4Duration(read, size), mime: 'audio/x-m4a' };
  }
  const isId3 = ascii(head, 0, 3) === 'ID3';
  const isSync = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
  if (isId3 || isSync) {
    return { format: 'mp3', duration: await mp3Duration(read, size, head), mime: 'audio/mpeg' };
  }
  return { format: 'unknown', duration: null, mime: 'application/octet-stream' };
}

// ---------------------------------------------------------------------------
// MP3
// ---------------------------------------------------------------------------

const BITRATES: Record<string, number[]> = {
  // [version][layer] tables in kbps, index 0 = free, 15 = bad
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES: Record<number, number[]> = { 1: [44100, 48000, 32000], 2: [22050, 24000, 16000], 25: [11025, 12000, 8000] };

interface Frame {
  version: 1 | 2 | 25;
  layer: 1 | 2 | 3;
  bitrate: number; // bps
  sampleRate: number;
  mono: boolean;
  length: number; // bytes
  samples: number;
}

function parseFrame(b: Uint8Array, i: number): Frame | null {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const vBits = (b[i + 1] >> 3) & 3;
  const lBits = (b[i + 1] >> 1) & 3;
  const brIdx = (b[i + 2] >> 4) & 15;
  const srIdx = (b[i + 2] >> 2) & 3;
  if (vBits === 1 || lBits === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const version = vBits === 3 ? 1 : vBits === 2 ? 2 : 25;
  const layer = (4 - lBits) as 1 | 2 | 3;
  const table = BITRATES[`${version === 1 ? 1 : 2}-${layer}`];
  const bitrate = table[brIdx] * 1000;
  const sampleRate = SAMPLE_RATES[version][srIdx];
  const padding = (b[i + 2] >> 1) & 1;
  const mono = ((b[i + 3] >> 6) & 3) === 3;
  let samples: number;
  let length: number;
  if (layer === 1) {
    samples = 384;
    length = (Math.floor((12 * bitrate) / sampleRate) + padding) * 4;
  } else {
    samples = layer === 3 && version !== 1 ? 576 : 1152;
    length = Math.floor(((samples / 8) * bitrate) / sampleRate) + padding;
  }
  if (length < 21) return null;
  return { version, layer, bitrate, sampleRate, mono, length, samples };
}

async function mp3Duration(read: ByteReader, size: number, head: Uint8Array): Promise<number | null> {
  let audioStart = 0;
  let buf = head;
  if (ascii(head, 0, 3) === 'ID3') {
    const tagSize = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
    audioStart = 10 + tagSize + (head[5] & 0x10 ? 10 : 0);
    if (audioStart >= size) return null;
    buf = await read(audioStart, Math.min(64 * 1024, size - audioStart));
  }
  // Find the first frame that is followed by another valid frame.
  let off = -1;
  let frame: Frame | null = null;
  for (let i = 0; i + 4 <= buf.length; i++) {
    const f = parseFrame(buf, i);
    if (!f) continue;
    const next = i + f.length;
    if (next + 4 <= buf.length && !parseFrame(buf, next)) continue;
    off = i;
    frame = f;
    break;
  }
  if (!frame || off < 0) return null;

  // Xing / Info header sits after the side information.
  const sideInfo = frame.version === 1 ? (frame.mono ? 17 : 32) : frame.mono ? 9 : 17;
  const x = off + 4 + sideInfo;
  const tag = ascii(buf, x, 4);
  if ((tag === 'Xing' || tag === 'Info') && x + 12 <= buf.length) {
    const flags = u32(buf, x + 4);
    if (flags & 1) {
      const frames = u32(buf, x + 8);
      if (frames > 0) return Math.round((frames * frame.samples) / frame.sampleRate);
    }
  }
  // VBRI header (Fraunhofer) at a fixed offset of 32 bytes after the frame header.
  const v = off + 4 + 32;
  if (ascii(buf, v, 4) === 'VBRI' && v + 18 <= buf.length) {
    const frames = u32(buf, v + 14);
    if (frames > 0) return Math.round((frames * frame.samples) / frame.sampleRate);
  }
  // Constant bitrate estimate.
  const audioBytes = size - (audioStart + off);
  return Math.round((audioBytes * 8) / frame.bitrate);
}

// ---------------------------------------------------------------------------
// MP4 / M4A
// ---------------------------------------------------------------------------

async function mp4Duration(read: ByteReader, size: number): Promise<number | null> {
  let offset = 0;
  for (let guard = 0; offset + 8 <= size && guard < 64; guard++) {
    const h = await read(offset, 16);
    let boxSize = u32(h, 0);
    const type = ascii(h, 4, 4);
    let headerLen = 8;
    if (boxSize === 1) {
      boxSize = u32(h, 8) * 2 ** 32 + u32(h, 12);
      headerLen = 16;
    } else if (boxSize === 0) {
      boxSize = size - offset;
    }
    if (boxSize < headerLen) return null;
    if (type === 'moov') {
      const len = Math.min(boxSize - headerLen, 16 * 1024 * 1024);
      const moov = await read(offset + headerLen, len);
      return mvhdDuration(moov);
    }
    offset += boxSize;
  }
  return null;
}

function mvhdDuration(moov: Uint8Array): number | null {
  let i = 0;
  while (i + 8 <= moov.length) {
    const size = u32(moov, i);
    const type = ascii(moov, i + 4, 4);
    if (size < 8) return null;
    if (type === 'mvhd') {
      const v = moov[i + 8];
      const base = i + 12;
      if (v === 1) {
        const timescale = u32(moov, base + 16);
        const duration = u32(moov, base + 20) * 2 ** 32 + u32(moov, base + 24);
        return timescale ? Math.round(duration / timescale) : null;
      }
      const timescale = u32(moov, base + 8);
      const duration = u32(moov, base + 12);
      return timescale ? Math.round(duration / timescale) : null;
    }
    i += size;
  }
  return null;
}

/** Best MIME type for an audio file name / reported content type. */
export function audioMimeFor(filename: string, reported?: string | null): string {
  const ext = filename.split('?')[0].split('.').pop()?.toLowerCase() ?? '';
  const t = (reported ?? '').toLowerCase().split(';')[0].trim();
  if (ext === 'm4a' || ext === 'mp4' || ext === 'aac' || t.includes('mp4') || t.includes('m4a') || t.includes('aac')) return 'audio/x-m4a';
  return 'audio/mpeg';
}

export function audioExtFor(mime: string): 'mp3' | 'm4a' {
  return mime === 'audio/x-m4a' || mime === 'audio/mp4' ? 'm4a' : 'mp3';
}
