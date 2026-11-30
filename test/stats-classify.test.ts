import { describe, expect, it } from 'vitest';
import uas from './fixtures/stats/user-agents.json';
import {
  botName,
  classifyDevice,
  classifyDeviceName,
  classifyPlatform,
  excludedIpMatcher,
  isBlockedIp,
  isBot,
  platformLabel,
  skipReason,
} from '../src/worker/stats/classify';
import { isPublicIp, maskIp, networkOf } from '../src/worker/stats/privacy';

interface Expected {
  ua: string;
  platform: string | null;
  device_type: string;
  device_name: string;
  is_bot: boolean;
  skip: boolean;
  bot_name: string | null;
}

// Every distinct user agent in the Riffology sample (plus edge cases), with what Docker PodKit's
// stats_classifier.py returned for it.
const cases = uas as Expected[];

describe('user-agent classification matches Docker PodKit', () => {
  it('has a meaningful fixture', () => {
    expect(cases.length).toBeGreaterThan(1000);
  });

  it('classifies platforms identically', () => {
    const wrong = cases.filter((c) => classifyPlatform(c.ua) !== c.platform).map((c) => [c.ua, c.platform, classifyPlatform(c.ua)]);
    expect(wrong).toEqual([]);
  });

  it('classifies device types identically', () => {
    const wrong = cases.filter((c) => classifyDevice(c.ua) !== c.device_type).map((c) => [c.ua, c.device_type, classifyDevice(c.ua)]);
    expect(wrong).toEqual([]);
  });

  it('classifies device names identically', () => {
    const wrong = cases.filter((c) => classifyDeviceName(c.ua) !== c.device_name).map((c) => [c.ua, c.device_name, classifyDeviceName(c.ua)]);
    expect(wrong).toEqual([]);
  });

  it('detects bots identically', () => {
    expect(cases.filter((c) => isBot(c.ua) !== c.is_bot).map((c) => c.ua)).toEqual([]);
    expect(cases.filter((c) => (skipReason(c.ua) !== null) !== c.skip).map((c) => c.ua)).toEqual([]);
    expect(cases.filter((c) => botName(c.ua) !== c.bot_name).map((c) => c.ua)).toEqual([]);
  });

  it('spot checks', () => {
    expect(classifyPlatform('Spotify/9.0.82.1032 Android/34 (SM-A145R)')).toBe('spotify');
    expect(classifyPlatform('iTMS')).toBe('apple');
    expect(classifyPlatform('python')).toBeNull();
    expect(isBot('atc/1.0 watchOS/10.1 model/Watch6,2')).toBe(false);
    expect(skipReason('')).toBe('No user agent');
    expect(skipReason('Overcast/3.0', '159.26.100.7')).toBe('Blocked network (proton-vpn-scraper)');
    expect(platformLabel('iheart')).toBe('iHeartRadio');
  });
});

describe('IP helpers', () => {
  it('matches blocked networks and excluded IPs (lists, strings and CIDR ranges)', () => {
    expect(isBlockedIp('38.122.42.100')).toBe('overcast-ua-scraper-38.122.42.100');
    expect(isBlockedIp('38.122.42.101')).toBeNull();
    const m = excludedIpMatcher('1.2.3.4, 10.0.0.0/8\n2001:db8::/32');
    expect(m('1.2.3.4')).toBe(true);
    expect(m('10.9.8.7')).toBe(true);
    expect(m('2001:db8:1::5')).toBe(true);
    expect(m('2001:db9::5')).toBe(false);
    expect(m('1.2.3.5')).toBe(false);
    expect(excludedIpMatcher(['5.6.7.8'])('5.6.7.8')).toBe(true);
    expect(excludedIpMatcher(null)('5.6.7.8')).toBe(false);
  });

  it('masks public IPs only, without any part of the address', async () => {
    expect(isPublicIp('192.168.1.1')).toBe(false);
    const masked = await maskIp('86.25.116.200', 'secret');
    expect(masked).toMatch(/^IP-[0-9a-f]{8}$/);
    expect(masked).not.toContain('86');
    expect(await maskIp('86.25.116.200', 'secret')).toBe(masked);
    expect(await maskIp('86.25.116.201', 'secret')).not.toBe(masked);
    expect(await maskIp('youtube', 'secret')).toBe('youtube');
  });

  it('keeps a coarse network for each address', () => {
    expect(networkOf('86.25.116.200')).toBe('86.25');
    expect(networkOf('2a02:c7c:1234:5::1')).toBe('2a02:c7c:1234');
    expect(networkOf('2001:db8::5')).toBe('2001:db8:0');
    expect(networkOf('youtube')).toBe('');
    expect(networkOf('')).toBe('');
  });
});
