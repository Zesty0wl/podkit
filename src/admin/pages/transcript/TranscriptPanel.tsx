/** Transcript tools for one episode, embedded in the episode editor (AssemblyAI jobs, speaker names, VTT upload/edit). */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Loader } from '@cloudflare/kumo/components/loader';
import { Select } from '@cloudflare/kumo/components/select';
import { ArrowsLeftRight, DownloadSimple, MagnifyingGlass, Microphone, Plus, Trash, UploadSimple, Warning, X } from '@phosphor-icons/react';
import { api } from '../../lib/api';
import { useApi, useJob } from '../../lib/hooks';
import { useConfirm } from '../../components/ConfirmDialog';
import { errorMessage, formatDateTime, JobProgress } from '../zen/common';

export interface TranscriptPanelProps {
  episodeId: number;
  /** Called after the transcript changes so the editor can refresh the episode. */
  onChange?: () => void;
}

interface Status {
  episode_id: number;
  configured: boolean;
  has_audio: boolean;
  has_transcript: boolean;
  transcript_key: string | null;
  transcript_url: string | null;
  status: string;
  job_id: string | null;
  job: { id: string; status: string; progress: number; message: string; error: string | null } | null;
  speakers: { detected?: string[]; names?: string[]; mapping?: Record<string, string>; utterance_count?: number; speech_model?: string };
  last: { status: string; error: string; speech_model: string; word_count: number; completed_at: string | null; created_at: string; speakers: string[] } | null;
}

interface Content {
  cues: { start: number; start_label: string; speaker: string | null; speaker_letter: string | null; text: string }[];
  segments: { start: number; start_label: string; speaker: string | null; speaker_letter: string | null; text: string }[];
  speakers: Record<string, string>;
  cue_count: number;
}

function SpeakerNames({ names, setNames }: { names: string[]; setNames: (n: string[]) => void }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-kumo-subtle">
        Name the speakers in the order they first speak (A, B, C…). The number of names tells AssemblyAI how many voices to expect; leave them empty to let it decide.
      </p>
      {names.map((n, i) => (
        <div key={i} className="flex items-center gap-2">
          <span className="w-6 text-sm font-medium text-kumo-subtle">{String.fromCharCode(65 + i)}</span>
          <Input aria-label={`Speaker ${String.fromCharCode(65 + i)}`} placeholder="Name" className="w-64" value={n} onChange={(e) => setNames(names.map((x, k) => (k === i ? e.target.value : x)))} />
          <Button size="sm" variant="ghost" shape="square" aria-label="Remove speaker" icon={<X />} onClick={() => setNames(names.filter((_, k) => k !== i))} />
        </div>
      ))}
      {names.length < 10 && (
        <div>
          <Button size="sm" variant="secondary" icon={<Plus />} onClick={() => setNames([...names, ''])}>
            Add speaker
          </Button>
        </div>
      )}
    </div>
  );
}

function Highlight({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const parts = text.split(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'));
  return (
    <>
      {parts.map((p, i) =>
        p.toLowerCase() === q.toLowerCase() ? (
          <mark key={i} className="rounded bg-kumo-warning-tint px-0.5 text-kumo-default">
            {p}
          </mark>
        ) : (
          p
        ),
      )}
    </>
  );
}

function TranscriptViewer({ episodeId, version }: { episodeId: number; version: number }) {
  const { data, error, loading } = useApi<Content>(`/api/transcripts/${episodeId}/content?v=${version}`);
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const segs = data?.segments ?? [];
    const needle = q.trim().toLowerCase();
    return needle ? segs.filter((s) => s.text.toLowerCase().includes(needle) || (s.speaker ?? '').toLowerCase().includes(needle)) : segs;
  }, [data, q]);
  if (loading && !data) return <Loader />;
  if (error) return <Banner variant="error" title="Couldn't load the transcript" description={error.message} />;
  if (!data) return null;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <Input aria-label="Search the transcript" placeholder="Search the transcript" className="w-72" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="text-sm text-kumo-subtle">
          {q.trim() ? `${shown.length} matching turn${shown.length === 1 ? '' : 's'}` : `${data.segments.length} turns, ${data.cue_count} cues`}
        </span>
      </div>
      <div className="max-h-[32rem] overflow-y-auto rounded-lg border border-kumo-line">
        {shown.map((s, i) => (
          <div key={i} className="flex gap-3 border-b border-kumo-hairline px-3 py-2 text-sm last:border-b-0">
            <span className="w-16 shrink-0 font-mono text-xs text-kumo-subtle tabular-nums">{s.start_label}</span>
            <div>
              {s.speaker && (
                <span className="mr-2 font-semibold text-kumo-strong">
                  <Highlight text={s.speaker} q={q.trim()} />
                </span>
              )}
              <Highlight text={s.text} q={q.trim()} />
            </div>
          </div>
        ))}
        {!shown.length && <p className="p-4 text-sm text-kumo-subtle">Nothing matches.</p>}
      </div>
    </div>
  );
}

