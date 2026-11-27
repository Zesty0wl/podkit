import { Badge } from '@cloudflare/kumo/components/badge';

export type EpisodeStatus = 'draft' | 'scheduled' | 'published' | 'archived';

/** Status label for an episode; a scheduled episode whose time has passed shows as Published. */
export function StatusBadge({ status, isLive }: { status: EpisodeStatus; isLive?: boolean }) {
  if (status === 'published' || (status === 'scheduled' && isLive)) return <Badge variant="success">Published</Badge>;
  if (status === 'scheduled') return <Badge variant="info">Scheduled</Badge>;
  if (status === 'archived') return <Badge variant="neutral">Archived</Badge>;
  return <Badge variant="warning">Draft</Badge>;
}
