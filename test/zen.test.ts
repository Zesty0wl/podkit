import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { buildAnthropicBody, readAnthropicStream, supportsEffort, ANTHROPIC_THINKING_HEADROOM } from '../src/worker/integrations/ai/anthropic';
import { buildOpenAiBody, filterOpenAiModels, humaniseOpenAiId, parseOpenAiResponse } from '../src/worker/integrations/ai/openai';
import { calculateCost } from '../src/worker/integrations/ai/pricing';
import { AiError, generate, generateWithRetry, isTransientAiError, pickAnalysisModel } from '../src/worker/integrations/ai';
import { fillTemplate, FORMAT_GUIDE } from '../src/worker/integrations/zen/prompts';
import { correctMetadataBlock, descriptionToHtml, durationLabel, releaseLabel } from '../src/worker/integrations/zen/description';
import { buildEvidenceBrief } from '../src/worker/integrations/zen/brief-evidence';
import { listenerHash, listenerLabel } from '../src/worker/stats/privacy';
import { scrubAll } from '../src/worker/stats/scrub';
import { buildCatalogueBrief, nextCodes, parseTitle } from '../src/worker/integrations/zen/brief-catalogue';
import { zenJob } from '../src/worker/integrations/zen/jobs';
import { markdownToTree, parseChart, type MdNode } from '../src/shared/zen-markdown';
import { sealSecret, setSetting } from '../src/worker/lib/settings';
import { claudeStream, fakeStep, insertEpisode, json, noProgress, sessionHeaders, sse } from './zen-helpers';

const BASE = 'https://podkit.test';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function configureAnthropic(extra: Record<string, unknown> = {}) {
  await setSetting(env.DB, 'ai_settings', {
    provider: 'anthropic',
    default_model: 'claude-sonnet-5-5',
    analysis_model: 'claude-opus-5-5',
    anthropic_api_key: await sealSecret(env, 'sk-ant-test'),
    ...extra,
  });
}

