/**
 * User-agent classification: platform (app), device type, device name and bot detection.
 *
 * Two lists drive it, both downloaded daily by agent-lists.ts (built-in copies are the fallback):
 *  - OPAWG's podcast user-agent lists (https://github.com/opawg/user-agents-v2): bots, apps,
 *    libraries and devices, matched in OPAWG's recommended order (bots, then apps).
 *  - PodKit's additions (lists/agents.json in the PodKit repo): bots OPAWG doesn't list yet,
 *    app corrections, extra bot keywords, scraper networks, and the mapping from OPAWG app names
 *    to PodKit's platform keys (so 'Apple Podcasts' stays 'apple' and history groups the same).
 * Rules carried over from Docker PodKit's stats_classifier.py fill the gaps (generic players,
 * browsers, CFNetwork/Dalvik catch-alls). test/stats-classify.test.ts checks every user agent seen
 * in the Riffology sample against reviewed expectations.
 *
 * The active classifier is swapped when new lists are loaded (loadClassifier in agent-lists.ts);
 * the exported functions always use the active one.
 */
import BUILTIN_OPAWG from './data/opawg.json';
import BUILTIN_PODKIT from '../../../lists/agents.json';

// ---------------------------------------------------------------------------
// List shapes
// ---------------------------------------------------------------------------

export interface ListEntry {
  name: string;
  pattern: string;
  category?: string;
}

export interface OpawgLists {
  bots: ListEntry[];
  apps: ListEntry[];
  libraries: ListEntry[];
  devices: ListEntry[];
}

export interface PodkitList {
  schema: number;
  updated: string;
  /** OPAWG app name -> PodKit platform key. Unmapped apps get a key made from their name. */
  platforms: Record<string, string>;
  /** Apps matched before OPAWG's (for apps OPAWG doesn't know or gets wrong). */
  apps: (ListEntry & { platform?: string })[];
  bots: ListEntry[];
  bot_keywords: string[];
  networks: { cidr: string; name: string }[];
}

export const BUILTIN_OPAWG_LISTS: OpawgLists = {
  bots: BUILTIN_OPAWG.bots,
  apps: BUILTIN_OPAWG.apps,
  libraries: BUILTIN_OPAWG.libraries,
  devices: BUILTIN_OPAWG.devices,
};
export const BUILTIN_OPAWG_INFO = { commit: BUILTIN_OPAWG.commit, committed_at: BUILTIN_OPAWG.committed_at, fetched_at: BUILTIN_OPAWG.fetched_at };
export const BUILTIN_PODKIT_LIST = BUILTIN_PODKIT as PodkitList;

/** OPAWG writes case where it matters ("[a|A]ndroid"), so apps and libraries match case-sensitively. Bots and devices stay case-insensitive, as before. */
export function compilePattern(pattern: string, caseInsensitive: boolean): RegExp | null {
  try {
    return new RegExp(pattern, caseInsensitive ? 'i' : '');
  } catch {
    return null;
  }
}

/** PodKit platform key for an app name: "Pocket Casts" -> "pocket_casts". */
export function platformKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'other';
}

// ---------------------------------------------------------------------------
// Networks
// ---------------------------------------------------------------------------

interface ParsedCidr {
  v6: boolean;
  bits: bigint;
  mask: bigint;
  label: string;
}

/** Parse an IPv4 or IPv6 address to a bigint (v4 as 32 bits, v6 as 128). Null if invalid. */
export function ipToBigInt(ip: string): { v6: boolean; value: bigint } | null {
  ip = ip.trim();
  if (!ip) return null;
  if (ip.includes(':')) {
    let s = ip;
    const zone = s.indexOf('%');
    if (zone >= 0) s = s.slice(0, zone);
    // IPv4-mapped tail (::ffff:1.2.3.4)
    const v4tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (v4tail) {
      const v4 = ipToBigInt(v4tail[1]);
      if (!v4 || v4.v6) return null;
      const n = Number(v4.value);
      s = s.slice(0, -v4tail[1].length) + ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
    }
    const halves = s.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - head.length - tail.length;
    if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
    const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
    let v = 0n;
    for (const g of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      v = (v << 16n) | BigInt(parseInt(g, 16));
    }
    return { v6: true, value: v };
  }
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let v = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    v = (v << 8n) | BigInt(Number(p));
  }
  return { v6: false, value: v };
}

