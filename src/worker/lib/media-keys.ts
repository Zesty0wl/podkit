/**
 * R2 key rules shared by media delivery (/media/<key>), the admin API, the MCP server and the
 * integrations. The bucket also holds private objects (backups, temporary uploads) that must never
 * be served, pointed at by an episode, sent to a third party or deleted as "unused media".
 */

/** Never served, never referenced by an episode or the show. */
export const PRIVATE_PREFIXES = ['backups/', '_private/', 'private/', 'tmp/', 'imports/'];

/**
 * Folders PodKit writes public media to, plus Docker PodKit's `episodes/` and `podcast/` folders.
 * Imported Docker files at the bucket root (e.g. `riff096-nin-the-downward-spiral.jpg`) are public too.
 */
export const PUBLIC_MEDIA_PREFIXES = ['artwork/', 'audio/', 'transcripts/', 'episodes/', 'podcast/'];

/** A relative key with no traversal, backslashes or control characters, at most 1024 bytes. */
export function isSafeKeySyntax(key: unknown): key is string {
  if (typeof key !== 'string' || !key || new TextEncoder().encode(key).byteLength > 1024) return false;
  if (key.startsWith('/') || key.includes('\\') || /[\u0000-\u001f\u007f]/.test(key)) return false;
  return !key.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

export function isPrivateKey(key: string): boolean {
  return PRIVATE_PREFIXES.some((p) => key.startsWith(p));
}

/** A media file: something /media/<key> may serve and that PodKit may read, send or delete as media. */
export function isMediaKey(key: unknown): key is string {
  return isSafeKeySyntax(key) && !isPrivateKey(key);
}

/**
 * A key a client (admin console, MCP agent) may point an episode's artwork, audio or transcript
 * at: a media key in one of the public media folders, or a file at the bucket root.
 */
export function isPublicMediaKey(key: unknown): key is string {
  return isMediaKey(key) && (!key.includes('/') || PUBLIC_MEDIA_PREFIXES.some((p) => key.startsWith(p)));
}

/** Random, unguessable suffix for new media keys (10 base32 characters, 50 bits), so unreleased files can't be found by guessing. */
export function mediaSuffix(): string {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => alphabet[b % alphabet.length]).join('');
}