describe('AI provider layer', () => {
  it('sends effort only to models that accept it and keeps thinking headroom', () => {
    for (const m of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-1', 'claude-opus-4-8']) {
      const b = buildAnthropicBody({ model: m, prompt: 'p', system: 's', maxTokens: 3000, effort: 'medium' }, false);
      expect(b.output_config, m).toEqual({ effort: 'medium' });
      expect(b).not.toHaveProperty('thinking');
      expect(b.max_tokens).toBe(3000 + ANTHROPIC_THINKING_HEADROOM);
      expect(b.stream).toBe(true);
    }
    expect(buildAnthropicBody({ model: 'claude-haiku-4-5', prompt: 'p', maxTokens: 10, effort: 'medium' }, false)).not.toHaveProperty('output_config');
    expect(buildAnthropicBody({ model: 'claude-sonnet-5-5', prompt: 'p', maxTokens: 10 }, false)).not.toHaveProperty('output_config');
    expect(supportsEffort('claude-sonnet-4-5')).toBe(false);
  });

  it('folds a Claude SSE stream into one result, ignoring thinking and fallback partials', async () => {
    const r = await readAnthropicStream(claudeStream('Hello world', { input: 900, output: 120 }).body!, 'claude-opus-5-5');
    expect(r).toMatchObject({ text: 'Hello world', inputTokens: 900, outputTokens: 120, truncated: false, refused: false });

    const fallback = sse([
      { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial from declined model' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' } } },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'rescued' } },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 50 } },
    ]);
    const f = await readAnthropicStream(fallback.body!, 'claude-opus-5-5');
    expect(f.text).toBe('rescued');
    expect(f.servedBy).toBe('claude-opus-5');
    expect(f.truncated).toBe(true);
  });

  it('calls the Messages API with the right headers and server-side fallbacks', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return claudeStream('Report text');
    });
    const r = await generate({ provider: 'anthropic', apiKey: 'sk-ant-x' }, { model: 'claude-opus-5-5', prompt: 'hi', maxTokens: 100, effort: 'medium' });
    expect(r.text).toBe('Report text');
    const h = new Headers(calls[0].init.headers);
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(h.get('x-api-key')).toBe('sk-ant-x');
    expect(h.get('anthropic-version')).toBe('2026-10-21');
    expect(h.get('anthropic-beta')).toBe('server-side-fallback-2026-07-01');
    expect(JSON.parse(String(calls[0].init.body)).fallbacks).toBe('default');
  });

  it('retries once without fallbacks if the account rejects them', async () => {
    let n = 0;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      n++;
      const body = JSON.parse(String(init.body));
      if (body.fallbacks) return json({ type: 'error', error: { type: 'invalid_request_error', message: 'fallbacks: not available' } }, 400);
      return claudeStream('ok');
    });
    const r = await generate({ provider: 'anthropic', apiKey: 'k' }, { model: 'claude-sonnet-5-5', prompt: 'x', maxTokens: 10 });
    expect(r.text).toBe('ok');
    expect(n).toBe(2);
  });

  it('retries transient errors with 2 s / 4 s backoff and not permanent ones', async () => {
    let n = 0;
    vi.stubGlobal('fetch', async () => {
      n++;
      return n < 3 ? json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 529) : claudeStream('draft');
    });
    const delays: number[] = [];
    const r = await generateWithRetry({ provider: 'anthropic', apiKey: 'k' }, { model: 'claude-haiku-4-5', prompt: 'x', maxTokens: 10 }, { sleep: async (ms) => void delays.push(ms) });
    expect(r.text).toBe('draft');
    expect(delays).toEqual([2000, 4000]);

    n = 0;
    vi.stubGlobal('fetch', async () => {
      n++;
      return json({ error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 401);
    });
    await expect(generateWithRetry({ provider: 'anthropic', apiKey: 'k' }, { model: 'claude-haiku-4-5', prompt: 'x', maxTokens: 10 }, { sleep: async () => undefined })).rejects.toThrow(/401/);
    expect(n).toBe(1);
    expect(isTransientAiError(new AiError("{'type': 'overloaded_error'}"))).toBe(true);
  });

  it('parses OpenAI Responses output, reasoning tokens and truncation', () => {
    const r = parseOpenAiResponse(
      {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: 'Hi' }] }],
        usage: { input_tokens: 5, output_tokens: 900, output_tokens_details: { reasoning_tokens: 880 } },
      },
      'gpt-5.2',
    );
    expect(r).toMatchObject({ text: 'Hi', truncated: true, reasoningTokens: 880, outputTokens: 900 });
    expect(buildOpenAiBody({ model: 'gpt-5.2', prompt: 'x', system: 'sys', maxTokens: 100 })).toMatchObject({ instructions: 'sys', input: 'x' });
    expect(humaniseOpenAiId('gpt-5.2-pro')).toBe('GPT-5.2 Pro');
    const models = filterOpenAiModels(['gpt-5.2', 'gpt-5.2-2025-09-01', 'text-embedding-3', 'whisper-1', 'gpt-5-mini', 'gpt-5.2-pro', 'o3']).map((m) => m.id);
    expect(models).toEqual(['gpt-5.2-pro', 'o3', 'gpt-5.2', 'gpt-5-mini']);
  });

  it('prices models and picks the strongest for analysis', () => {
    expect(calculateCost('claude-opus-5-5', 1_000_000, 1_000_000)).toBeCloseTo(24);
    expect(calculateCost('claude-sonnet-4-20250514', 1_000_000, 0)).toBeCloseTo(3);
    expect(calculateCost('gpt-5.2', 1_000_000, 0)).toBeCloseTo(1.75);
    expect(pickAnalysisModel('anthropic', [{ id: 'claude-haiku-5-5', name: '' }, { id: 'claude-opus-5', name: '' }, { id: 'claude-opus-5-5', name: '' }])).toBe('claude-opus-5-5');
    expect(pickAnalysisModel('openai', [{ id: 'gpt-5.2', name: '' }, { id: 'gpt-5-mini', name: '' }])).toBe('gpt-5.2');
  });
});

