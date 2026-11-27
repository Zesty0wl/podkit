/** /admin/stats: the analytics explorer. */
import { PageHeader } from '../../components/ui';
import { LinkButton } from './parts/common';
import ExplorerView from './ExplorerView';

export default function Explorer() {
  return (
    <div>
      <PageHeader
        title="Analytics"
        description="Unique downloads: one per listener and app per episode per day, with bots removed. Includes YouTube views."
        actions={<LinkButton href="/admin/stats/downloads">Download log</LinkButton>}
      />
      <ExplorerView />
    </div>
  );
}