export default function TranscriptPanel({ episodeId, onChange }: TranscriptPanelProps) {
  const { data, error, loading, reload } = useApi<Status>(`/api/transcripts/${episodeId}`);
  const [names, setNames] = useState<string[]>(['', '']);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [viewing, setViewing] = useState(false);
  const [version, setVersion] = useState(0);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [swap, setSwap] = useState<{ from: string; to: string }>({ from: 'A', to: 'B' });
  const [retranscribe, setRetranscribe] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [confirmEl, confirm] = useConfirm();

  const activeJob = data && (data.status === 'queued' || data.status === 'processing') && data.job && (data.job.status === 'queued' || data.job.status === 'running') ? data.job.id : null;
  const job = useJob(activeJob, 4000);

  useEffect(() => {
    if (!data) return;
    setMapping(data.speakers.mapping ?? {});
    const prev = data.speakers.names?.length ? data.speakers.names : data.last?.speakers;
    if (prev?.length) setNames(prev);
  }, [data]);

  const handled = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    if (job && job.status !== 'queued' && job.status !== 'running' && handled.current !== job.id) {
      handled.current = job.id;
      void reload();
      setVersion((v) => v + 1);
      if (job.status === 'done') onChangeRef.current?.();
    }
  }, [job, reload]);

  const act = async (key: string, fn: () => Promise<unknown>, success?: string) => {
    setBusy(key);
    setMsg(null);
    try {
      await fn();
      if (success) setMsg({ ok: true, text: success });
      await reload();
      setVersion((v) => v + 1);
      onChange?.();
    } catch (e) {
      setMsg({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const start = () =>
    act('start', async () => {
      await api.post(`/api/transcripts/${episodeId}/start`, { speakers: names.map((n) => n.trim()).filter(Boolean) });
      setRetranscribe(false);
    });
  const cancel = () => act('cancel', () => api.post(`/api/transcripts/${episodeId}/cancel`), 'Transcription cancelled');
  const saveNames = () => act('names', () => api.put(`/api/transcripts/${episodeId}/speakers`, { mapping }), 'Speaker names saved');
  const doSwap = () => act('swap', async () => setMsg({ ok: true, text: (await api.post<{ message: string }>(`/api/transcripts/${episodeId}/swap`, swap)).message }));
  const remove = async () => {
    const ok = await confirm({ title: 'Delete this transcript?', description: 'Podcast apps will stop showing it.', confirmLabel: 'Delete', destructive: true });
    if (!ok) return;
    void act('delete', () => api.del(`/api/transcripts/${episodeId}/vtt`), 'Transcript deleted');
  };
  const upload = (file: File) => {
    const form = new FormData();
    form.append('file', file);
    void act('upload', () => api.put(`/api/transcripts/${episodeId}/vtt`, form), 'Transcript uploaded');
  };

  const letters = Object.keys(data?.speakers.mapping ?? {}).sort();
  const running = !!activeJob && (!job || job.status === 'queued' || job.status === 'running');
  const failed = data?.status === 'error' || (job && job.status === 'error');

  return (
    <LayerCard>
      {confirmEl}
      <LayerCard.Secondary className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2 font-medium">
          <Microphone size={18} /> Transcript
        </span>
        {data?.has_transcript ? <Badge variant="success">Available</Badge> : running ? <Badge variant="info">Transcribing</Badge> : <Badge variant="neutral">None</Badge>}
      </LayerCard.Secondary>
      <LayerCard.Primary className="flex flex-col gap-4">
        {loading && !data && <Loader />}
        {error && <Banner variant="error" title="Couldn't load the transcript status" description={error.message} />}
        {msg && <p className={`text-sm ${msg.ok ? 'text-kumo-success' : 'text-kumo-danger'}`}>{msg.text}</p>}

        {data && running && (
          <div className="flex flex-col gap-3">
            <JobProgress job={job} label="Transcribing with AssemblyAI" startedAt={data.last ? Date.parse(data.last.created_at) : null} />
            <div>
              <Button size="sm" variant="secondary-destructive" loading={busy === 'cancel'} onClick={() => void cancel()}>
                Cancel transcription
              </Button>
            </div>
          </div>
        )}

        {data && !running && failed && (
          <Banner
            variant="error"
            icon={<Warning weight="fill" />}
            title="The last transcription failed"
            description={job?.error || data.job?.error || data.last?.error || 'No details were recorded.'}
          />
        )}

        {data && !running && (!data.has_transcript || retranscribe) && (
          <div className="flex flex-col gap-3">
            {!data.configured ? (
              <Banner variant="alert" title="AssemblyAI isn't set up" description="An admin can add an AssemblyAI API key in AI & transcription settings." />
            ) : !data.has_audio ? (
              <p className="text-sm text-kumo-subtle">Upload the episode's audio first, then transcribe it here.</p>
            ) : (
              <>
                <SpeakerNames names={names} setNames={setNames} />
                <div className="flex gap-2">
                  <Button variant="primary" loading={busy === 'start'} onClick={() => void start()}>
                    {data.has_transcript ? 'Transcribe again' : 'Transcribe with AssemblyAI'}
                  </Button>
                  {retranscribe && (
                    <Button variant="ghost" onClick={() => setRetranscribe(false)}>
                      Keep the current transcript
                    </Button>
                  )}
                </div>
                {data.has_transcript && <p className="text-xs text-kumo-subtle">The new transcript replaces the current one when it's ready.</p>}
              </>
            )}
          </div>
        )}

        {data?.has_transcript && (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-kumo-subtle">
              {data.speakers.utterance_count ? `${data.speakers.utterance_count.toLocaleString('en-GB')} cues` : 'Transcript stored'}
              {data.speakers.speech_model ? ` · ${data.speakers.speech_model}` : ''}
              {data.last?.completed_at && data.last.status === 'completed' ? ` · transcribed ${formatDateTime(data.last.completed_at)}` : ''}
              {data.transcript_key ? ` · ${data.transcript_key}` : ''}
            </p>

            {letters.length > 0 && (
              <div className="flex flex-col gap-2">
                <h4 className="text-sm font-medium">Speaker names</h4>
                {letters.map((l) => (
                  <div key={l} className="flex items-center gap-2">
                    <span className="w-6 text-sm font-medium text-kumo-subtle">{l}</span>
                    <Input aria-label={`Name for speaker ${l}`} className="w-64" value={mapping[l] ?? ''} onChange={(e) => setMapping({ ...mapping, [l]: e.target.value })} />
                  </div>
                ))}
                <div>
                  <Button size="sm" variant="secondary" loading={busy === 'names'} onClick={() => void saveNames()}>
                    Save names
                  </Button>
                </div>
              </div>
            )}

            {letters.length >= 2 && (
              <div className="flex flex-col gap-2">
                <h4 className="text-sm font-medium">Swap speakers</h4>
                <p className="text-xs text-kumo-subtle">If the voices are right but the names are the wrong way round, swap the names of two speakers throughout.</p>
                <div className="flex flex-wrap items-end gap-2">
                  <Select aria-label="First speaker" className="w-48" value={swap.from} onValueChange={(v) => setSwap({ ...swap, from: String(v ?? 'A') })} items={Object.fromEntries(letters.map((l) => [l, `${l}: ${data.speakers.mapping?.[l] ?? ''}`]))} />
                  <ArrowsLeftRight className="mb-2" />
                  <Select aria-label="Second speaker" className="w-48" value={swap.to} onValueChange={(v) => setSwap({ ...swap, to: String(v ?? 'B') })} items={Object.fromEntries(letters.map((l) => [l, `${l}: ${data.speakers.mapping?.[l] ?? ''}`]))} />
                  <Button size="sm" variant="secondary" loading={busy === 'swap'} disabled={swap.from === swap.to} onClick={() => void doSwap()}>
                    Swap
                  </Button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" icon={<MagnifyingGlass />} onClick={() => setViewing(!viewing)}>
                {viewing ? 'Hide transcript' : 'View and search'}
              </Button>
              <a href={`/api/transcripts/${episodeId}/vtt`} download>
                <Button size="sm" variant="secondary" icon={<DownloadSimple />}>
                  Download VTT
                </Button>
              </a>
              <Button size="sm" variant="secondary" icon={<UploadSimple />} loading={busy === 'upload'} onClick={() => fileRef.current?.click()}>
                Replace with a VTT file
              </Button>
              {data.configured && data.has_audio && !retranscribe && !running && (
                <Button size="sm" variant="secondary" icon={<Microphone />} onClick={() => setRetranscribe(true)}>
                  Transcribe again
                </Button>
              )}
              <Button size="sm" variant="secondary-destructive" icon={<Trash />} loading={busy === 'delete'} onClick={remove}>
                Delete
              </Button>
            </div>
            {viewing && <TranscriptViewer episodeId={episodeId} version={version} />}
          </div>
        )}

        {data && !data.has_transcript && !running && (
          <div>
            <Button size="sm" variant="ghost" icon={<UploadSimple />} loading={busy === 'upload'} onClick={() => fileRef.current?.click()}>
              Or upload a VTT file
            </Button>
          </div>
        )}
        <input
          ref={fileRef}
          type="file"
          accept=".vtt,text/vtt"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) upload(f);
          }}
        />
      </LayerCard.Primary>
    </LayerCard>
  );
}
