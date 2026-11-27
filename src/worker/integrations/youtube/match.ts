/** Matching YouTube videos to episodes (brand code like RIFF072, else title similarity). */

/** Videos shorter than this are never auto-matched (Shorts, trailers, clips). */
export const MIN_AUTO_MATCH_SECONDS = 180;

const CODE_RE = /\b([A-Za-z]{2,8}\d{2,4})\b/;

export function normTitle(text: string | null | undefined): string {
  return (text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function brandCode(text: string | null | undefined): string | null {
  const m = CODE_RE.exec(text || '');
  return m ? m[1].toUpperCase() : null;
}

/** Python difflib.SequenceMatcher(None, a, b).ratio(), including its autojunk heuristic. */
export function sequenceRatio(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (!la && !lb) return 1;
  const b2j = new Map<string, number[]>();
  for (let j = 0; j < lb; j++) {
    const list = b2j.get(b[j]);
    if (list) list.push(j);
    else b2j.set(b[j], [j]);
  }
  if (lb >= 200) {
    const ntest = Math.floor(lb / 100) + 1;
    for (const [ch, idx] of [...b2j]) if (idx.length > ntest) b2j.delete(ch);
  }
  const longest = (alo: number, ahi: number, blo: number, bhi: number): [number, number, number] => {
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const next = new Map<number, number>();
      for (const j of b2j.get(a[i]) ?? []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) ?? 0) + 1;
        next.set(j, k);
        if (k > bestsize) {
          besti = i - k + 1;
          bestj = j - k + 1;
          bestsize = k;
        }
      }
      j2len = next;
    }
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti--;
      bestj--;
      bestsize++;
    }
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) bestsize++;
    return [besti, bestj, bestsize];
  };
  let matches = 0;
  const queue: [number, number, number, number][] = [[0, la, 0, lb]];
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop()!;
    const [i, j, k] = longest(alo, ahi, blo, bhi);
    if (k) {
      matches += k;
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
  }
  return (2 * matches) / (la + lb);
}

/** 0..1 confidence that a video is the episode. */
export function matchScore(videoTitle: string, episodeTitle: string): number {
  const vc = brandCode(videoTitle);
  const ec = brandCode(episodeTitle);
  // A brand code like RIFF072 is decisive either way.
  if (vc && ec) return vc === ec ? 1 : 0;
  const nv = normTitle(videoTitle);
  const ne = normTitle(episodeTitle);
  if (!nv || !ne) return 0;
  if (nv === ne) return 1;
  if (ne.includes(nv) || nv.includes(ne)) return 0.9;
  return sequenceRatio(nv, ne);
}

export function bestEpisodeMatch<T extends { title: string }>(video: { title: string }, episodes: T[], threshold = 0.85): T | null {
  let best: T | null = null;
  let bestScore = 0;
  for (const ep of episodes) {
    const s = matchScore(video.title, ep.title);
    if (s > bestScore) {
      best = ep;
      bestScore = s;
    }
  }
  return best && bestScore >= threshold ? best : null;
}

/** "PT1H2M3S" -> 3723 */
export function parseIsoDuration(value: string | null | undefined): number {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value || '');
  if (!m) return 0;
  const [d, h, mi, s] = m.slice(1).map((x) => Number(x || 0));
  return d * 86400 + h * 3600 + mi * 60 + s;
}