describe('Zen prompts and rendering', () => {
  it('fills placeholders leniently', () => {
    expect(fillTemplate('A {podcast_title} {missing} {{literal}}', { podcast_title: 'Riff' })).toBe('A Riff  {literal}');
  });

  it('documents chart and stats blocks in the format guide', () => {
    for (const w of ['```chart', '```stats', 'Verdict:']) expect(FORMAT_GUIDE).toContain(w);
  });

  const flat = (nodes: MdNode[]): MdNode[] => nodes.flatMap((n) => [n, ...(n.t === 'el' ? flat(n.children) : [])]);
  const tags = (nodes: MdNode[]) => flat(nodes).filter((n) => n.t === 'el').map((n) => (n as { tag: string }).tag);

  it('never turns AI output into HTML elements', () => {
    for (const text of ['<script>alert(1)</script>', 'UA <img src=x onerror=alert(1)>', '| a |\n|---|\n| <b>x</b> |']) {
      const nodes = flat(markdownToTree(text));
      const texts = nodes.filter((n) => n.t === 'text').map((n) => (n as { v: string }).v).join('');
      expect(tags(nodes)).not.toContain('script');
      expect(texts).toMatch(/<(script|img|b)/);
    }
  });

  it('drops unsafe link targets and images, keeps safe links', () => {
    const bad = flat(markdownToTree('[a](javascript:alert(1)) [b](//evil.example) [c](data:text/html,x) ![x](https://e.com/p.png)'));
    expect(bad.some((n) => n.t === 'el' && n.tag === 'a')).toBe(false);
    const good = flat(markdownToTree('[a](https://example.com) [b](/admin/stats?country=SG) [c](#x)')).filter((n) => n.t === 'el' && n.tag === 'a') as { href?: string; external?: boolean }[];
    expect(good.map((a) => a.href)).toEqual(['https://example.com', '/admin/stats?country=SG', '#x']);
    expect(good[0].external).toBe(true);
  });

  it('parses chart and stats blocks and keeps bad ones as code', () => {
    const nodes = markdownToTree(
      '```chart\n{"type": "hbar", "title": "<x>", "labels": ["a","b"], "series": [{"name": "D7", "data": [1, "2"]}]}\n```\n\n```stats\n[{"label": "Downloads", "value": "3,346", "delta": 11.2}]\n```\n\n```chart\nnot json\n```',
    );
    expect(nodes[0]).toMatchObject({ t: 'chart', spec: { type: 'hbar', title: '<x>', labels: ['a', 'b'], series: [{ name: 'D7', data: [1, 2] }] } });
    expect(nodes[1]).toMatchObject({ t: 'stats', items: [{ label: 'Downloads', value: '3,346', delta: 11.2 }] });
    expect(nodes[2]).toMatchObject({ t: 'code', lang: 'chart' });
    expect(parseChart('{"labels": [], "series": []}')).toBeNull();
  });

  it('renders lists written straight under a line', () => {
    const nodes = markdownToTree('**Why it should work:**\n- first point\n- second point\n\n```chart\n- not a list\n```');
    expect(tags(nodes)).toContain('ul');
    expect(flat(nodes).filter((n) => n.t === 'el' && n.tag === 'li')).toHaveLength(2);
    expect(nodes.at(-1)).toMatchObject({ t: 'code', v: '- not a list' });
  });
});

