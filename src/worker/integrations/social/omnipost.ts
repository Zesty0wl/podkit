/** HTTP client for PodKit's organisation-scoped Omnipost integration (port of omnipost_service.py). */

export class OmnipostError extends Error {}

/** The request outcome is unknown, so the same idempotency key may be reused safely. */
export class OmnipostTransportError extends OmnipostError {}

/** Omnipost returned a confirmed HTTP or contract error. */
export class OmnipostApiError extends OmnipostError {
  constructor(message: string, public statusCode: number | null = null) {
    super(message);
  }
}

export interface OmnipostAccount {
  id: string;
  platform: string;
  accountName?: string;
  displayName?: string;
  avatarUrl?: string;
  isVerified?: boolean;
  [k: string]: unknown;
}

export interface OmnipostPublishResult {
  postId: string;
  postStatus: string;
  platformStatus: string;
  platformUrl: string;
  platformError: string;
  firstReplyStatus: string;
  firstReplyUrl: string;
  firstReplyError: string;
  replayed: boolean;
  published: boolean;
}

export interface PublishInput {
  content: string;
  accountId: string;
  idempotencyKey: string;
  title?: string;
  image?: { bytes: ArrayBuffer | Uint8Array; mime: string; filename?: string } | null;
  altText?: string;
  firstReply?: string;
}

type Json = Record<string, unknown>;

export function normaliseOmnipostUrl(baseUrl: string): string {
  let url = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!url) throw new Error('Omnipost API URL is required');
  if (!url.endsWith('/api/v1')) url = `${url}/api/v1`;
  return url;
}

export class OmnipostClient {
  readonly baseUrl: string;

  constructor(baseUrl: string, private apiToken: string, private fetcher: typeof fetch = (...a) => fetch(...a)) {
    this.baseUrl = normaliseOmnipostUrl(baseUrl);
    if (!apiToken) throw new Error('Omnipost API token is required');
  }

  private async request(method: string, path: string, init: { body?: BodyInit; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<Json> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.apiToken}`);
    headers.set('Accept', 'application/json');
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}/${path.replace(/^\/+/, '')}`, {
        method,
        headers,
        body: init.body,
        signal: AbortSignal.timeout(init.timeoutMs ?? 90_000),
      });
    } catch (err) {
      throw new OmnipostTransportError(`Could not reach Omnipost: ${err instanceof Error ? err.message : String(err)}`);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new OmnipostApiError(`Omnipost returned a non-JSON response (HTTP ${response.status})`, response.status);
    }
    if (response.status >= 400) {
      const p = (payload && typeof payload === 'object' ? payload : {}) as Json;
      const message = p.message || p.error || `Omnipost request failed with HTTP ${response.status}`;
      throw new OmnipostApiError(String(message), response.status);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new OmnipostApiError('Omnipost returned an invalid response object');
    }
    return payload as Json;
  }

  async getPlatforms(): Promise<unknown[]> {
    const p = await this.request('GET', 'platforms', { timeoutMs: 20_000 });
    if (!Array.isArray(p.platforms)) throw new OmnipostApiError('Omnipost platform response is missing platforms');
    return p.platforms;
  }

  async getAccounts(): Promise<OmnipostAccount[]> {
    const p = await this.request('GET', 'accounts', { timeoutMs: 20_000 });
    if (!Array.isArray(p.accounts)) throw new OmnipostApiError('Omnipost account response is missing accounts');
    return p.accounts as OmnipostAccount[];
  }

  async testConnection(): Promise<
    { success: true; accounts: OmnipostAccount[]; platforms: unknown[]; message: string } | { success: false; message: string }
  > {
    try {
      const accounts = await this.getAccounts();
      const platforms = await this.getPlatforms();
      return { success: true, accounts, platforms, message: `Connected to Omnipost (${accounts.length} active account(s))` };
    } catch (err) {
      if (err instanceof OmnipostError) return { success: false, message: err.message };
      throw err;
    }
  }

  async publish(input: PublishInput): Promise<OmnipostPublishResult> {
    const form = new FormData();
    form.set('content', input.content);
    form.set('platforms', JSON.stringify([input.accountId]));
    if (input.title) form.set('title', input.title);
    if (input.firstReply) form.set('firstReply', input.firstReply);
    if (input.image && input.altText) form.set('altTexts', JSON.stringify([input.altText]));
    if (input.image) {
      form.append('images', new File([new Uint8Array(input.image.bytes)], input.image.filename ?? 'episode-artwork.jpg', { type: input.image.mime }));
    }
    const payload = await this.request('POST', 'post', { body: form, headers: { 'Idempotency-Key': input.idempotencyKey } });
    const post = payload.post as Json | undefined;
    if (!post || typeof post !== 'object' || !post.id) throw new OmnipostApiError('Omnipost publish response is missing the post ID');
    const targets = (Array.isArray(post.platforms) ? post.platforms : []) as Json[];
    const target = targets.find((t) => t && t.accountId === input.accountId);
    if (!target) throw new OmnipostApiError('Omnipost publish response is missing the target account');
    const reply = (target.firstReply ?? {}) as Json;
    const platformStatus = String(target.status ?? '');
    return {
      postId: String(post.id),
      postStatus: String(post.status ?? ''),
      platformStatus,
      platformUrl: String(target.platformUrl ?? ''),
      platformError: String(target.error ?? ''),
      firstReplyStatus: String(reply.status ?? ''),
      firstReplyUrl: String(reply.platformUrl ?? ''),
      firstReplyError: String(reply.error ?? ''),
      replayed: !!payload.replayed,
      published: platformStatus === 'published',
    };
  }

  async getPost(postId: string): Promise<Json> {
    const p = await this.request('GET', `post/${encodeURIComponent(postId)}`, { timeoutMs: 20_000 });
    if (!p.post || typeof p.post !== 'object') throw new OmnipostApiError('Omnipost status response is missing the post');
    return p.post as Json;
  }
}
