/**
 * User-agent classification: platform (app), device type, device name and bot detection.
 *
 * A faithful port of Docker PodKit's app/stats_classifier.py, so historical rows and new rows
 * group identically. Rule order matters throughout; keep it in step with the original when
 * adding apps. test/stats-classify.test.ts checks every user agent seen in the Riffology sample
 * against what the Python classifier produced.
 */
import { OPAWG_BOTS } from './data/opawg-bots';
import { OPAWG_DEVICES } from './data/opawg-devices';

// ---------------------------------------------------------------------------
// Blocked networks: forged-UA scraper sources. Requests from these count as bots.
// ---------------------------------------------------------------------------

export const BLOCKED_NETWORKS: [cidr: string, label: string][] = [
  // Proton VPN exit nodes posing as Overcast, May 2026.
  ['159.26.100.0/24', 'proton-vpn-scraper'],
  // Single-IP scraper hitting the same four episodes repeatedly with an Overcast UA, May 2026.
  ['38.122.42.100/32', 'overcast-ua-scraper-38.122.42.100'],
];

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

const BLOCKED = BLOCKED_NETWORKS.map(([c, l]) => parseCidr(c, l)).filter((x): x is ParsedCidr => !!x);

/** Label of the blocked network containing `ip`, or null. */
export function isBlockedIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  for (const n of BLOCKED) if (cidrContains(n, ip)) return n.label;
  return null;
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
// Platform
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

/**
 * Platform key ('spotify', 'apple', 'iheart', 'web', 'other', ...), or null for agents that are
 * filtered out entirely (bots, scrapers, feed validators).
 */
export function classifyPlatform(userAgent: string | null | undefined): string | null {
  if (!userAgent || userAgent === '-') return 'other';
  const ua = userAgent;
  const l = ua.toLowerCase();
  const short = SHORT_FORM_PLATFORMS[l.trim()];
  if (short) return short;

  if (l.trim() === 'python') return null;
  if (has(l, ['python-requests', 'python/', 'python ', 'curl/', 'wget/', 'go-http-client', 'okhttp/', 'apache-httpclient', 'bot', 'crawler', 'spider', 'scraper'])) return null;
  if (has(l, ['castfeedvalidator', 'blubrry', 'feedvalidator', 'podcastvalidator', 'validator', 'feedchecker', 'feedburner', 'feedpress'])) return null;
  if (ua === 'iTMS' || ua === 'itms') return 'apple';
  // Spreaker's crawler uses Mac OS X 10.9.5 (2013).
  if (l.includes('mac os x 10_9_5') || l.includes('mac os x 10.9.5')) return null;
  if (fakeWebkit(ua, l)) return null;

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
    ua === 'iTMS' || l.includes('itms') || l.includes('podcasts/') || ua.startsWith('atc/') ||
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

// ---------------------------------------------------------------------------
// Device type: 'Mobile' | 'Computer' | 'Smart Speaker' | 'Smart TV' | 'unknown'
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Device name (OPAWG devices list): 'iPhone', 'Android Phone', 'Mac', 'Windows', ...
// ---------------------------------------------------------------------------

const DEVICE_PATTERNS = OPAWG_DEVICES.map((e) => ({
  name: e.name,
  re: new RegExp(e.pattern, 'i'),
}));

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

export function classifyDeviceName(userAgent: string | null | undefined): string {
  if (!userAgent || userAgent === '-') return 'Unknown';
  const l = userAgent.toLowerCase();
  if (l.includes('linux') && !l.includes('android')) return 'Linux';
  if (l.includes('musicbee')) return 'Windows';
  for (const p of DEVICE_PATTERNS) if (p.re.test(userAgent)) return DEVICE_NAMES[p.name] ?? p.name;
  return 'Unknown';
}

// ---------------------------------------------------------------------------
// Bots
// ---------------------------------------------------------------------------

const BOT_PATTERNS = OPAWG_BOTS.flatMap((e) => {
  try {
    return [{ name: e.name || 'Unknown Bot', re: new RegExp(e.pattern, 'i') }];
  } catch {
    return [];
  }
});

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

export function isBot(userAgent: string | null | undefined): boolean {
  if (!userAgent || userAgent === '-') return false;
  const ua = userAgent;
  const l = ua.toLowerCase();
  // Apple Podcasts on watchOS; OPAWG flags it, but it is a listener.
  if (l.includes('atc/') || l.includes('watchos/')) return false;
  if (l.trim() === 'python') return true;
  if (fakeWebkit(ua, l)) return true;
  for (const p of BOT_PATTERNS) if (p.re.test(ua)) return true;
  if (has(l, BOT_EXCEPTIONS)) return false;
  return has(l, BOT_KEYWORDS);
}

/** OPAWG name of the bot, or null. */
export function botName(userAgent: string | null | undefined): string | null {
  if (!userAgent || userAgent === '-') return null;
  for (const p of BOT_PATTERNS) if (p.re.test(userAgent)) return p.name;
  return null;
}

/**
 * Should this request be left out of the counts? True for bots, crawlers, validators, requests
 * without a user agent, and blocked networks. Returns the reason label, or null to count it.
 */
export function skipReason(userAgent: string | null | undefined, ip?: string | null): string | null {
  if (!userAgent || userAgent === '-') return 'No user agent';
  const blocked = isBlockedIp(ip);
  if (blocked) return `Blocked network (${blocked})`;
  if (classifyPlatform(userAgent) === null || isBot(userAgent)) return botName(userAgent) ?? 'Unknown Bot';
  return null;
}

// ---------------------------------------------------------------------------
// Labels and colour slots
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

export function platformLabel(key: string | null | undefined): string {
  const k = key || 'unknown';
  if (k.startsWith('web_')) return `Web: ${k.slice(4)}`;
  return PLATFORM_NAMES[k] ?? k.charAt(0).toUpperCase() + k.slice(1);
}

/** Platforms with a fixed colour slot (1-6); everything else is "Other" (slot 0). */
export const PLATFORM_SLOTS = ['iheart', 'youtube', 'spotify', 'web', 'apple', 'overcast'] as const;
export const OTHER_PLATFORMS = 'other_apps';

export function platformSlot(key: string): number {
  const i = (PLATFORM_SLOTS as readonly string[]).indexOf(key);
  return i >= 0 ? i + 1 : 0;
}

/** Everything the counting pipeline needs from a user agent, in one call. */
export function classifyUserAgent(userAgent: string) {
  return {
    platform: classifyPlatform(userAgent),
    deviceType: classifyDevice(userAgent),
    deviceName: classifyDeviceName(userAgent),
  };
}