describe('AI descriptions', () => {
  it('turns plain text into paragraphs and sanitises model HTML', async () => {
    expect(await descriptionToHtml('First para.\nSame para.\n\nSecond <para>')).toBe('<p>First para.<br>Same para.</p>\n<p>Second &lt;para&gt;</p>');
    const html = await descriptionToHtml(
      '```html\n<h2 onclick="x()">When</h2><script>alert(1)</script><p>Hi <a href="javascript:alert(1)">bad</a> <a href="https://ok.example" style="x">ok</a><img src=x></p><div>kept text</div>\n```',
    );
    expect(html).not.toMatch(/script|onclick|javascript|<img|style=|<div/);
    expect(html).toContain('<h2>When</h2>');
    expect(html).toContain('<a href="https://ok.example" rel="noopener">ok</a>');
    expect(html).toContain('kept text');
  });

  it('corrects the Duration and Release values in the metadata block', () => {
    const before = '<p><strong>Hosts:</strong> Neil &amp; Chris<br>\n<strong>Duration:</strong> ~XX minutes<br>\n<strong>Release:</strong> Not scheduled</p>';
    const r = correctMetadataBlock(before, { duration: durationLabel(5640), release: releaseLabel('2026-06-22T08:00:00Z', 'published') });
    expect(r.changed).toBe(true);
    expect(r.html).toContain('<strong>Duration:</strong> ~94 minutes<br>');
    expect(r.html).toContain('<strong>Release:</strong> 22 June 2026</p>');
    expect(correctMetadataBlock('<p>No block</p>', { duration: '~1 minutes' }).changed).toBe(false);
    expect(releaseLabel('2026-06-22T08:00:00Z', 'draft')).toBe('Not scheduled');
  });
});

