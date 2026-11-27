/** Every MCP tool, in the order tools/list returns them (kept stable for client caches). */
import type { Access, ToolDef } from '../registry';
import { accessOf } from '../registry';
import { podcastTools } from './podcast';
import { episodeReadTools, episodeWriteTools } from './episodes';
import { analyticsTools } from './analytics';
import { youtubeAdminTools, youtubeReadTools } from './youtube';
import { logTools } from './logs';

export const TOOLS: ToolDef[] = [
  ...podcastTools,
  ...episodeReadTools,
  ...analyticsTools,
  ...youtubeReadTools,
  ...episodeWriteTools,
  ...youtubeAdminTools,
  ...logTools,
];

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** Tool names grouped by access level, for the admin page. */
export function toolGroups(): Record<Access, string[]> {
  const groups: Record<Access, string[]> = { read: [], edit: [], admin: [], logs: [] };
  for (const t of TOOLS) groups[accessOf(t)].push(t.name);
  return groups;
}
