/** MCP settings ('mcp' settings key) and API token issuing. */
import { run } from '../lib/db';
import { randomToken, sha256Hex } from '../lib/crypto';
import { getSetting, patchSetting } from '../lib/settings';

export interface McpSettings {
  enabled?: boolean;
}

export async function getMcpSettings(db: D1Database): Promise<McpSettings> {
  return getSetting<McpSettings>(db, 'mcp', {});
}

export async function isMcpEnabled(db: D1Database): Promise<boolean> {
  try {
    return !!(await getMcpSettings(db)).enabled;
  } catch {
    return false;
  }
}

export async function setMcpEnabled(db: D1Database, enabled: boolean): Promise<void> {
  await patchSetting(db, 'mcp', { enabled });
}

/**
 * Create a token for a user. Same format as Docker PodKit ('pk_' + 32 random bytes, base64url),
 * so tokens look familiar; only the SHA-256 is stored and the raw value is returned once.
 */
export async function issueToken(
  db: D1Database,
  userId: number,
  name: string,
  readOnly: boolean,
): Promise<{ id: number; token: string; prefix: string }> {
  const token = `pk_${randomToken(32)}`;
  const prefix = token.slice(0, 10);
  const res = await run(
    db,
    'INSERT INTO api_tokens (user_id, name, token_hash, token_prefix, read_only) VALUES (?, ?, ?, ?, ?)',
    userId,
    name,
    await sha256Hex(token),
    prefix,
    readOnly ? 1 : 0,
  );
  return { id: Number(res.meta.last_row_id), token, prefix };
}
