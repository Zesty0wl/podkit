#!/usr/bin/env python3
"""Transcribe PodKit episodes on your own Mac. See README.md.

  transcriber.py              do everything that is waiting, then stop (what launchd runs)
  transcriber.py --check      check the setup without taking any work
  transcriber.py --file x.mp3 [--names Ann,Bo] [--out x.vtt]   transcribe a file, without PodKit

PodKit keeps the queue; this only ever makes requests to it, so nothing on your network is opened up.
"""
import argparse, fcntl, json, os, re, socket, subprocess, sys, tempfile, time, wave
import urllib.error, urllib.parse, urllib.request
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.path.expanduser('~/.config/podkit-transcriber')
SR = 16000
OTHER = 'Other voice'
DEFAULTS = {
    'url': '',  # the address of your PodKit console, e.g. https://podcast.example.com
    'model': 'NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-NVFP4',
    'server': 'http://localhost:8000',  # oMLX
    'language': 'en',
    'voices': os.path.join(HOME, 'voices'),  # one folder per person, holding clips of only that person
    'name': '',  # shown in PodKit; defaults to this Mac's name
}


class Dropped(Exception):
    """PodKit says this episode was cancelled or taken over."""


class Held(Exception):
    """The transcript failed its checks, so it was not sent."""


class Unavailable(Exception):
    """Something this needs isn't running or isn't set up."""


def log(*a):
    print(time.strftime('%Y-%m-%d %H:%M:%S'), *a, flush=True)


# ---------------------------------------------------------------- PodKit

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):
        return None  # never carry the token to another address


class PodKit:
    def __init__(self, cfg):
        u = urllib.parse.urlsplit(cfg['url'])
        local = u.hostname in ('localhost', '127.0.0.1')
        if not u.hostname or (u.scheme != 'https' and not local):
            raise Unavailable(f'Set "url" in {HOME}/config.json to your PodKit address, starting https://')
        self.origin = f'{u.scheme}://{u.netloc}'
        self.name = cfg['name'] or socket.gethostname().split('.')[0]
        r = subprocess.run(['security', 'find-generic-password', '-s', 'podkit-transcriber', '-a', u.netloc, '-w'], capture_output=True, text=True)
        self.token = r.stdout.strip()
        if not self.token:
            raise Unavailable(f'No token saved. Run: security add-generic-password -U -s podkit-transcriber -a {u.netloc} -w')
        self.web = urllib.request.build_opener(NoRedirect)

    def call(self, method, path, body=None, kind='application/json'):
        data = body if isinstance(body, bytes) else None if body is None else json.dumps(body).encode()
        for attempt in range(5):
            req = urllib.request.Request(self.origin + path, data=data, method=method, headers={
                'Authorization': 'Bearer ' + self.token, 'Content-Type': kind, 'User-Agent': 'podkit-transcriber/1.0'})
            try:
                with self.web.open(req, timeout=60) as f:
                    return json.loads(f.read())
            except urllib.error.HTTPError as e:
                text = e.read()[:300].decode('utf8', 'replace')
                if e.code == 409:
                    raise Dropped(text)
                if e.code in (401, 403):
                    raise Unavailable(f'PodKit refused the token ({e.code}). It needs to belong to an editor or admin and not be read-only.')
                if e.code < 500 and e.code != 429:
                    raise RuntimeError(f'PodKit answered {e.code}: {text}')
                problem = f'PodKit answered {e.code}'
            except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
                problem = f"Couldn't reach PodKit: {getattr(e, 'reason', e)}"
            if attempt < 4:
                time.sleep(5 * 2 ** attempt)
        raise Unavailable(problem)

    def download(self, url, dest):
        if not url.startswith(self.origin + '/'):
            raise RuntimeError('PodKit gave an audio link on another address')
        for attempt in range(4):  # the link carries its own signature, so the token isn't sent
            r = subprocess.run(['curl', '-sf', '--max-time', '1500', '-o', dest, '--url', url])
            if r.returncode == 0:
                return
            time.sleep(5 * 2 ** attempt)
        raise RuntimeError("Couldn't download the episode's audio")


