import { useRef, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Meter } from '@cloudflare/kumo/components/meter';
import { KebabHorizontalIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { useConfirm } from '../../components/ConfirmDialog';
import { formatBytes, formatDateTime, relativeTime } from '../../components/format';
import { notify } from '../../components/toast';
import { uploadFile, type UploadProgress } from '../../components/uploader';
import { ErrorState, Loading, PageHeader } from '../../components/ui';
import { SettingsGroup, SettingsPage, SettingsSwitchRow } from './settings-ui';

interface BackupInfo {
  key: string;
  name: string;
  size: number;
  uploaded: string;
}

/** Relative for the last two weeks, the full date after that (DESIGN.md). */
function when(iso: string): string {
  return Date.now() - Date.parse(iso) < 14 * 86_400_000 ? relativeTime(iso) : formatDateTime(iso);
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
      title: `Restore the backup from ${formatDateTime(b.uploaded)}?`,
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
    const ok = await confirm({
      title: `Delete the backup from ${formatDateTime(b.uploaded)}?`,
      description: `${b.name} is deleted permanently.`,
      confirmLabel: 'Delete',
      destructive: true,
    });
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

  const backups = data ? [...data.backups].sort((a, b) => Date.parse(b.uploaded) - Date.parse(a.uploaded)) : [];

  return (
    <SettingsPage
      header={
        <PageHeader
          title="Backup"
          description="Snapshots of PodKit's database, stored in R2 alongside your media."
          actions={
            <Button variant="primary" size="lg" loading={creating} disabled={!!restoring} onClick={create}>
              Back up now
            </Button>
          }
        />
      }
    >
      {confirmEl}

      <SettingsGroup title="New backups">
        <SettingsSwitchRow
          label="Include download stats"
          help="Every download ever counted. Leave it on for a complete backup; turn it off for a much smaller file."
          checked={includeDownloads}
          onChange={setIncludeDownloads}
        />
      </SettingsGroup>

      <SettingsGroup
        title="Backups"
        actions={
          <>
            <input
              ref={input}
              type="file"
              accept=".gz,.ndjson,application/gzip"
              className="sr-only"
              aria-label="Upload a backup file"
              onChange={(e) => e.target.files?.[0] && uploadSnapshot(e.target.files[0])}
            />
            <Button variant="secondary" disabled={!!upload || !!restoring} onClick={() => input.current?.click()}>
              Upload a backup…
            </Button>
          </>
        }
      >
        {upload && (
          <div className="px-5 py-4 sm:px-6">
            <Meter label="Uploading backup" value={Math.round(upload.fraction * 100)} customValue={`${formatBytes(upload.loaded)} of ${formatBytes(upload.total)}`} />
          </div>
        )}
        {error && (
          <div className="p-4">
            <ErrorState error={error} retry={reload} />
          </div>
        )}
        {!data && loading && (
          <div className="px-5">
            <Loading />
          </div>
        )}
        {data && !backups.length && (
          <div className="px-5 py-8 text-center sm:px-6">
            <p className="text-base font-medium text-kumo-strong">No backups yet</p>
            <p className="mt-1 text-sm text-kumo-subtle">Back up now before big changes, such as an import or a migration.</p>
          </div>
        )}
        {backups.map((b) => (
          <div key={b.key} className="flex items-center gap-4 px-5 py-4 sm:px-6">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="font-medium text-kumo-strong" title={formatDateTime(b.uploaded)}>
                {formatDateTime(b.uploaded)}
              </span>
              <span className="truncate text-sm text-kumo-subtle">
                {when(b.uploaded) !== formatDateTime(b.uploaded) && `${when(b.uploaded)} · `}
                <span className="tabular-nums">{formatBytes(b.size)}</span>
                {' · '}
                <span className="font-mono text-xs">{b.name}</span>
              </span>
            </div>
            <Button variant="secondary" loading={restoring === b.key} disabled={!!restoring} onClick={() => void restore(b)}>
              Restore…
            </Button>
            <DropdownMenu>
              <DropdownMenu.Trigger
                render={<Button variant="ghost" shape="square" icon={<KebabHorizontalIcon size={16} />} aria-label={`More actions for ${b.name}`} title="More" disabled={!!restoring} />}
              />
              <DropdownMenu.Content align="end">
                <DropdownMenu.Item onClick={() => (location.href = `/api/backup/download?key=${encodeURIComponent(b.key)}`)}>Download</DropdownMenu.Item>
                <DropdownMenu.Separator />
                <DropdownMenu.Item variant="danger" onClick={() => void remove(b)}>
                  Delete…
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu>
          </div>
        ))}
      </SettingsGroup>

      <section aria-labelledby="backup-contents" className="flex flex-col gap-2">
        <h2 id="backup-contents" className="text-lg font-semibold text-kumo-strong">
          What a backup contains
        </h2>
        <p className="text-base text-kumo-default">
          Episodes, show settings, website and integration settings, users, API tokens, download stats and the activity log.
        </p>
        <p className="text-sm text-kumo-subtle">
          Audio, artwork and transcript files aren't copied: they already live in R2. To roll the database back to any point in the last 30 days, Cloudflare D1
          Time Travel also works (<code className="font-mono text-xs">wrangler d1 time-travel restore</code>).
        </p>
      </section>
    </SettingsPage>
  );
}