/** Parse "a.b.c.d/n", "x::/n" or a bare address (treated as /32 or /128). */
export function parseCidr(cidr: string, label = ''): ParsedCidr | null {
  const [addr, lenStr] = cidr.trim().split('/');
  const ip = ipToBigInt(addr);
  if (!ip) return null;
  const width = ip.v6 ? 128 : 32;
  const len = lenStr === undefined ? width : Number(lenStr);
  if (!Number.isInteger(len) || len < 0 || len > width) return null;
  const all = (1n << BigInt(width)) - 1n;
  const mask = len === 0 ? 0n : (all << BigInt(width - len)) & all;
  return { v6: ip.v6, bits: ip.value & mask, mask, label };
}

export function cidrContains(net: ParsedCidr, ip: string): boolean {
  const a = ipToBigInt(ip);
  return !!a && a.v6 === net.v6 && (a.value & net.mask) === net.bits;
}

/**
 * Matcher for the excluded_download_ips setting: a list (or comma/newline-separated string) of
 * IPs. CIDR ranges are accepted too, which the old app did not support.
 */
export function excludedIpMatcher(raw: unknown): (ip: string) => boolean {
  const values: string[] = [];
  const add = (s: string) => values.push(...s.replace(/,/g, '\n').split(/\r?\n/));
  if (typeof raw === 'string') add(raw);
  else if (Array.isArray(raw)) for (const v of raw) if (typeof v === 'string') add(v);
  const exact = new Set<string>();
  const nets: ParsedCidr[] = [];
  for (const v of values.map((s) => s.trim()).filter(Boolean)) {
    if (v.includes('/')) {
      const n = parseCidr(v);
      if (n) nets.push(n);
    } else exact.add(v);
  }
  if (!exact.size && !nets.length) return () => false;
  return (ip) => exact.has(ip) || nets.some((n) => cidrContains(n, ip));
}

// ---------------------------------------------------------------------------
// Rules carried over from Docker PodKit
// ---------------------------------------------------------------------------

/** Brand names stored as the user agent by old one-time imports (exact match, case-insensitive). */
const SHORT_FORM_PLATFORMS: Record<string, string> = {
  'apple podcasts': 'apple',
  'apple homepod': 'apple',
  itunes: 'apple',
  'amazon music': 'amazonmusic',
  'podcast addict': 'podcastaddict',
  'podcast guru': 'podcastguru',
  'podcast republic': 'podcastrepublic',
  'pocket casts': 'pocketcasts',
  'google podcasts': 'google',
  chrome: 'web',
  safari: 'web',
  firefox: 'web',
  edge: 'web',
  opera: 'web',
  brave: 'web',
  'internet explorer': 'web',
  facebook: 'facebook_crawler',
  twitter: 'twitter_crawler',
};

const has = (s: string, list: string[]) => list.some((p) => s.includes(p));

/** Chromium has used AppleWebKit/537.36 since 2013; bot farms randomise it. */
function fakeWebkit(ua: string, lower: string): boolean {
  if (!lower.includes('chrome/')) return false;
  const m = /AppleWebKit\/([\d.]+)/.exec(ua);
  return !!m && m[1] !== '537.36';
}

/** Agents the platform classifier filters out entirely (scripts, validators, known crawlers). */
function filteredAgent(ua: string, l: string): boolean {
  if (l.trim() === 'python') return true;
  if (has(l, ['python-requests', 'python/', 'python ', 'curl/', 'wget/', 'go-http-client', 'okhttp/', 'apache-httpclient', 'bot', 'crawler', 'spider', 'scraper'])) return true;
  if (has(l, ['castfeedvalidator', 'blubrry', 'feedvalidator', 'podcastvalidator', 'validator', 'feedchecker', 'feedburner', 'feedpress'])) return true;
  // Spreaker's crawler uses Mac OS X 10.9.5 (2013).
  if (l.includes('mac os x 10_9_5') || l.includes('mac os x 10.9.5')) return true;
  return fakeWebkit(ua, l);
}