# ---------------------------------------------------------------- sound

def to_wav(src, dest):
    r = subprocess.run(['afconvert', '-f', 'WAVE', '-d', f'LEI16@{SR}', '-c', '1', src, dest], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError("Couldn't read the audio: " + (r.stderr.strip() or 'afconvert failed')[:200])


def read_wav(path):
    import numpy as np
    with wave.open(path) as w:
        return np.frombuffer(w.readframes(w.getnframes()), np.int16)


def runs(flags, least):
    out, i = [], 0
    while i < len(flags):
        j = i
        while j < len(flags) and flags[j] == flags[i]:
            j += 1
        if flags[i] and j - i >= least:
            out.append([i, j])
        i = j
    return out


def music_tool():
    """The music finder, built on first use. Without it (no Xcode command line tools) music is transcribed like anything else."""
    exe, src = os.path.join(HOME, 'music'), os.path.join(HERE, 'music.swift')
    if not os.path.exists(exe) or os.path.getmtime(exe) < os.path.getmtime(src):
        if subprocess.run(['xcode-select', '-p'], capture_output=True).returncode:
            return None
        if subprocess.run(['xcrun', 'swiftc', '-O', '-o', exe, src], capture_output=True).returncode:
            return None
    return exe


def long_music(wav, dur):
    """Stretches of 20 seconds or more where music plays and nobody talks. Models invent words, or loop, over these."""
    exe = music_tool()
    if not exe:
        return []
    r = subprocess.run([exe, wav], capture_output=True, text=True)
    if r.returncode:
        log('  music check failed, carrying on without it')
        return []
    n = int(dur) + 1
    music, speech = [0.0] * n, [0.0] * n
    for line in r.stdout.split():
        t, m, s, p = map(float, line.split(','))
        for i in range(int(t), min(int(t) + 3, n)):
            music[i], speech[i] = max(music[i], m, s), max(speech[i], p)
    k = [int(a >= .5 and b < .5) for a, b in zip(music, speech)]
    for a, b in runs([1 - x for x in k], 1):  # bridge short dips where speech stays low
        if b - a <= 4 and 0 < a and b < n and max(speech[a:b]) < .75:
            k[a:b] = [1] * (b - a)
    return [[a + 2, b - 2] for a, b in runs(k, 20)]


def cuts(a):
    """Cut points about ten minutes apart, each at a quiet moment."""
    import numpy as np
    out = [0]
    while len(a) - out[-1] > 11 * 60 * SR:
        lo = out[-1] + 9 * 60 * SR
        seg, k = a[lo:lo + 60 * SR], SR // 4
        e = np.convolve(np.add.reduceat(seg.astype(np.float64) ** 2, np.arange(0, len(seg), k)), [1, 1, 1], 'same')
        out.append(lo + int(np.argmin(e[2:-2]) + 2) * k + k // 2)
    return out + [len(a)]


# ---------------------------------------------------------------- the model

class Model:
    def __init__(self, cfg, tmp):
        self.cfg, self.tmp = cfg, tmp

    def ready(self):
        try:
            with urllib.request.urlopen(self.cfg['server'] + '/v1/models', timeout=10) as f:
                have = [m['id'] for m in json.loads(f.read())['data']]
        except (urllib.error.URLError, TimeoutError, ConnectionError, ValueError, KeyError) as e:
            raise Unavailable(f"oMLX isn't answering at {self.cfg['server']} ({getattr(e, 'reason', e)})")
        if self.cfg['model'] not in have:
            raise Unavailable(f"oMLX doesn't have {self.cfg['model']}")

    def piece(self, a, s, e, skip, depth=0):
        """Transcribe samples s to e. Returns segments in episode time, and any gaps. A piece that fails is halved, down to about 75 seconds."""
        import numpy as np
        keep, t = [], s
        for x, y in skip:
            x, y = int(x * SR), int(y * SR)
            if y <= t or x >= e:
                continue
            if x > t:
                keep.append((t, x))
            t = y
        if t < e:
            keep.append((t, e))
        buf, at, n = [], [], 0  # what is left, with a second of silence at each join
        for x, y in keep:
            if y - x > SR:
                at.append((n / SR, x / SR, y / SR))
                buf += [a[x:y], np.zeros(SR, np.int16)]
                n += y - x + SR
        if n < 3 * SR:
            return [], []

        def back(c):
            o, x, y = [q for q in at if q[0] <= max(c, 0)][-1]
            return round(min(x + max(c, 0) - o, y), 2)

        path = os.path.join(self.tmp, 'piece.wav')
        with wave.open(path, 'wb') as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(SR)
            w.writeframes(np.concatenate(buf).tobytes())
        r = subprocess.run(['curl', '-s', '-m', '1200', '-F', 'file=@' + path, '--form-string', 'model=' + self.cfg['model'],
                            '--form-string', 'language=' + self.cfg['language'], '--form-string', 'response_format=diarized_json',
                            '--form-string', f'max_tokens={max(600, n // SR * 11)}', self.cfg['server'] + '/v1/audio/transcriptions'], capture_output=True, text=True)
        if r.returncode == 7:
            raise RuntimeError('oMLX stopped while transcribing')
        try:
            d = json.loads(r.stdout)
        except ValueError:
            d = {}
        if 'segments' in d and 'error' not in d:
            return [dict(speaker=f"{s}:{x['speaker']}", piece=s, start=back(x['start']), end=max(back(x['start']), back(x['end'])), text=x['text'])
                    for x in d['segments'] or []], []
        log(f'  {s // SR}-{e // SR}s failed:', (r.stdout or f'curl exit {r.returncode}')[:200])
        if depth >= 3:
            return [], [[s / SR, e / SR]]
        m = (s + e) // 2
        a1, b1 = self.piece(a, s, m, skip, depth + 1)
        a2, b2 = self.piece(a, m, e, skip, depth + 1)
        return a1 + a2, b1 + b2


# ---------------------------------------------------------------- who is speaking

def unit(v):
    import numpy as np
    return v / max(float(np.linalg.norm(v)), 1e-9)


class Voices:
    """Voiceprints (ECAPA-TDNN) for the people in the voices folder."""

    def __init__(self, folder):
        self.folder, self.emb, self._prints = folder, None, None

    def names(self):
        if not os.path.isdir(self.folder):
            return []
        return sorted(d for d in os.listdir(self.folder) if not d.startswith('.') and os.path.isdir(os.path.join(self.folder, d)))

    def embed(self, a, window):
        """A voiceprint for each second of audio, from `window` seconds starting there."""
        import mlx.core as mx, numpy as np
        from mlx_audio.codec.models.ecapa_tdnn import EcapaSpeakerEmbeddingExtractor
        from mlx_audio.codec.models.ecapa_tdnn.speaker import speaker_log_mel
        if self.emb is None:
            self.emb = EcapaSpeakerEmbeddingExtractor.from_pretrained()
        x, starts, out = a.astype(np.float32) / 32768, list(range(0, len(a) - window * SR + 1, SR)), []
        for i in range(0, len(starts), 32):
            b = []
            for t in starts[i:i + 32]:
                g = speaker_log_mel(mx.array(x[t:t + window * SR]))
                b.append(g - g.mean(0, keepdims=True))
            v = self.emb.model(mx.stack(b))
            out.append(np.array((v / mx.maximum(mx.linalg.norm(v, axis=-1, keepdims=True), 1e-9)).astype(mx.float32)))
        return np.concatenate(out) if out else np.zeros((0, 192), np.float32)

    def prints(self, tmp):
        import numpy as np
        if self._prints is None:
            self._prints = {}
            for name in self.names():
                vs = []
                for f in sorted(os.listdir(os.path.join(self.folder, name))):
                    if f.lower().endswith(('.wav', '.mp3', '.m4a', '.aiff', '.flac')):
                        w = os.path.join(tmp, 'clip.wav')
                        to_wav(os.path.join(self.folder, name, f), w)
                        v = self.embed(read_wav(w), 3)
                        if len(v):
                            vs.append(unit(v.mean(0)))
                if vs:
                    self._prints[name] = unit(np.mean(vs, 0))
        return self._prints


def words(t):
    return len(re.sub(r'<[^>]*>', '', t).split())


def name_speakers(segs, dur, V, prints, expected):
    """Give every segment a 'who'. The model numbers speakers afresh in each piece, so each is matched to a voiceprint.

    prints: {name: voiceprint}; expected: names given in PodKit. Any without a voiceprint is a guest."""
    import numpy as np
    segs.sort(key=lambda x: (x['start'], x['end']))
    for x in segs:  # timings sometimes run on for minutes: nobody speaks slower than about a word a second
        x['end'] = min(x['end'], round(x['start'] + words(x['text']) + 3, 2))
    prints = dict(prints)  # every known voice counts, listed or not: people drop in, and lists get it wrong
    guests = [n for n in expected if n not in prints]
    T = len(V)
    active = {}
    for x in segs:
        active.setdefault(x['speaker'], np.zeros(int(dur * 10) + 30, bool))[int(x['start'] * 10):int(x['end'] * 10) + 1] = True
    total = sum(v.astype(int) for v in active.values()) if active else None

    def alone(k, a, b):  # seconds when only this speaker is talking
        return [t for t in range(int(np.ceil(a)), min(int(b) - 1, T)) if (active[k][t * 10:t * 10 + 20] & (total[t * 10:t * 10 + 20] == 1)).all()]

    turns = Counter(x['speaker'] for x in segs)
    piece = {x['speaker']: x['piece'] for x in segs}
    secs = {k: alone(k, 0, dur) for k in active}
    who = {}

    def second_best(q, i):
        rest = np.delete(q, i, axis=-1)
        return rest.max(-1) if rest.shape[-1] else np.zeros(q.shape[:-1])

    if prints:
        N, P = list(prints), np.stack(list(prints.values()))
        for k, w in secs.items():
            # Count the seconds that clearly sound like each person, so that a clip given the same number as a host doesn't hide the host.
            q = V[w] @ P.T if w else np.zeros((0, len(N)))
            votes = [int(((q[:, i] > .45) & (q[:, i] - second_best(q, i) > .15)).sum()) for i in range(len(N))]
            i = int(np.argmax(votes))
            rest = max(votes[:i] + votes[i + 1:], default=0)
            if votes[i] >= 3 and votes[i] >= 3 * rest and (votes[i] >= .4 * len(w) or turns[k] >= 8):
                who[k] = N[i]
    if guests:
        # Group the unnamed speakers by voice across pieces. The ones who take part in the conversation are the guests, most talkative first.
        groups = []
        for k in sorted((k for k in active if k not in who and turns[k] >= 5 and len(secs[k]) >= 5), key=lambda k: -len(secs[k])):
            v = unit(V[secs[k]].mean(0))
            g = next((g for g in groups if float(g['v'] @ v) > .5), None)
            if g:
                g['keys'].append(k)
                g['v'] = unit(g['v'] * (len(g['keys']) - 1) + v)
            else:
                groups.append(dict(v=v, keys=[k]))
        groups.sort(key=lambda g: -sum(turns[k] for k in g['keys']))
        for j, g in enumerate(groups[:len(guests)]):
            name = guests[0] if len(guests) == 1 else f'Guest {j + 1}'  # several unknown voices: we can't tell which name is whose
            prints[name] = g['v']
            who.update({k: name for k in g['keys']})
    elif len(prints) == 2:
        # A voice in a back-and-forth with one of two hosts is the other one.
        for k in active:
            if k not in who and turns[k] >= 8:
                there = {who[j] for j in who if piece[j] == piece[k]}
                if len(there) == 1:
                    who[k] = next(n for n in prints if n not in there)
    if not prints:
        # Nobody to match against: keep the model's own speakers, which only holds within a piece.
        order = {}
        for x in segs:
            x['who'] = order.setdefault(x['speaker'], f'Speaker {len(order) + 1}')
        return segs
    N, P = list(prints), np.stack(list(prints.values()))
    for x in segs:
        x['who'] = who.get(x['speaker'], OTHER)
        w, long = alone(x['speaker'], x['start'], x['end']), x['end'] - x['start'] >= 8
        if len(w) < 2 and long:
            w = list(range(int(np.ceil(x['start'])), min(int(x['end']) - 1, T)))
        if len(w) < 2:
            continue
        q = P @ unit(V[w].mean(0))
        i = int(q.argmax())
        if q[i] > .5 and q[i] - second_best(q, i) > .25:
            x['who'] = N[i]
        elif q[i] < .3 and long and words(x['text']) >= 1.2 * (x['end'] - x['start']):
            x['who'] = OTHER  # a clip
    return segs


def to_vtt(segs):
    order = []
    for x in segs:
        if x['who'] != OTHER and x['who'] not in order:
            order.append(x['who'])
    spare = iter('ABCDEFGHIJKLMNOPQRSTUVW')
    letter = {n: next(spare, 'W') for n in sorted(order)}  # by name, so a host has the same letter every week
    letter[OTHER] = 'X'
    cues = []  # join a speaker's consecutive bits, up to about 20 seconds
    for x in segs:
        t = ' '.join(re.sub(r'<[^>]*>', '', x['text']).replace('<', '').replace('-->', '').split())
        c = cues[-1] if cues else None
        if not t:
            continue
        if c and c[2] == x['who'] and x['start'] - c[1] < 2 and x['end'] - c[0] < 20:
            c[1], c[3] = max(c[1], x['end']), c[3] + ' ' + t
        else:
            cues.append([x['start'], max(x['end'], x['start'] + .3), x['who'], t])

    def ts(s):
        ms = round(s * 1000)
        return f'{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d}.{ms % 1000:03d}'
    return 'WEBVTT\n' + ''.join(f'\n{i}\n{ts(a)} --> {ts(b)}\n<v {letter[w]} {w}>{t}\n' for i, (a, b, w, t) in enumerate(cues, 1))


def problems(segs, gaps, dur, named):
    """Reasons not to publish a transcript without a person looking at it."""
    count = Counter()
    for x in segs:
        count[x['who']] += words(x['text'])
    n, bad = sum(count.values()), []
    if gaps:
        bad.append('missing ' + ', '.join(f'{int(a) // 60}:{int(a) % 60:02d}-{int(b) // 60}:{int(b) % 60:02d}' for a, b in gaps))
    same = sum(a['text'].strip().lower() == b['text'].strip().lower() and words(a['text']) > 3 for a, b in zip(segs, segs[1:]))
    if same > 5:
        bad.append(f'{same} repeated lines')
    if dur > 300 and not 80 <= n / dur * 60 <= 300:
        bad.append(f'{n / dur * 60:.0f} words a minute')
    if named and n and count[OTHER] > .4 * n:
        bad.append(f'{100 * count[OTHER] // n}% of it is voices it could not name')
    return bad, count


# ---------------------------------------------------------------- one episode

def transcribe(audio, names, cfg, tmp, voices, report=lambda p, m: None):
    wav = os.path.join(tmp, 'episode.wav')
    to_wav(audio, wav)
    a = read_wav(wav)
    dur = len(a) / SR
    report(.08, 'Looking for music')
    skip = long_music(wav, dur)
    c = cuts(a)
    segs, gaps = [], []
    model = Model(cfg, tmp)
    for i, (s, e) in enumerate(zip(c, c[1:])):
        report(.1 + .8 * i / (len(c) - 1), f'Transcribing part {i + 1} of {len(c) - 1}')
        g, b = model.piece(a, s, e, skip)
        segs += g
        gaps += b
    report(.92, 'Working out who is speaking')
    prints = voices.prints(tmp)
    V = voices.embed(a, 2) if prints or names else None
    if V is None:
        import numpy as np
        V = np.zeros((0, 192), np.float32)
    segs = name_speakers(segs, dur, V, prints, names)
    bad, count = problems(segs, gaps, dur, bool(prints))
    return to_vtt(segs), bad, count, dur


def work_once(pk, cfg, voices):
    """Take and do one episode. False when nothing is waiting."""
    work = pk.call('POST', '/api/transcripts/local/claim', {'worker': pk.name})['work']
    if not work:
        return False
    title, base, start = work['episode']['title'], '/api/transcripts/local/' + work['job_id'], time.time()
    log('Started', title)

    def report(p, m):
        pk.call('POST', base + '/progress', {'claim': work['claim'], 'progress': round(p, 3), 'message': m})
    try:
        with tempfile.TemporaryDirectory(prefix='podkit-transcriber-') as tmp:
            audio = os.path.join(tmp, 'audio.' + (re.sub(r'\W', '', work['episode'].get('format', '')) or 'mp3'))
            report(.03, 'Downloading the audio')
            pk.download(work['audio_url'], audio)
            vtt, bad, count, dur = transcribe(audio, work['speakers'], cfg, tmp, voices, report)
        os.makedirs(os.path.join(HOME, 'transcripts'), exist_ok=True)
        kept = os.path.join(HOME, 'transcripts', re.sub(r'[^\w-]', '', work['episode']['slug'])[:100] + '.vtt')
        with open(kept, 'w') as f:
            f.write(vtt)
        if bad:
            raise Held(f"Not sent, because it needs checking: {'; '.join(bad)}. The transcript is in {kept} on {pk.name}.")
        q = urllib.parse.urlencode({'claim': work['claim'], 'model': cfg['model']})
        r = pk.call('PUT', f'{base}/vtt?{q}', vtt.encode(), 'text/vtt; charset=utf-8')
        log('Saved', title, dict(count), f"{r['cues']} captions, {dur / 60:.0f} min of audio in {(time.time() - start) / 60:.1f} min")
    except Dropped:
        log('Cancelled or taken over:', title)
    except Unavailable:
        raise  # the claim lapses by itself and the episode is offered again
    except Exception as e:
        log('Failed', title, '-', e)
        pk.call('POST', base + '/fail', {'claim': work['claim'], 'error': str(e)[:900] or type(e).__name__})
    return True


def main():
    ap = argparse.ArgumentParser(description='Transcribe PodKit episodes on this Mac.')
    ap.add_argument('--check', action='store_true', help='check the setup without taking any work')
    ap.add_argument('--file', help='transcribe an audio file instead of asking PodKit')
    ap.add_argument('--names', default='', help='with --file: who is speaking, separated by commas')
    ap.add_argument('--out', help='with --file: where to write the transcript')
    args = ap.parse_args()
    os.makedirs(HOME, mode=0o700, exist_ok=True)
    cfg = dict(DEFAULTS)
    try:
        with open(os.path.join(HOME, 'config.json')) as f:
            cfg.update(json.load(f))
    except FileNotFoundError:
        pass
    voices = Voices(os.path.expanduser(cfg['voices']))
    try:
        Model(cfg, '').ready()
        if args.file:
            with tempfile.TemporaryDirectory(prefix='podkit-transcriber-') as tmp:
                vtt, bad, count, _ = transcribe(args.file, [n.strip() for n in args.names.split(',') if n.strip()], cfg, tmp, voices, lambda p, m: log(f'{p:4.0%}', m))
            out = args.out or os.path.splitext(args.file)[0] + '.vtt'
            with open(out, 'w') as f:
                f.write(vtt)
            log('Wrote', out, dict(count), *(['CHECK:', '; '.join(bad)] if bad else []))
            return 0
        pk = PodKit(cfg)
        if args.check:
            s = pk.call('GET', '/api/transcripts/local')
            log('PodKit:', 'on' if s['enabled'] else 'OFF (turn on "Use your own computer" in AI & transcription)', f"- automatic {'on' if s['auto'] else 'off'}, {s['waiting']} waiting")
            log('oMLX: ready with', cfg['model'])
            log('Voices:', ', '.join(voices.names()) or f'none in {voices.folder}, so speakers will not be named')
            log('Music finder:', 'ready' if music_tool() else 'not available (install the Xcode command line tools)')
            return 0
        lock = open(os.path.join(HOME, 'lock'), 'w')
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0  # another run is busy
        while work_once(pk, cfg, voices):
            Model(cfg, '').ready()
        return 0
    except Unavailable as e:
        log(e)
        return 1


if __name__ == '__main__':
    sys.exit(main())
