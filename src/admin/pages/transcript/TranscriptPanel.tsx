/** Transcript tools for one episode, embedded in the episode editor (AssemblyAI or own-computer jobs, speaker names, VTT upload/edit). */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Loader } from '@cloudflare/kumo/components/loader';
import { Select } from '@cloudflare/kumo/components/select';
import { AlertIcon, KebabHorizontalIcon, SearchIcon, XIcon } from '../../components/icons';
import { InputGroup } from '@cloudflare/kumo/components/input-group';
import { api } from '../../lib/api';
import { useApi, useJob } from '../../lib/hooks';
import { useConfirm } from '../../components/ConfirmDialog';
import { errorMessage, formatDateTime, JobProgress } from '../zen/common';

export interface TranscriptPanelProps {
  episodeId: number;
  /** Called after the transcript changes so the editor can refresh the episode. */
  onChange?: () => void;
}

type Provider = 'assemblyai' | 'local';

interface Status {
  episode_id: number;
  /** AssemblyAI has a key. */
  configured: boolean;
  /** Transcribing on the owner's computer is turned on. */
  local: boolean;
  has_audio: boolean;
  has_transcript: boolean;
  transcript_key: string | null;
  transcript_url: string | null;
  status: string;
  job_id: string | null;
  job: { id: string; status: string; progress: number; message: string; error: string | null } | null;
  speakers: { detected?: string[]; names?: string[]; mapping?: Record<string, string>; utterance_count?: number; speech_model?: string };
  last: { provider: Provider; status: string; error: string; speech_model: string; word_count: number; completed_at: string | null; created_at: string; speakers: string[] } | null;
}

interface Content {
  cues: { start: number; start_label: string; speaker: string | null; speaker_letter: string | null; text: string }[];
  segments: { start: number; start_label: string; speaker: string | null; speaker_letter: string | null; text: string }[];
  speakers: Record<string, string>;
  cue_count: number;
}

function SpeakerNames({ names, setNames, provider }: { names: string[]; setNames: (n: string[]) => void; provider: Provider }) {
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1 text-base font-medium text-kumo-default">Speakers</legend>
      <p className="-mt-1 text-sm text-kumo-subtle">
        {provider === 'local'
          ? 'Optional. Your computer already names the voices it knows. If there’s a guest, name everyone who speaks.'
          : 'Name them in the order they first speak. The number of names tells AssemblyAI how many voices to expect; leave them empty to let it decide.'}
      </p>
      <ul className="flex flex-col gap-2">
        {names.map((n, i) => (
          <li key={i} className="flex items-center gap-3">
            <span className="w-5 text-sm font-medium text-kumo-subtle tabular-nums">{String.fromCharCode(65 + i)}</span>
            <Input
              aria-label={`Speaker ${String.fromCharCode(65 + i)}`}
              placeholder="Name (optional)"
              className="w-full sm:w-72"
              value={n}
              onChange={(e) => setNames(names.map((x, k) => (k === i ? e.target.value : x)))}
            />
            <Button
              variant="ghost"
              shape="square"
              aria-label={`Remove speaker ${String.fromCharCode(65 + i)}`}
              title="Remove"
              icon={<XIcon size={16} />}
              onClick={() => setNames(names.filter((_, k) => k !== i))}
            />
          </li>
        ))}
      </ul>
      {names.length < 10 && (
        <div>
          <Button variant="secondary" onClick={() => setNames([...names, ''])}>
            Add speaker
          </Button>
        </div>
      )}
    </fieldset>
  );
}