/** Apps OPAWG doesn't name, generic players, browsers and the CFNetwork/Dalvik catch-alls. */
function fallbackPlatform(ua: string, l: string): string {
  if (ua === 'iTMS' || ua === 'itms') return 'apple';
  if (l.includes('spotify')) return 'spotify';
  if (l.includes('deezer')) return 'deezer';
  // These use CFNetwork, so they come before the Apple catch-all.
  if (l.includes('iheart')) return 'iheart';
  if (l.includes('overcast')) return 'overcast';
  if (l.includes('castro')) return 'castro';
  if (l.includes('downcast')) return 'downcast';
  if (ua.startsWith('Echo/') || l.includes('amazon;echo') || l.includes('alexa')) return 'amazon_alexa';
  if (l.includes('sonos')) return 'sonos';
  if (l.includes('bose')) return 'smart_speaker';
  if (l.includes('raumfeld')) return 'smart_speaker';
  if (/^samsung;hw-/.test(l)) return 'smart_speaker';
  if (has(l, ['roku', 'vizio', 'smarttv', 'bravia', 'aftt build', 'crkey', 'chromecast']) || /^samsung;(un|qn|ue)/.test(l)) return 'smart_tv';
  if (
    l.includes('itms') || l.includes('podcasts/') || ua.startsWith('atc/') ||
    l.includes('itunes/') || l.includes('cfnetwork') || l.includes('applecoremedia') || l.includes('ios webview')
  ) return 'apple';
  if (l.includes('ivoox')) return 'ivoox';
  if (l.includes('podcastaddict')) return 'podcastaddict';
  if (l.includes('podcastguru')) return 'podcastguru';
  if (l.includes('pocketcasts') || l.includes('pocket casts')) return 'pocketcasts';
  if (l.includes('antennapod')) return 'antennapod';
  if (l.includes('podbean')) return 'podbean';
  if (l.includes('podcastrepublic')) return 'podcastrepublic';
  if (l.includes('castbox')) return 'castbox';
  if (l.includes('amazonmusic') || l.includes('harley/') || l.includes('amznexoplayerlib')) return 'amazonmusic';
  if (l.includes('audible')) return 'audible';
  if (l.includes('google') && l.includes('podcast')) return 'google';
  if (l.includes('stitcher')) return 'stitcher';
  if (l.includes('tunein')) return 'tunein';
  if (l.includes('podcastapp') || l.includes('podcast app')) return 'podcastapp';
  if (l.includes('snipd')) return 'snipd';
  if (l.includes('podimo')) return 'podimo';
  if (l.includes('miaocast')) return 'miaocast';
  if (l.includes('jiosaavn')) return 'jiosaavn';
  if (l.includes('radio.de')) return 'radio_de';
  if (l.includes('stagefright') || l.includes('dalvik') || l.startsWith('exoplayer') || l.startsWith('exo2/')) return 'android';
  if (l.includes('vlc')) return 'vlc';
  if (l.includes('windows media player') || l.includes('wmplayer') || l.startsWith('nsplayer/')) return 'wmplayer';
  if (l.startsWith('mplayer')) return 'mplayer';
  if (l.includes('rhythmbox')) return 'rhythmbox';
  if (ua.startsWith('Lavf/') || l.includes('winamp')) return 'media_player';
  if (l.includes('musicbee')) return 'musicbee';
  if (l.includes('mozilla') && has(l, ['chrome', 'safari', 'firefox', 'edge'])) return 'web';
  if (ua === 'Brave' || ua === 'Internet Explorer') return 'web';
  if (l.includes('facebook') || l.includes('meta-externalagent')) return 'facebook_crawler';
  if (l.includes('twitter') || l.includes('twitterbot')) return 'twitter_crawler';
  if (has(l, ['bot', 'crawler', 'spider', 'scraper'])) return 'bot';
  return 'other';
}

