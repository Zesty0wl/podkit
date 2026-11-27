/** /admin/stats: the analytics explorer. */
import { ListMagnifyingGlass } from '@phosphor-icons/react';
import { PageHeader } from '../../components/ui';
import { LinkButton } from './parts/common';
import ExplorerView from './ExplorerView';

export default function Explorer() {
  return (
    <div>
      <PageHeader
        title="Analytics"
        description="Unique downloads (one per listener and app per episode per day, bots removed), including YouTube views."
        actions={
          <LinkButton href="/admin/stats/downloads" icon={<ListMagnifyingGlass size={16} />}>
            Download log
          </LinkButton>
        }
      />
      <ExplorerView />
    </div>
  );
}
