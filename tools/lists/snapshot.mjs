#!/usr/bin/env node
/**
 * Refresh the built-in copy of the OPAWG lists (src/worker/stats/data/opawg.json).
 *
 * Every PodKit deployment downloads the latest lists once a day (src/worker/stats/agent-lists.ts),
 * so this copy is only the fallback used before the first download, or if GitHub can't be reached.
 * Refresh it now and then so new deployments start close to current:
 *
 *   npm run lists:snapshot
 *
 * Only the fields PodKit uses are kept (name, pattern, category), which keeps the Worker small.
 */
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const REPO = 'opawg/user-agents-v2';
const FILES = ['bots', 'apps', 'libraries', 'devices'];
const OUT = fileURLToPath(new URL('../../src/worker/stats/data/opawg.json', import.meta.url));
const headers = { 'User-Agent': 'PodKit list snapshot (+https://github.com/Zesty0wl/podkit)' };

const commitRes = await fetch(`https://api.github.com/repos/${REPO}/commits?per_page=1&path=src`, {
  headers: { ...headers, Accept: 'application/vnd.github+json' },
});
if (!commitRes.ok) throw new Error(`GitHub API: HTTP ${commitRes.status}`);
const [commit] = await commitRes.json();
const sha = commit.sha;

const lists = {};
for (const f of FILES) {
  const res = await fetch(`https://raw.githubusercontent.com/${REPO}/${sha}/src/${f}.json`, { headers });
  if (!res.ok) throw new Error(`${f}.json: HTTP ${res.status}`);
  const doc = await res.json();
  lists[f] = doc.entries.map((e) => (e.category ? { name: e.name, pattern: e.pattern, category: e.category } : { name: e.name, pattern: e.pattern }));
}

const snapshot = {
  $comment: 'Built-in copy of https://github.com/opawg/user-agents-v2 (name, pattern and category only). Regenerate with npm run lists:snapshot.',
  commit: sha,
  committed_at: commit.commit.committer.date,
  fetched_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  ...lists,
};
// One entry per line, so updates diff cleanly.
const body = Object.entries(snapshot)
  .map(([k, v]) => `  ${JSON.stringify(k)}: ${Array.isArray(v) ? `[\n${v.map((e) => `    ${JSON.stringify(e)}`).join(',\n')}\n  ]` : JSON.stringify(v)}`)
  .join(',\n');
await writeFile(OUT, `{\n${body}\n}\n`);
console.log(`Wrote ${OUT}: ${FILES.map((f) => `${lists[f].length} ${f}`).join(', ')} (commit ${sha.slice(0, 7)}, ${snapshot.committed_at})`);