/** Device type: 'Mobile' | 'Computer' | 'Smart Speaker' | 'Smart TV' | 'unknown'. */
export function classifyDevice(userAgent: string | null | undefined): string {
  if (!userAgent || userAgent === '-') return 'unknown';
  const ua = userAgent;
  const l = ua.toLowerCase();
  if (ua.startsWith('Echo/') || has(l, ['amazon;echo', 'alexa', 'sonos', 'bose', 'raumfeld', 'homepod']) || /^samsung;hw-/.test(l)) return 'Smart Speaker';
  if (has(l, ['roku', 'vizio', 'smarttv', 'bravia', 'aftt build', 'crkey', 'chromecast', 'apple tv', 'appletv']) || /^samsung;(un|qn|ue)/.test(l)) return 'Smart TV';
  if (has(l, ['ios', 'iphone', 'ipad', 'ipod'])) return 'Mobile';
  if (l.includes('watchos')) return 'Mobile';
  if (l.includes('android')) return 'Mobile';
  if (has(l, ['pocket casts', 'pocketcasts', 'castbox', 'podbean', 'podcast addict', 'podcastaddict', 'podcast republic', 'antennapod', 'podcast guru', 'snipd', 'podimo', 'miaocast', 'jiosaavn', 'radio.de'])) return 'Mobile';
  if (has(l, ['windows', 'win32', 'win64'])) return 'Computer';
  if (has(l, ['macintosh', 'mac os', 'osx'])) return 'Computer';
  if (l.includes('linux') && !l.includes('android')) return 'Computer';
  if (l.includes('darwin')) {
    if (l.includes('podcasts/')) return 'Computer';
    if (has(l, ['overcast', 'iheart', 'castro'])) return 'Computer';
    return 'Mobile';
  }
  if (l.includes('spotify')) return l.includes('win32') || l.includes('osx') ? 'Computer' : 'Mobile';
  if (l.includes('deezer')) return 'Mobile';
  if (l.includes('mozilla') && has(l, ['chrome', 'safari', 'firefox', 'edge'])) return 'Computer';
  if (l.startsWith('lavf/') || l.includes('winamp') || l.includes('vlc')) return 'Computer';
  if (l.includes('musicbee')) return 'Computer';
  return 'unknown';
}

/** OPAWG device names -> the shorter names PodKit has always shown. */
const DEVICE_NAMES: Record<string, string> = {
  'Apple HomePod': 'HomePod',
  'Apple iPad': 'iPad',
  'Apple TV': 'Apple TV',
  'Apple iPhone': 'iPhone',
  'Apple Watch': 'Apple Watch',
  'Apple iPod': 'iPod',
  'Apple Computer': 'Mac',
  'Google Home': 'Google Home',
  'Google Chromebook': 'Chromebook',
  'Android Tablet': 'Android Tablet',
  'Smart TV': 'Smart TV',
  'Other Smart TV': 'Smart TV',
  'Android Phone': 'Android Phone',
  'Windows Computer': 'Windows',
  'Amazon Smart Speaker': 'Alexa',
  'Other Smart Speaker': 'Smart Speaker',
  'Other Computer': 'Unknown Computer',
  'Other Tablet': 'Tablet',
  'Other Watch': 'Watch',
  'Other Mobile Device': 'Unknown Mobile Device',
};

const BOT_KEYWORDS = [
  'bot', 'crawler', 'spider', 'scraper',
  'curl', 'wget', 'python-requests', 'python-urllib', 'python/', 'python-httpx',
  'go-http-client', 'java/', 'libwww',
  'slurp', 'duckduck', 'yandex',
  'podcast-rss-downloader', 'rss-downloader', 'downloader/',
  // Scraper tooling: ffmpeg's libavformat and a homemade URL-copy utility.
  'lavf/', 'koshurlcopy',
];
const BOT_EXCEPTIONS = ['facebook', 'twitter', 'meta-externalagent', 'spotify', 'podcasts/', 'podcastaddict', 'antennapod'];

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

const PLATFORM_NAMES: Record<string, string> = {
  spotify: 'Spotify',
  apple: 'Apple Podcasts',
  deezer: 'Deezer',
  iheart: 'iHeartRadio',
  ivoox: 'iVoox',
  podcastaddict: 'Podcast Addict',
  podcastguru: 'Podcast Guru',
  overcast: 'Overcast',
  pocketcasts: 'Pocket Casts',
  castro: 'Castro',
  downcast: 'Downcast',
  google: 'Google Podcasts',
  stitcher: 'Stitcher',
  tunein: 'TuneIn',
  podcastapp: 'Podcast App',
  media_player: 'Media Player',
  web: 'Web browser',
  facebook_crawler: 'Facebook',
  twitter_crawler: 'Twitter',
  bot: 'Bot',
  other: 'Other',
  antennapod: 'AntennaPod',
  podbean: 'Podbean',
  podcastrepublic: 'Podcast Republic',
  castbox: 'Castbox',
  amazonmusic: 'Amazon Music',
  audible: 'Audible',
  android: 'Android',
  musicbee: 'MusicBee',
  amazon_alexa: 'Amazon Alexa',
  sonos: 'Sonos',
  smart_speaker: 'Smart speaker',
  smart_tv: 'Smart TV',
  wmplayer: 'Windows Media Player',
  vlc: 'VLC',
  mplayer: 'MPlayer',
  rhythmbox: 'Rhythmbox',
  snipd: 'Snipd',
  youtube: 'YouTube',
  podimo: 'Podimo',
  miaocast: 'miaocast',
  jiosaavn: 'JioSaavn',
  radio_de: 'radio.de',
  unknown: 'Unknown',
  other_apps: 'Other',
};

