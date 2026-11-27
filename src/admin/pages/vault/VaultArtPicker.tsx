/** Pick episode artwork from the Riffology Vault (album covers). Renders nothing when the Vault isn't enabled. */
import { useEffect, useRef, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { Input } from '@cloudflare/kumo/components/input';
import { Loader } from '@cloudflare/kumo/components/loader';
import { XIcon } from '../../components/icons';
import { api } from '../../lib/api';
import { errorMessage } from '../../components/format';

export interface VaultArtPickerProps {
  episodeId: number;
  /** Search hint, e.g. the episode title. */
  query: string;
  /** Called with the R2 key of the imported artwork. */
  onPicked: (artworkKey: string) => void;
}

interface Hit {
  mbid: string;
  title: string;
  artist: string;
  year: string;
  thumb: string;
}

/** "RIFF075 - Metallica - Master of Puppets" -> "Metallica Master of Puppets" */
export function queryFromTitle(title: string): string {
  return (title || '')
    .replace(/^\s*[A-Z]{2,}\d+\s*[-–—:|]\s*/i, '')
    .replace(/\s+[-–—:|]\s+/g, ' ')
    .trim();
}

export default function VaultArtPicker({ episodeId, query, onPicked }: VaultArtPickerProps) {
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>({ text: '' });
  const [searching, setSearching] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    api
      .get<{ enabled: boolean }>('/api/vault/status')
      .then((r) => alive && setEnabled(r.enabled))
      .catch(() => alive && setEnabled(false));
    return () => {
      alive = false;
    };
  }, []);

  const search = async (text: string) => {
    const term = text.trim();
    const mine = ++seq.current;
    if (term.length < 2) {
      setHits([]);
      setStatus({ text: 'Type at least 2 characters.' });
      return;
    }
    setSearching(true);
    setStatus({ text: 'Searching…' });
    try {
      const r = await api.get<{ results: Hit[] }>(`/api/vault/search?q=${encodeURIComponent(term)}`);
      if (mine !== seq.current) return;
      setHits(r.results);
      setStatus({ text: r.results.length ? `${r.results.length} album${r.results.length === 1 ? '' : 's'}. Choose a cover.` : 'No albums with cover art found. The Vault may not have this artist yet.' });
    } catch (e) {
      if (mine !== seq.current) return;
      setHits([]);
      setStatus({ text: errorMessage(e), error: true });
    } finally {
      if (mine === seq.current) setSearching(false);
    }
  };

  const onType = (v: string) => {
    setQ(v);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void search(v), 300);
  };

  const openPicker = () => {
    const start = queryFromTitle(query);
    setOpen(true);
    if (start && start !== q) {
      setQ(start);
      void search(start);
    } else if (!q) {
      setHits([]);
      setStatus({ text: 'Search by artist or album.' });
    }
  };

  const choose = async (hit: Hit) => {
    setPicking(hit.mbid);
    setStatus({ text: 'Copying the podcast artwork…' });
    try {
      const r = await api.post<{ artwork_key: string; warnings?: string[] }>('/api/vault/import', {
        mbid: hit.mbid,
        episode_id: episodeId,
        title: hit.title,
        artist: hit.artist,
      });
      setOpen(false);
      onPicked(r.artwork_key);
    } catch (e) {
      setStatus({ text: errorMessage(e), error: true });
    } finally {
      setPicking(null);
    }
  };

  if (!enabled) return null;

  return (
    <>
      <Button variant="secondary" onClick={openPicker}>
        Find album art
      </Button>
      <Dialog.Root open={open} onOpenChange={(o: boolean) => setOpen(o)}>
        <Dialog size="lg" className="flex max-h-[85vh] flex-col p-6">
          <div className="mb-4 flex items-start justify-between gap-4">
            <Dialog.Title className="text-lg font-semibold text-kumo-strong">Album art from the Riffology Vault</Dialog.Title>
            <Dialog.Close render={(props) => <Button {...props} variant="ghost" shape="square" icon={<XIcon size={16} />} aria-label="Close" />} />
          </div>
          <form
            onSubmit={(e) => {
              // Lives outside the episode form, but never let Enter submit anything.
              e.preventDefault();
              e.stopPropagation();
              clearTimeout(timer.current);
              void search(q);
            }}
          >
            <Input label="Search" type="search" value={q} autoFocus onChange={(e) => onType(e.target.value)} placeholder="Artist or album…" autoComplete="off" />
          </form>
          <p role="status" aria-live="polite" className={`mt-2 flex items-center gap-2 text-sm ${status.error ? 'text-kumo-danger' : 'text-kumo-subtle'}`}>
            {(searching || picking) && <Loader size="sm" />}
            {status.text}
          </p>
          <ul className="mt-3 grid min-h-0 flex-1 grid-cols-2 gap-3 overflow-y-auto sm:grid-cols-3 md:grid-cols-4">
            {hits.map((hit) => (
              <li key={hit.mbid}>
                <button
                  type="button"
                  disabled={!!picking}
                  onClick={() => void choose(hit)}
                  className={`w-full rounded-lg p-1.5 text-left transition-colors hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none disabled:cursor-wait ${picking === hit.mbid ? 'opacity-50' : ''}`}
                  aria-label={`Use the cover of ${hit.title} by ${hit.artist}`}
                >
                  <img src={hit.thumb} alt="" loading="lazy" className="aspect-square w-full rounded-md bg-kumo-tint object-cover ring ring-kumo-hairline" />
                  <span className="mt-2 block text-sm leading-tight font-medium text-kumo-strong">{hit.title}</span>
                  <span className="block text-xs text-kumo-subtle">{[hit.artist, hit.year].filter(Boolean).join(' · ')}</span>
                </button>
              </li>
            ))}
          </ul>
        </Dialog>
      </Dialog.Root>
    </>
  );
}