describe('Zen briefs', () => {
  const day = (offset: number) => new Date(Date.UTC(2026, 10, 27 + offset)).toISOString().slice(0, 10);
  let epIds: number[] = [];

  beforeAll(async () => {
    epIds = [];
    for (let i = 1; i <= 12; i++) {
      epIds.push(await insertEpisode({ title: `RIFF0${String(i).padStart(2, '0')} - Band ${i % 4} - Album ${i}`, published_at: `${day(-120 + i * 9)}T09:00:00Z` }));
    }
    await insertEpisode({ title: 'RIFF013 - Planned - Draft Album', status: 'draft', published_at: null });
    const stmts: D1PreparedStatement[] = [];
    const ins = env.DB.prepare(
      `INSERT INTO downloads (ts, date, hour, episode_id, ip, country_code, user_agent, platform, is_unique, source, views, referrer)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?)`,
    );
    for (let d = -100; d <= 0; d++) {
      for (let k = 0; k < 10; k++) {
        const ep = epIds[(k + d + 200) % epIds.length];
        stmts.push(ins.bind(`${day(d)}T1${k % 10}:00:00Z`, day(d), 10 + (k % 10), ep, `198.51.${k}.${(d + 200) % 250}`, 'GB', 'AppleCoreMedia/1.0', 'apple_podcasts', 'media', ''));
      }
    }
    // A scraper sweeping the back catalogue in one morning.
    for (let k = 0; k < 40; k++) {
      stmts.push(ins.bind(`${day(-5)}T03:${String(k).padStart(2, '0')}:00Z`, day(-5), 3, epIds[k % epIds.length], '203.0.113.7', 'SG', 'GuzzleHttp/7', 'other', 'media', 'google.com'));
    }
    stmts.push(ins.bind(`${day(-3)}T12:00:00Z`, day(-3), 12, epIds[0], '', '', '', 'youtube', 'youtube', ''));
    for (let i = 0; i < stmts.length; i += 200) await env.DB.batch(stmts.slice(i, i + 200));
    // Give the rows listener IDs (as the privacy scrub would) and blank IPs older than a day.
    await scrubAll(env.DB, env.SECRET_KEY, new Date('2026-11-27T18:00:00Z'));
  });

  it('builds an evidence brief that flags the scraper and contains no IP addresses', async () => {
    const { brief, summary } = await buildEvidenceBrief(env, new Date('2026-11-27T18:00:00Z'));
    expect(brief).toContain('## 1. Headline numbers');
    expect(brief).toContain('## 3. Spikes and dips');
    expect(brief).toMatch(/2026-11-22 \(Sunday\): SPIKE/);
    // The scraper appears by its listener ID only: no address and no part of one beyond the /16.
    expect(brief).toContain(listenerLabel(await listenerHash('203.0.113.7', 'GuzzleHttp/7', env.SECRET_KEY)));
    expect(brief).not.toContain('203.0.113');
    expect(brief).not.toMatch(/198\.51\.\d+\./);
    expect(brief).not.toMatch(/\d+\.\d+\.\d+\./);
    expect(brief).toContain('GuzzleHttp/7');
    expect(brief).toContain('no scheme');
    expect(summary.suspect_30).toBeGreaterThanOrEqual(40);
    expect(summary.flagged_listeners).toBeGreaterThanOrEqual(1);
  });

  it('builds a catalogue brief with launch windows, artists and next codes', async () => {
    const b = await buildCatalogueBrief(env, new Date('2026-11-27T18:00:00Z'));
    expect(b.total_episodes).toBe(12);
    expect(b.brief).toContain('## Launch benchmarks');
    expect(b.brief).toContain('| Band 1 |');
    expect(b.brief).toContain('RIFF013 - Planned - Draft Album (draft)');
    expect(b.next_codes).toBe('RIFF014, RIFF015, RIFF016');
    expect(parseTitle('RIFF072 - Tool - Lateralus')).toEqual(['RIFF', 72, 'Tool', 'Lateralus']);
    expect(nextCodes(['RIFF9 - A - B'])).toEqual(['RIFF010', 'RIFF011', 'RIFF012']);
  });

  it('runs an analysis job end to end and stores the report', async () => {
    await configureAnthropic();
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      expect(url).toBe('https://api.anthropic.com/v1/messages');
      bodies.push(JSON.parse(String(init.body)));
      return claudeStream('## The short version\nAll good.', { input: 15000, output: 2000 });
    });
    const step = fakeStep();
    const result = (await zenJob({ env, jobId: 'job-zen-1', params: { kind: 'performance_insights' }, step, progress: noProgress })) as { response_id: number; tokens: { total: number }; cost: string };
    expect(step.names).toEqual(['prepare brief', 'generate', 'save result']);
    expect(bodies[0].model).toBe('claude-opus-5-5');
    expect(bodies[0].output_config).toEqual({ effort: 'medium' });
    expect(String(bodies[0].system)).toContain('forensic podcast analytics analyst');
    expect(String(bodies[0].system)).toContain('```chart');
    const msgs = bodies[0].messages as { content: string }[];
    expect(msgs[0].content).toContain('EVIDENCE BRIEF');
    const row = await env.DB.prepare('SELECT * FROM zen_responses WHERE id = ?').bind(result.response_id).first<Record<string, unknown>>();
    expect(row).toMatchObject({ response_type: 'performance_insights', model_used: 'claude-opus-5-5', prompt_tokens: 15000, completion_tokens: 2000, total_tokens: 17000, job_id: 'job-zen-1' });
    expect(result.cost).toBe('$0.1000');
  });

  it('writes an episode description from the transcript', async () => {
    await configureAnthropic();
    const id = await insertEpisode({ title: 'RIFF050 - Tool - Lateralus', duration_seconds: 5640, transcript_key: 'riff050.vtt' });
    await env.MEDIA.put('riff050.vtt', 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\n<v A Neil>Welcome to the show.\n');
    let prompt = '';
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      prompt = (JSON.parse(String(init.body)).messages as { content: string }[])[0].content;
      return claudeStream('<h2>When it spirals</h2>\n<p><strong>Duration:</strong> ~XX minutes<br>\n<strong>Release:</strong> Not scheduled</p>', { model: 'claude-sonnet-5-5' });
    });
    const r = (await zenJob({ env, jobId: 'job-desc', params: { kind: 'description', episode_id: id, context: { title: 'Edited title', notes: 'Recorded live' } }, step: fakeStep(), progress: noProgress })) as { description: string; model: string };
    expect(prompt).toContain('Episode Title: Edited title');
    expect(prompt).toContain('[0:01] Neil: Welcome to the show.');
    expect(prompt).toContain('Recorded live');
    expect(r.model).toBe('claude-sonnet-5-5');
    expect(r.description).toContain('<strong>Duration:</strong> ~94 minutes');
    expect(r.description).toContain('<strong>Release:</strong> 1 October 2026');
  });

  it('fails without retrying when no provider is configured', async () => {
    await setSetting(env.DB, 'ai_settings', {});
    await expect(zenJob({ env, jobId: 'job-x', params: { kind: 'episode_recommendations' }, step: fakeStep(), progress: noProgress })).rejects.toThrow(/not configured/);
  });
});