// ---------------------------------------------------------------------------
// The classifier
// ---------------------------------------------------------------------------

interface Rule {
  name: string;
  re: RegExp;
  key?: string;
}

export interface Classification {
  platform: string | null;
  deviceType: string;
  deviceName: string;
  bot: boolean;
  botName: string | null;
}

const MEMO_MAX = 2000;

export class Classifier {
  readonly version: string;
  private readonly podkitApps: Rule[];
  private readonly opawgApps: Rule[];
  private readonly bots: Rule[];
  private readonly devices: Rule[];
  private readonly keywords: string[];
  private readonly networks: ParsedCidr[];
  private readonly labels = new Map<string, string>();
  private readonly memo = new Map<string, Classification>();

  constructor(opawg: OpawgLists, podkit: PodkitList, version = 'built-in') {
    this.version = version;
    const rules = (entries: ListEntry[], ci: boolean, key?: (e: ListEntry) => string | undefined): Rule[] =>
      entries.flatMap((e) => {
        const re = compilePattern(e.pattern, ci);
        return re ? [{ name: e.name || 'Unknown', re, key: key?.(e) }] : [];
      });
    const mapped = podkit.platforms ?? {};
    this.podkitApps = rules(podkit.apps ?? [], false, (e) => (e as { platform?: string }).platform || mapped[e.name] || platformKey(e.name));
    this.opawgApps = rules(opawg.apps, false, (e) => mapped[e.name] || platformKey(e.name));
    // Bot names in priority order: PodKit's own, then OPAWG's bots, then libraries OPAWG marks as bots.
    this.bots = [
      ...rules(podkit.bots ?? [], true),
      ...rules(opawg.bots, true),
      ...rules(opawg.libraries.filter((e) => e.category === 'bot'), false),
    ];
    this.devices = rules(opawg.devices, true);
    this.keywords = [...BOT_KEYWORDS, ...(podkit.bot_keywords ?? []).map((k) => k.toLowerCase()).filter(Boolean)];
    this.networks = (podkit.networks ?? []).map((n) => parseCidr(n.cidr, n.name)).filter((x): x is ParsedCidr => !!x);
    for (const r of [...this.opawgApps, ...this.podkitApps]) if (r.key && !PLATFORM_NAMES[r.key]) this.labels.set(r.key, r.name);
  }

  /** Everything about one user agent (memoised per classifier). */
  classify(userAgent: string | null | undefined): Classification {
    const ua = userAgent ?? '';
    const hit = this.memo.get(ua);
    if (hit) return hit;
    const botName = this.matchBot(ua);
    const result: Classification = {
      platform: this.platform(ua),
      deviceType: classifyDevice(ua),
      deviceName: this.deviceName(ua),
      bot: this.isBot(ua, botName),
      botName,
    };
    if (this.memo.size >= MEMO_MAX) this.memo.delete(this.memo.keys().next().value!);
    this.memo.set(ua, result);
    return result;
  }

  /**
   * Platform key ('spotify', 'apple', 'iheart', 'web', 'other', ...), or null for agents that are
   * filtered out entirely (scripts, crawlers, feed validators).
   */
  platform(ua: string): string | null {
    if (!ua || ua === '-') return 'other';
    const l = ua.toLowerCase();
    const short = SHORT_FORM_PLATFORMS[l.trim()];
    if (short) return short;
    if (filteredAgent(ua, l)) return null;
    for (const r of this.podkitApps) if (r.re.test(ua)) return r.key!;
    for (const r of this.opawgApps) if (r.re.test(ua)) return r.key!;
    return fallbackPlatform(ua, l);
  }

  private matchBot(ua: string): string | null {
    if (!ua || ua === '-') return null;
    for (const r of this.bots) if (r.re.test(ua)) return r.name;
    return null;
  }

