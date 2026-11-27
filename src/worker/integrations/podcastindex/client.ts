/** Lightweight Podcast Index API client (port of podcastindex_client.py). */

export class PodcastIndexError extends Error {}
export class PodcastIndexAuthError extends PodcastIndexError {}

export const PI_BASE_URL = 'https://api.podcastindex.org/api/1.0';
export const PI_HUB_URL = 'https://api.podcastindex.org/api/1.0/hub/pubnotify';
const USER_AGENT = 'PodKit/1.0';
const TIMEOUT_MS = 10_000;

type Json = Record<string, unknown>;

async function sha1Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function parseJson(res: Response, what: string): Promise<Json> {
  try {
    const d = await res.json();
    return d && typeof d === 'object' ? (d as Json) : {};
  } catch {
    throw new PodcastIndexError(`${what} response was not valid JSON`);
  }
}

/** Ask the Podcast Index hub to re-crawl a feed. No credentials needed. */
export async function notifyFeedChange(feedUrl: string): Promise<Json> {
  if (!feedUrl) throw new PodcastIndexError('Feed URL is required');
  let res: Response;
  try {
    res = await fetch(`${PI_HUB_URL}?${new URLSearchParams({ url: feedUrl })}`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new PodcastIndexError(`Podcast Index hub request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) throw new PodcastIndexError(`Podcast Index hub returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return parseJson(res, 'Podcast Index hub');
}

export class PodcastIndexClient {
  constructor(
    private apiKey: string,
    private apiSecret: string,
  ) {
    this.apiKey = (apiKey || '').trim();
    this.apiSecret = (apiSecret || '').trim();
  }

  private async headers(): Promise<Record<string, string>> {
    if (!this.apiKey || !this.apiSecret) throw new PodcastIndexError('Podcast Index API key and secret are required');
    const now = String(Math.floor(Date.now() / 1000));
    return {
      'User-Agent': USER_AGENT,
      'X-Auth-Key': this.apiKey,
      'X-Auth-Date': now,
      Authorization: await sha1Hex(`${this.apiKey}${this.apiSecret}${now}`),
    };
  }

  private async request(endpoint: string, params: Record<string, string | number>): Promise<Json> {
    const url = `${PI_BASE_URL}${endpoint}?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}`;
    let res: Response;
    try {
      res = await fetch(url, { headers: await this.headers(), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      if (err instanceof PodcastIndexError) throw err;
      throw new PodcastIndexError(`Podcast Index request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status === 401) throw new PodcastIndexAuthError('Unauthorised response from Podcast Index');
    if (res.status >= 400) throw new PodcastIndexError(`Podcast Index error ${res.status}: ${(await res.text()).trim().slice(0, 300) || 'Unknown error'}`);
    return parseJson(res, 'Podcast Index');
  }

  getFeedByUrl(feedUrl: string): Promise<Json> {
    if (!feedUrl) throw new PodcastIndexError('Feed URL is required');
    return this.request('/podcasts/byfeedurl', { url: feedUrl });
  }

  /** Submit a feed to the index (needs a write-enabled key). */
  addFeedByUrl(feedUrl: string, opts: { chash?: string; itunesId?: string } = {}): Promise<Json> {
    if (!feedUrl) throw new PodcastIndexError('Feed URL is required');
    const params: Record<string, string> = { url: feedUrl };
    if (opts.chash) params.chash = opts.chash;
    if (opts.itunesId) params.itunesid = opts.itunesId;
    return this.request('/add/byfeedurl', params);
  }

  getEpisodes(feedUrl: string, max = 10): Promise<Json> {
    if (!feedUrl) throw new PodcastIndexError('Feed URL is required');
    return this.request('/episodes/byfeedurl', { url: feedUrl, max });
  }

  async getLatestEpisode(feedUrl: string): Promise<Json | null> {
    const eps = await this.getEpisodes(feedUrl, 1);
    const items = eps.items;
    return Array.isArray(items) && items.length ? (items[0] as Json) : null;
  }
}
