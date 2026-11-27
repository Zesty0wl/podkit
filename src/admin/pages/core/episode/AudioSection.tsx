/** Episode audio: resumable upload with progress, or download from a URL in the background. */
import { useRef, useState, type DragEvent } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Meter } from '@cloudflare/kumo/components/meter';
import { api } from '../../../lib/api';
import { audioDuration, cancelUpload, canResume, uploadFile, type UploadProgress } from '../../../components/uploader';
import { formatBytes, formatDuration } from '../../../components/format';
import { JobProgress } from '../../../components/JobProgress';
import { notify } from '../../../components/toast';
import type { AdminEpisode, EpisodeResponse } from './types';

/** The team's own plays aren't downloads: /media doesn't count requests with ?preview=1. */
function previewUrl(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}preview=1`;
}

function eta(p: UploadProgress): string {
  if (!p.rate) return '';
  const s = Math.max(0, (p.total - p.loaded) / p.rate);
  return s < 60 ? `${Math.ceil(s)} s left` : `${Math.ceil(s / 60)} min left`;
}

export function AudioSection({
  episode,
  audioJob,
  onUpdated,
  reload,
  readOnly,
}: {
  episode: AdminEpisode;
  audioJob: EpisodeResponse['audio_job'];
  onUpdated: (r: EpisodeResponse) => void;
  reload: () => void;
  readOnly: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [jobId, setJobId] = useState<string | null>(audioJob?.id ?? null);
  const [busy, setBusy] = useState(false);

  const start = async (f: File) => {
    if (!/\.(mp3|m4a|mp4|aac)$/i.test(f.name) && !/^audio\//.test(f.type)) {
      notify.error('Choose an MP3 or M4A file.', 'Unsupported file');
      return;
    }
    setFile(f);
    setError(null);
    setProgress({ loaded: 0, total: f.size, fraction: 0, rate: 0 });
    abort.current = new AbortController();
    try {
      const duration = await audioDuration(f);
      const res = await uploadFile<EpisodeResponse>({
        file: f,
        purpose: 'audio',
        episodeId: episode.id,
        durationSeconds: duration,
        signal: abort.current.signal,
        onProgress: setProgress,
      });
      onUpdated(res);
      notify.success('Audio uploaded', `${formatBytes(res.episode.audio_size)} · ${formatDuration(res.episode.duration_seconds)}`);
      setFile(null);
      setProgress(null);
    } catch (e) {
      if ((e as Error).name === 'AbortError') {
        setError('Upload paused. Choose the same file again to carry on where it stopped.');
      } else {
        setError((e as Error).message);
      }
      setProgress(null);
    } finally {
      abort.current = null;
      if (input.current) input.current.value = '';
    }
  };

  const fetchUrl = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ job_id: string }>(`/api/episodes/${episode.id}/fetch-audio`, { url: url.trim() });
      setJobId(r.job_id);
      setUrl('');
    } catch (e) {
      notify.error(e, 'Could not start the download');
    } finally {
      setBusy(false);
    }
  };

  const removeAudio = async () => {
    try {
      onUpdated(await api.del<EpisodeResponse>(`/api/episodes/${episode.id}/audio`));
    } catch (e) {
      notify.error(e);
    }
  };

  const uploading = !!progress;
  const [dragging, setDragging] = useState(false);
  const canUpload = !readOnly && !uploading && !jobId;
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const f = e.dataTransfer.files?.[0];
    if (f && canUpload) void start(f);
  };
  const dragProps = canUpload
    ? {
        onDragOver: (e: DragEvent) => {
          e.preventDefault();
          setDragging(true);
        },
        onDragLeave: () => setDragging(false),
        onDrop,
      }
    : {};
  const format = episode.audio_mime_type === 'audio/x-m4a' ? 'M4A' : 'MP3';

  return (
    <div className="flex flex-col gap-5">
      <input
        ref={input}
        type="file"
        accept="audio/mpeg,audio/mp3,audio/x-m4a,audio/mp4,.mp3,.m4a"
        className="sr-only"
        tabIndex={-1}
        aria-label="Choose audio file"
        onChange={(e) => e.target.files?.[0] && start(e.target.files[0])}
      />

      {episode.audio_url ? (
        <div
          {...dragProps}
          className={`flex flex-col gap-3 rounded-lg transition-shadow ${dragging ? 'ring-2 ring-kumo-brand ring-offset-4 ring-offset-kumo-base' : ''}`}
        >
          {/* ?preview=1: the team listening here isn't counted as a download. */}
          <audio controls preload="none" src={previewUrl(episode.audio_url)} className="w-full" />
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="truncate text-base text-kumo-default" title={episode.audio_key ?? undefined}>
                {episode.audio_key?.split('/').pop()}
              </p>
              <p className="text-sm text-kumo-subtle tabular-nums">
                {formatDuration(episode.duration_seconds)} · {formatBytes(episode.audio_size)} · {format}
              </p>
            </div>
            {!readOnly && !uploading && (
              <div className="flex shrink-0 flex-wrap gap-2">
                {episode.audio_url && !episode.is_live && episode.status !== 'scheduled' && (
                  <Button variant="secondary-destructive" onClick={removeAudio}>
                    Remove
                  </Button>
                )}
                <Button variant="secondary" onClick={() => input.current?.click()} disabled={!!jobId}>
                  Replace audio
                </Button>
              </div>
            )}
          </div>
        </div>
      ) : readOnly ? (
        <p className="text-base text-kumo-subtle">This episode has no audio yet.</p>
      ) : (
        !uploading && (
          <div
            {...dragProps}
            className={`flex flex-col items-center gap-3 rounded-xl border-2 border-dashed px-6 py-10 text-center transition-colors ${
              dragging ? 'border-kumo-brand bg-kumo-tint' : 'border-kumo-line bg-kumo-recessed'
            }`}
          >
            <p className="text-base font-medium text-kumo-strong">Drop an MP3 or M4A file here</p>
            <p className="text-sm text-kumo-subtle">Large files upload in pieces and carry on if the connection drops.</p>
            <Button variant="primary" size="lg" className="mt-1" onClick={() => input.current?.click()} disabled={!!jobId}>
              Choose a file
            </Button>
          </div>
        )
      )}

      {uploading && progress && (
        <div className="flex items-end gap-3 rounded-lg bg-kumo-recessed p-4" aria-live="polite">
          <div className="min-w-0 flex-1">
            <Meter
              label={`Uploading ${file?.name ?? ''}`}
              value={Math.round(progress.fraction * 100)}
              customValue={`${formatBytes(progress.loaded)} of ${formatBytes(progress.total)}${progress.rate ? ` · ${formatBytes(progress.rate)}/s · ${eta(progress)}` : ''}`}
            />
          </div>
          <Button variant="secondary" onClick={() => abort.current?.abort()}>
            Pause
          </Button>
        </div>
      )}
      {error && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p role="alert" className="text-sm text-kumo-danger">
            {error}
          </p>
          {file && canResume({ file, purpose: 'audio', episodeId: episode.id }) && (
            <div className="flex shrink-0 gap-2">
              <Button
                variant="ghost"
                onClick={async () => {
                  await cancelUpload({ file, purpose: 'audio', episodeId: episode.id });
                  setError(null);
                  setFile(null);
                }}
              >
                Discard
              </Button>
              <Button variant="primary" onClick={() => start(file)}>
                Resume
              </Button>
            </div>
          )}
        </div>
      )}

      {!readOnly && (
        <div className="border-t border-kumo-line pt-5">
          {jobId ? (
            <JobProgress
              jobId={jobId}
              label="Downloading audio"
              cancellable
              onDone={(j) => {
                setJobId(null);
                if (j.status === 'done') notify.success('Audio downloaded');
                reload();
              }}
            />
          ) : (
            <form
              className="flex flex-col gap-2 sm:flex-row sm:items-end"
              onSubmit={(e) => {
                e.preventDefault();
                if (/^https?:\/\/\S+$/.test(url.trim()) && !uploading) void fetchUrl();
              }}
            >
              <div className="min-w-0 flex-1">
                <Input
                  label={episode.audio_url ? 'Replace from a link' : 'Or fetch it from a link'}
                  placeholder="https://example.com/episode.mp3"
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  disabled={uploading}
                />
              </div>
              <Button type="submit" variant="secondary" loading={busy} disabled={!/^https?:\/\/\S+$/.test(url.trim()) || uploading}>
                Fetch audio
              </Button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