  isBot(ua: string, botName = this.matchBot(ua)): boolean {
    if (!ua || ua === '-') return false;
    const l = ua.toLowerCase();
    // Apple Podcasts on watchOS; OPAWG flags it, but it is a listener.
    if (l.includes('atc/') || l.includes('watchos/')) return false;
    if (l.trim() === 'python') return true;
    if (fakeWebkit(ua, l)) return true;
    if (botName) return true;
    if (has(l, BOT_EXCEPTIONS)) return false;
    return has(l, this.keywords);
  }

  botName(ua: string): string | null {
    return this.classify(ua).botName;
  }

  deviceName(ua: string): string {
    if (!ua || ua === '-') return 'Unknown';
    const l = ua.toLowerCase();
    if (l.includes('linux') && !l.includes('android')) return 'Linux';
    if (l.includes('musicbee')) return 'Windows';
    for (const r of this.devices) if (r.re.test(ua)) return DEVICE_NAMES[r.name] ?? r.name;
    return 'Unknown';
  }

  blockedNetwork(ip: string | null | undefined): string | null {
    if (!ip) return null;
    for (const n of this.networks) if (cidrContains(n, ip)) return n.label;
    return null;
  }

  /**
   * Should this request be left out of the counts? True for bots, crawlers, validators, requests
   * without a user agent, and blocked networks. Returns the reason label, or null to count it.
   */
  skipReason(ua: string | null | undefined, ip?: string | null): string | null {
    if (!ua || ua === '-') return 'No user agent';
    const blocked = this.blockedNetwork(ip);
    if (blocked) return `Blocked network (${blocked})`;
    const c = this.classify(ua);
    if (c.platform === null || c.bot) return c.botName ?? 'Unknown Bot';
    return null;
  }

  label(key: string | null | undefined): string {
    const k = key || 'unknown';
    if (k.startsWith('web_')) return `Web: ${k.slice(4)}`;
    return PLATFORM_NAMES[k] ?? this.labels.get(k) ?? k.charAt(0).toUpperCase() + k.slice(1).replace(/_/g, ' ');
  }
}

/** Version label of the built-in lists (agent-lists.ts builds the same form from stored versions). */
export const BUILTIN_VERSION = 'opawg:built-in|podkit:built-in';

let builtin: Classifier | null = null;
/** The classifier made from the built-in lists. */
export function builtinClassifier(): Classifier {
  return (builtin ??= new Classifier(BUILTIN_OPAWG_LISTS, BUILTIN_PODKIT_LIST, BUILTIN_VERSION));
}

// Isolate-wide configuration (the current lists), not request state: swapped by loadClassifier.
let active: Classifier | null = null;
export function activeClassifier(): Classifier {
  return active ?? builtinClassifier();
}
export function setActiveClassifier(c: Classifier | null): void {
  active = c;
}

// ---------------------------------------------------------------------------
// Function API (uses the active classifier)
// ---------------------------------------------------------------------------

export const classifyPlatform = (ua: string | null | undefined): string | null => activeClassifier().classify(ua).platform;
export const classifyDeviceName = (ua: string | null | undefined): string => activeClassifier().classify(ua).deviceName;
export const isBot = (ua: string | null | undefined): boolean => activeClassifier().classify(ua).bot;
/** Name of the matched bot list entry, or null. */
export const botName = (ua: string | null | undefined): string | null => activeClassifier().classify(ua).botName;
export const isBlockedIp = (ip: string | null | undefined): string | null => activeClassifier().blockedNetwork(ip);
export const skipReason = (ua: string | null | undefined, ip?: string | null): string | null => activeClassifier().skipReason(ua, ip);
export const platformLabel = (key: string | null | undefined): string => activeClassifier().label(key);

/** Everything the counting pipeline needs from a user agent, in one call. */
export function classifyUserAgent(userAgent: string) {
  const c = activeClassifier().classify(userAgent);
  return { platform: c.platform, deviceType: c.deviceType, deviceName: c.deviceName };
}

// ---------------------------------------------------------------------------
// Colour slots
// ---------------------------------------------------------------------------

/** Platforms with a fixed colour slot (1-6); everything else is "Other" (slot 0). */
export const PLATFORM_SLOTS = ['iheart', 'youtube', 'spotify', 'web', 'apple', 'overcast'] as const;
export const OTHER_PLATFORMS = 'other_apps';

export function platformSlot(key: string): number {
  const i = (PLATFORM_SLOTS as readonly string[]).indexOf(key);
  return i >= 0 ? i + 1 : 0;
}
