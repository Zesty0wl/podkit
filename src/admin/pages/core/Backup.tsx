import { useRef, useState } from 'react';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Meter } from '@cloudflare/kumo/components/meter';
import { Table } from '@cloudflare/kumo/components/table';
import { Empty } from '@cloudflare/kumo/components/empty';
import { Archive, ArrowCounterClockwise, DownloadSimple, Info, Trash, UploadSimple } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { useConfirm } from '../../components/ConfirmDialog';
import { formatBytes, formatDateTime } from '../../components/format';
import { notify } from '../../components/toast';
import { uploadFile, type UploadProgress } from '../../components/uploader';
import { ErrorState, Loading, PageHeader, Section } from '../../components/ui';

interface BackupInfo {
  key: string;
  name: string;
  size: number;
  uploaded: string;
}

export default function Backup() {
  const { data, error, loading, reload } = useApi<{ backups: BackupInfo[] }>('/api/backup');
  const [includeDownloads, setIncludeDownloads] = useState(true);
  const [creating, setCreating] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [upload, setUpload] = useState<UploadProgress | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [confirmEl, confirm] = useConfirm();

  const create = async () => {
    setCreating(true);
    try {
      await api.post('/api/backup', { include_downloads: includeDownloads });
      notify.success('Backup created');
      await reload();
    } catch (e) {
      notify.error(e, 'Backup failed');
    } finally {
      setCreating(false);
    }
  };

  const restore = async (b: BackupInfo) => {
    const ok = await confirm({
      title: `Restore ${b.name}?`,
      description:
        'Every episode, setting, user and stat in PodKit is replaced with the contents of this backup. A copy of the current data is saved first, and everyone will need to sign in again. Media files are not changed.',
      confirmLabel: 'Restore backup',
      destructive: true,
      typeToConfirm: 'RESTORE',
    });
    if (!ok) return;
    setRestoring(b.key);
    try {
      await api.post('/api/backup/restore', { key: b.key, confirm: 'RESTORE' });
      notify.success('Backup restored', 'Sign in again to continue.');
      setTimeout(() => (location.href = '/admin/login'), 1500);
    } catch (e) {
      notify.error(e, 'Restore failed');
      setRestoring(null);
      await reload();
    }
  };

  const remove = async (b: BackupInfo) => {
    const ok = await confirm({ title: `Delete ${b.name}?`, description: 'This backup file is deleted permanently.', confirmLabel: 'Delete', destructive: true });
    if (!ok) return;
    try {
      await api.del(`/api/backup?key=${encodeURIComponent(b.key)}`);
      await reload();
    } catch (e) {
      notify.error(e);
    }
  };

  const uploadSnapshot = async (file: File) => {
    setUpload({ loaded: 0, total: file.size, fraction: 0, rate: 0 });
    try {
      await uploadFile({ file, purpose: 'backup', onProgress: setUpload });
      notify.success('Backup uploaded', 'You can restore it from the list.');
      await reload();
    } catch (e) {
      notify.error(e, 'Upload failed');
    } finally {
      setUpload(null);
      if (input.current) input.current.value = '';
    }
  };

  return (
    <>
      {confirmEl}
      <PageHeader title="Backup" description="Snapshots of PodKit's database, stored with your media in R2." />
      <div className="space-y-5">
        <Banner
          icon={<Info weight="fill" />}
          title="What's in a backup"
          description="Episodes, show settings, website and integration settings, users, API tokens, download stats and the activity log. Audio, artwork and transcript files are not copied: they already live safely in R2. For point-in-time recovery of the last 30 days, Cloudflare D1 Time Travel can also restore the database (wrangler d1 time-travel restore)."
        />
        <Section title="Create a backup">
          <Checkbox label="Include download stats (can be large)" checked={includeDownloads} onCheckedChange={(v: boolean) => setIncludeDownloads(v)} />
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" icon={Archive} loading={creating} onClick={create}>
              Back up now
            </Button>
            <input ref={input} type="file" accept=".gz,.ndjson,application/gzip" className="sr-only" aria-label="Upload a backup file" onChange={(e) => e.target.files?.[0] && uploadSnapshot(e.target.files[0])} />
            <Button icon={UploadSimple} disabled={!!upload} onClick={() => input.current?.click()}>
              Upload a backup file
            </Button>
          </div>
          {upload && <Meter label="Uploading backup" value={Math.round(upload.fraction * 100)} customValue={`${formatBytes(upload.loaded)} of ${formatBytes(upload.total)}`} />}
        </Section>
        <Section title="Backups">
          {error && <ErrorState error={error} retry={reload} />}
          {!data && loading && <Loading />}
          {data && !data.backups.length && <Empty size="sm" icon={<Archive size={32} />} title="No backups yet" description="Create one before big changes." />}
          {data && !!data.backups.length && (
            <div className="-mx-5 overflow-x-auto">
              <Table>
                <Table.Header>
                  <Table.Row>
                    <Table.Head>File</Table.Head>
                    <Table.Head>Created</Table.Head>
                    <Table.Head className="text-right">Size</Table.Head>
                    <Table.Head>
                      <span className="sr-only">Actions</span>
                    </Table.Head>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {data.backups.map((b) => (
                    <Table.Row key={b.key}>
                      <Table.Cell className="font-mono text-xs">{b.name}</Table.Cell>
                      <Table.Cell className="whitespace-nowrap text-sm text-kumo-subtle">{formatDateTime(b.uploaded)}</Table.Cell>
                      <Table.Cell className="text-right text-sm tabular-nums">{formatBytes(b.size)}</Table.Cell>
                      <Table.Cell>
                        <div className="flex justify-end gap-1">
                          <a href={`/api/backup/download?key=${encodeURIComponent(b.key)}`} download>
                            <Button size="sm" variant="ghost" shape="square" icon={DownloadSimple} aria-label={`Download ${b.name}`} tabIndex={-1} />
                          </a>
                          <Button size="sm" variant="ghost" icon={ArrowCounterClockwise} loading={restoring === b.key} disabled={!!restoring} onClick={() => restore(b)}>
                            Restore
                          </Button>
                          <Button size="sm" variant="ghost" shape="square" icon={Trash} aria-label={`Delete ${b.name}`} disabled={!!restoring} onClick={() => remove(b)} />
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table>
            </div>
          )}
        </Section>
      </div>
    </>
  );
}