describe('/api/zen', () => {
  it('requires editor for the dashboard and admin for settings', async () => {
    const report = await sessionHeaders('report');
    expect((await exports.default.fetch(`${BASE}/api/zen`, { headers: report })).status).toBe(403);
    const editor = await sessionHeaders('editor');
    expect((await exports.default.fetch(`${BASE}/api/zen`, { headers: editor })).status).toBe(200);
    expect((await exports.default.fetch(`${BASE}/api/zen/settings`, { headers: editor })).status).toBe(403);
  });

  it('stores keys encrypted and only returns hints', async () => {
    const h = { ...(await sessionHeaders('admin')), 'Content-Type': 'application/json' };
    const put = await exports.default.fetch(`${BASE}/api/zen/settings`, {
      method: 'PUT',
      headers: h,
      body: JSON.stringify({ provider: 'openai', default_model: 'gpt-5.2', openai_api_key: 'sk-openai-secret-1234', assemblyai_api_key: 'aai-secret-9876' }),
    });
    expect(put.status).toBe(200);
    const raw = (await env.DB.prepare("SELECT value FROM settings WHERE key = 'ai_settings'").first<{ value: string }>())!.value;
    expect(raw).not.toContain('sk-openai-secret');
    expect(JSON.parse(raw).openai_api_key.$enc).toBeTruthy();
    const got = (await (await exports.default.fetch(`${BASE}/api/zen/settings`, { headers: h })).json()) as { settings: Record<string, unknown> };
    expect(got.settings.openai_api_key).toEqual({ set: true, hint: '…1234' });
    expect(got.settings.assemblyai_api_key).toEqual({ set: true, hint: '…9876' });
    expect(got.settings.anthropic_api_key).toEqual({ set: false, hint: '' });
    expect(JSON.stringify(got)).not.toContain('secret');

    // Clearing a key
    await exports.default.fetch(`${BASE}/api/zen/settings`, { method: 'PUT', headers: h, body: JSON.stringify({ assemblyai_api_key: null }) });
    const after = JSON.parse((await env.DB.prepare("SELECT value FROM settings WHERE key = 'ai_settings'").first<{ value: string }>())!.value);
    expect(after.assemblyai_api_key).toBeUndefined();
    expect(after.provider).toBe('openai');
  });

  it('tests a key against the provider without spending tokens', async () => {
    const h = { ...(await sessionHeaders('admin')), 'Content-Type': 'application/json' };
    vi.stubGlobal('fetch', async (url: string) => (String(url).includes('/v1/models') ? json({ data: [] }) : json({ error: 'unexpected' }, 500)));
    const r = await exports.default.fetch(`${BASE}/api/zen/settings/test`, { method: 'POST', headers: h, body: JSON.stringify({ provider: 'anthropic', api_key: 'sk-ant-new' }) });
    expect(await r.json()).toEqual({ ok: true });
    vi.stubGlobal('fetch', async () => json({ error: { message: 'invalid x-api-key' } }, 401));
    const bad = (await (await exports.default.fetch(`${BASE}/api/zen/settings/test`, { method: 'POST', headers: h, body: JSON.stringify({ provider: 'anthropic', api_key: 'nope' }) })).json()) as { ok: boolean; error: string };
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('invalid x-api-key');
  });

  it('manages prompts with defaults and reset', async () => {
    const h = { ...(await sessionHeaders('admin')), 'Content-Type': 'application/json' };
    const list = (await (await exports.default.fetch(`${BASE}/api/zen/prompts`, { headers: h })).json()) as { prompts: { type: string; customised: boolean; text: string }[] };
    expect(list.prompts.map((p) => p.type)).toEqual(['episode_description', 'episode_recs_system', 'episode_recs_user', 'insights_system', 'insights_user']);
    expect(list.prompts.every((p) => !p.customised)).toBe(true);
    expect((await exports.default.fetch(`${BASE}/api/zen/prompts/insights_user`, { method: 'PUT', headers: h, body: JSON.stringify({ text: 'Custom {evidence_brief}' }) })).status).toBe(200);
    expect((await exports.default.fetch(`${BASE}/api/zen/prompts/bogus`, { method: 'PUT', headers: h, body: JSON.stringify({ text: 'x' }) })).status).toBe(400);
    expect((await exports.default.fetch(`${BASE}/api/zen/prompts/insights_user`, { method: 'PUT', headers: h, body: JSON.stringify({ text: '  ' }) })).status).toBe(400);
    const again = (await (await exports.default.fetch(`${BASE}/api/zen/prompts`, { headers: h })).json()) as { prompts: { type: string; customised: boolean; text: string }[] };
    expect(again.prompts.find((p) => p.type === 'insights_user')).toMatchObject({ customised: true, text: 'Custom {evidence_brief}' });
    const reset = (await (await exports.default.fetch(`${BASE}/api/zen/prompts/insights_user/reset`, { method: 'POST', headers: h })).json()) as { default_text: string };
    expect(reset.default_text).toContain('EVIDENCE BRIEF');
  });

  it('lists, shows and deletes responses with cost estimates', async () => {
    const h = await sessionHeaders('editor');
    const ins = await env.DB.prepare(
      `INSERT INTO zen_responses (response_type, prompt_summary, response_text, model_used, prompt_tokens, completion_tokens, total_tokens, created_at)
       VALUES ('episode_recommendations', 'Analysed 97 episodes', '## Hi', 'claude-opus-5', 11580, 4226, 15806, '2026-11-15 11:43:45.279146') RETURNING id`,
    ).first<{ id: number }>();
    const one = (await (await exports.default.fetch(`${BASE}/api/zen/responses/${ins!.id}`, { headers: h })).json()) as Record<string, unknown>;
    expect(one).toMatchObject({ response_text: '## Hi', cost: '$0.1636', created_at: '2026-11-15T11:43:45.279Z' });
    const dash = (await (await exports.default.fetch(`${BASE}/api/zen`, { headers: h })).json()) as { responses: { id: number }[] };
    expect(dash.responses.some((r) => r.id === ins!.id)).toBe(true);
    expect((await exports.default.fetch(`${BASE}/api/zen/responses/${ins!.id}`, { method: 'DELETE', headers: h })).status).toBe(200);
    expect((await exports.default.fetch(`${BASE}/api/zen/responses/${ins!.id}`, { headers: h })).status).toBe(404);
  });

  it('refuses to start analyses without a provider or with a bad kind', async () => {
    await setSetting(env.DB, 'ai_settings', {});
    const h = { ...(await sessionHeaders('editor')), 'Content-Type': 'application/json' };
    const r = await exports.default.fetch(`${BASE}/api/zen/analyses`, { method: 'POST', headers: h, body: JSON.stringify({ kind: 'performance_insights' }) });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(/not configured/);
    const bad = await exports.default.fetch(`${BASE}/api/zen/analyses`, { method: 'POST', headers: h, body: JSON.stringify({ kind: 'description' }) });
    expect(bad.status).toBe(400);
    const id = await insertEpisode();
    await configureAnthropic();
    const noTranscript = await exports.default.fetch(`${BASE}/api/zen/episodes/${id}/description`, { method: 'POST', headers: h, body: '{}' });
    expect(noTranscript.status).toBe(400);
  });
});
