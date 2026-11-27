/** Episode audio: resumable upload with progress, or download from a URL in the background. */
import { useRef, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Meter } from '@cloudflare/kumo/components/meter';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Link as LinkIcon, Trash, UploadSimple, X } from '@phosphor-icons/react';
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
  return (
    <div className="space-y-5">
      {episode.audio_url ? (
        <div className="space-y-2 rounded-lg border border-kumo-line p-4">
          {/* ?preview=1: the team listening here isn't counted as a download. */}
          <audio controls preload="none" src={previewUrl(episode.audio_url)} className="w-full" />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-kumo-subtle">
            <span className="truncate">{episode.audio_key?.split('/').pop()}</span>
            <span>{formatBytes(episode.audio_size)}</span>
            <span>{formatDuration(episode.duration_seconds)}</span>
            <span>{episode.audio_mime_type === 'audio/x-m4a' ? 'M4A' : 'MP3'}</span>
          </div>
        </div>
      ) : (
        <Banner variant="secondary" description="This episode has no audio yet. Upload an MP3 or M4A, or download it from a link." />
      )}

      {!readOnly && (
        <>
          <div className="space-y-3">
            <input
              ref={input}
              type="file"
              accept="audio/mpeg,audio/mp3,audio/x-m4a,audio/mp4,.mp3,.m4a"
              className="sr-only"
              aria-label="Choose audio file"
              onChange={(e) => e.target.files?.[0] && start(e.target.files[0])}
            />
            {!uploading && (
              <div className="flex flex-wrap gap-2">
                <Button variant={episode.audio_url ? 'secondary' : 'primary'} icon={UploadSimple} onClick={() => input.current?.click()} disabled={!!jobId}>
                  {episode.audio_url ? 'Replace audio' : 'Upload audio'}
                </Button>
                {episode.audio_url && !episode.is_live && episode.status !== 'scheduled' && (
                  <Button variant="secondary-destructive" icon={Trash} onClick={removeAudio}>
                    Remove audio
                  </Button>
                )}
              </div>
            )}
            {uploading && progress && (
              <div className="flex items-end gap-3" aria-live="polite">
                <div className="min-w-0 flex-1">
                  <Meter
                    label={`Uploading ${file?.name ?? ''}`}
                    value={Math.round(progress.fraction * 100)}
                    customValue={`${formatBytes(progress.loaded)} of ${formatBytes(progress.total)}${progress.rate ? ` · ${formatBytes(progress.rate)}/s · ${eta(progress)}` : ''}`}
                  />
                </div>
                <Button size="sm" variant="secondary" icon={X} onClick={() => abort.current?.abort()}>
                  Pause
                </Button>
              </div>
            )}
            {error && (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="text-sm text-kumo-danger">
                  {error}
                </p>
                {file && canResume({ file, purpose: 'audio', episodeId: episode.id }) && (
                  <>
                    <Button size="sm" onClick={() => start(file)}>
                      Resume
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={async () => {
                        await cancelUpload({ file, purpose: 'audio', episodeId: episode.id });
                        setError(null);
                        setFile(null);
                      }}
                    >
                      Discard
                    </Button>
                  </>
                )}
              </div>
            )}
            <p className="text-xs text-kumo-subtle">MP3 or M4A. Big files upload in 16 MB pieces and can resume if the connection drops.</p>
          </div>

          <div className="border-t border-kumo-line pt-4">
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
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <div className="min-w-0 flex-1">
                  <Input
                    label="Or download from a link"
                    placeholder="https://example.com/episode.mp3"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    disabled={uploading}
                  />
                </div>
                <Button icon={LinkIcon} loading={busy} disabled={!/^https?:\/\/\S+$/.test(url.trim()) || uploading} onClick={fetchUrl}>
                  Download
                </Button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