/** Save the episode's VTT file (an <a download> click, as the menu can't hold a link). */
function downloadVtt(episodeId: number) {
  const a = document.createElement('a');
  a.href = `/api/transcripts/${episodeId}/vtt`;
  a.download = '';
  document.body.append(a);
  a.click();
  a.remove();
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
        <InputGroup className="w-full sm:w-72">
          <InputGroup.Addon>
            <SearchIcon size={16} className="text-kumo-subtle" />
          </InputGroup.Addon>
          <InputGroup.Input
            type="search"
            aria-label="Search the transcript"
            placeholder="Search the transcript"
            value={q}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setQ(e.target.value)}
          />
        </InputGroup>
        <span className="text-sm text-kumo-subtle">
          {q.trim() ? `${shown.length} matching turn${shown.length === 1 ? '' : 's'}` : `${data.segments.length} turns, ${data.cue_count} cues`}
        </span>
      </div>
      <div className="max-h-[32rem] overflow-y-auto rounded-lg bg-kumo-recessed ring ring-kumo-line">
        {shown.map((s, i) => (
          <div key={i} className="flex gap-4 border-b border-kumo-line px-4 py-3 text-base leading-relaxed last:border-b-0">
            <span className="w-16 shrink-0 pt-0.5 text-sm text-kumo-subtle tabular-nums">{s.start_label}</span>
            <div className="min-w-0 text-kumo-default">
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
  const [chosen, setChosen] = useState<Provider | null>(null);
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

  /** A new transcript waiting for its speakers to be checked (shown open with a prompt). */
  const [review, setReview] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const reviewKey = `podkit:transcript-reviewed:${episodeId}`;

  // A transcript from a job that finished while away (or here) opens once for checking.
  useEffect(() => {
    if (!data?.has_transcript || !data.job_id || data.last?.status !== 'completed') return;
    let seen: string | null = null;
    try {
      seen = localStorage.getItem(reviewKey);
    } catch {
      /* storage unavailable */
    }
    if (seen === data.job_id) return;
    setReview(true);
    setViewing(true);
  }, [data, reviewKey]);

  const finishReview = () => {
    setReview(false);
    try {
      if (data?.job_id) localStorage.setItem(reviewKey, data.job_id);
    } catch {
      /* storage unavailable */
    }
  };

  const handled = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    if (job && job.status !== 'queued' && job.status !== 'running' && handled.current !== job.id) {
      handled.current = job.id;
      void reload();
      setVersion((v) => v + 1);
      if (job.status === 'done') {
        onChangeRef.current?.();
        // Just finished here: open it and bring it into view for checking.
        setReview(true);
        setViewing(true);
        requestAnimationFrame(() => rootRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
      }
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

  const canTranscribe = !!data && (data.configured || data.local);
  const provider: Provider = data?.configured && data.local ? (chosen ?? data.last?.provider ?? 'assemblyai') : data?.local ? 'local' : 'assemblyai';
  const lastLocal = data?.last?.provider === 'local';

  const start = () =>
    act('start', async () => {
      await api.post(`/api/transcripts/${episodeId}/start`, { provider, speakers: names.map((n) => n.trim()).filter(Boolean) });
      setRetranscribe(false);
    });
  const cancel = () => act('cancel', () => api.post(`/api/transcripts/${episodeId}/cancel`), 'Transcription cancelled');
  const saveNames = () => act('names', () => api.put(`/api/transcripts/${episodeId}/speakers`, { mapping }), 'Speaker names saved');
  const doSwap = () => act('swap', async () => setMsg({ ok: true, text: (await api.post<{ message: string }>(`/api/transcripts/${episodeId}/swap`, swap)).message }));
  const quickSwap = (a: string, b: string) =>
    act('swap', async () => setMsg({ ok: true, text: (await api.post<{ message: string }>(`/api/transcripts/${episodeId}/swap`, { from: a, to: b })).message }));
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

  const statusLine = data?.has_transcript
    ? [
        data.speakers.utterance_count ? `${data.speakers.utterance_count.toLocaleString('en-GB')} cues` : 'Transcript stored',
        data.speakers.speech_model,
        data.last?.completed_at && data.last.status === 'completed' ? `transcribed ${formatDateTime(data.last.completed_at)}` : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  return (
    <div ref={rootRef} className="flex scroll-mt-24 flex-col gap-5">
      {confirmEl}
      {loading && !data && <Loader />}
      {error && <Banner variant="error" title="Couldn't load the transcript status" description={error.message} />}
      {msg && (
        <p role="status" className={`text-sm ${msg.ok ? 'text-kumo-success' : 'text-kumo-danger'}`}>
          {msg.text}
        </p>
      )}

      {data && running && (
        <div className="flex flex-col gap-3 rounded-lg bg-kumo-recessed p-4">
          <JobProgress job={job} label={lastLocal ? 'Transcribing on your computer' : 'Transcribing with AssemblyAI'} startedAt={data.last ? Date.parse(data.last.created_at) : null} />
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm text-kumo-subtle">{!lastLocal
                ? 'This usually takes a few minutes. You can leave this page.'
                : (job?.status ?? data.job?.status) === 'queued'
                  ? 'It starts when the transcriber on your computer next runs. You can leave this page.'
                  : 'You can leave this page.'}</p>
            <Button variant="secondary-destructive" loading={busy === 'cancel'} onClick={() => void cancel()}>
              Cancel transcription
            </Button>
          </div>
        </div>
      )}

      {data && !running && failed && (
        <Banner
          variant="error"
          icon={<AlertIcon size={16} />}
          title="The last transcription failed"
          description={job?.error || data.job?.error || data.last?.error || 'No details were recorded.'}
        />
      )}

      {data?.has_transcript && review && !retranscribe && (
        <div role="status" className="flex flex-col gap-3 rounded-lg bg-kumo-recessed p-4 ring ring-kumo-line">
          <div>
            <p className="text-base font-medium text-kumo-strong">New transcript: check who’s who</p>
            <p className="text-sm text-kumo-subtle">
              {lastLocal
                ? 'Your computer names the voices it knows by their sound. Read the first few turns below. If the names are the wrong way round, swap them.'
                : 'AssemblyAI tells voices apart but can’t know names, so it guesses them from the order you gave. Read the first few turns below. If the names are the wrong way round, swap them.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {letters.length === 2 && (
              <Button variant="secondary" loading={busy === 'swap'} onClick={() => void quickSwap(letters[0], letters[1])}>
                Swap {data.speakers.mapping?.[letters[0]] || letters[0]} and {data.speakers.mapping?.[letters[1]] || letters[1]}
              </Button>
            )}
            <Button variant="primary" onClick={finishReview}>
              Names look right
            </Button>
          </div>
          {letters.length > 2 && <p className="text-sm text-kumo-subtle">With more than two speakers, use Speaker names and Swap below.</p>}
        </div>
      )}
      {data?.has_transcript && review && !retranscribe && viewing && <TranscriptViewer episodeId={episodeId} version={version} />}

      {data?.has_transcript && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p className="text-base font-medium text-kumo-strong">Transcript ready</p>
            <p className="truncate text-sm text-kumo-subtle" title={data.transcript_key ?? undefined}>
              {statusLine}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => setViewing(!viewing)} aria-expanded={viewing}>
              {viewing ? 'Hide transcript' : 'View transcript'}
            </Button>
            <DropdownMenu>
              <DropdownMenu.Trigger
                render={<Button variant="ghost" shape="square" aria-label="More transcript actions" title="More" icon={<KebabHorizontalIcon size={16} />} />}
              />
              <DropdownMenu.Content>
                <DropdownMenu.Item onClick={() => downloadVtt(episodeId)}>Download VTT file</DropdownMenu.Item>
                <DropdownMenu.Item onClick={() => fileRef.current?.click()}>Replace with a VTT file…</DropdownMenu.Item>
                {canTranscribe && data.has_audio && !retranscribe && !running && (
                  <DropdownMenu.Item onClick={() => setRetranscribe(true)}>Transcribe again…</DropdownMenu.Item>
                )}
                <DropdownMenu.Separator />
                <DropdownMenu.Item variant="danger" onClick={() => void remove()}>
                  Delete transcript…
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu>
          </div>
        </div>
      )}

      {data && !running && (!data.has_transcript || retranscribe) && (
        <div className={`flex flex-col gap-4 ${data.has_transcript ? 'rounded-lg bg-kumo-recessed p-4' : ''}`}>
          {!canTranscribe ? (
            <div className="flex flex-col gap-3">
              <p className="text-base text-kumo-default">No transcript yet.</p>
              <p className="text-sm text-kumo-subtle">
                Upload a VTT file, or ask an admin to set up AssemblyAI or your own computer in AI and transcription settings.
              </p>
            </div>
          ) : !data.has_audio ? (
            <p className="text-base text-kumo-subtle">Add the episode’s audio first, then transcribe it here, or upload a VTT file.</p>
          ) : (
            <>
              {data.configured && data.local && (
                <Select
                  label="Transcribe with"
                  className="w-full sm:w-72"
                  value={provider}
                  onValueChange={(v) => setChosen(v === 'local' ? 'local' : 'assemblyai')}
                  items={{ assemblyai: 'AssemblyAI', local: 'Your own computer' }}
                />
              )}
              <SpeakerNames names={names} setNames={setNames} provider={provider} />
              {data.has_transcript && <p className="text-sm text-kumo-subtle">The new transcript replaces the current one when it’s ready.</p>}
            </>
          )}
          <div className="flex flex-wrap items-center gap-2 border-t border-kumo-line pt-4">
            {canTranscribe && data.has_audio && (
              <Button variant="primary" loading={busy === 'start'} onClick={() => void start()}>
                {data.has_transcript ? 'Transcribe again' : provider === 'local' ? 'Transcribe on your computer' : 'Transcribe with AssemblyAI'}
              </Button>
            )}
            {retranscribe ? (
              <Button variant="ghost" onClick={() => setRetranscribe(false)}>
                Keep the current transcript
              </Button>
            ) : (
              <Button variant="secondary" loading={busy === 'upload'} onClick={() => fileRef.current?.click()}>
                Upload a VTT file
              </Button>
            )}
          </div>
        </div>
      )}

      {data?.has_transcript && !retranscribe && letters.length > 0 && (
        <div className="flex flex-col gap-3 border-t border-kumo-line pt-5">
          <div>
            <h3 className="text-base font-medium text-kumo-default">Speaker names</h3>
            <p className="text-sm text-kumo-subtle">Shown in the transcript in podcast apps.</p>
          </div>
          <ul className="flex flex-col gap-2">
            {letters.map((l) => (
              <li key={l} className="flex items-center gap-3">
                <span className="w-5 text-sm font-medium text-kumo-subtle">{l}</span>
                <Input aria-label={`Name for speaker ${l}`} className="w-full sm:w-72" value={mapping[l] ?? ''} onChange={(e) => setMapping({ ...mapping, [l]: e.target.value })} />
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-end gap-x-6 gap-y-4">
            <Button
              variant="secondary"
              loading={busy === 'names'}
              disabled={JSON.stringify(mapping) === JSON.stringify(data.speakers.mapping ?? {})}
              onClick={() => void saveNames()}
            >
              Save names
            </Button>
          </div>
          {letters.length >= 2 && (
            <div className="mt-2 flex flex-col gap-2">
              <p className="text-sm text-kumo-subtle">Voices right but names the wrong way round? Swap two speakers throughout.</p>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  aria-label="First speaker"
                  className="w-44"
                  value={swap.from}
                  onValueChange={(v) => setSwap({ ...swap, from: String(v ?? 'A') })}
                  items={Object.fromEntries(letters.map((l) => [l, `${l}: ${data.speakers.mapping?.[l] ?? ''}`]))}
                />
                <span className="text-sm text-kumo-subtle">and</span>
                <Select
                  aria-label="Second speaker"
                  className="w-44"
                  value={swap.to}
                  onValueChange={(v) => setSwap({ ...swap, to: String(v ?? 'B') })}
                  items={Object.fromEntries(letters.map((l) => [l, `${l}: ${data.speakers.mapping?.[l] ?? ''}`]))}
                />
                <Button variant="secondary" loading={busy === 'swap'} disabled={swap.from === swap.to} onClick={() => void doSwap()}>
                  Swap
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {data?.has_transcript && viewing && !(review && !retranscribe) && <TranscriptViewer episodeId={episodeId} version={version} />}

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
    </div>
  );
}
