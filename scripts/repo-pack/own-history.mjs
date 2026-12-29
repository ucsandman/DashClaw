#!/usr/bin/env node
// Replays the pack written for a repository against that repository's own
// recorded Claude Code sessions, on this machine, and writes one summary file.
//
//   node --import tsx scripts/repo-pack/own-history.mjs [--repo <path>] [--days 30] [--out repo-pack-replay.json]
//
// Nothing is sent anywhere. The summary holds counts, the pack, and the calls
// the old pack or the new pack would have stopped (secret values are scrubbed
// by the same code the hook uses, and each call is clipped to 300 characters).
// Read it before you share it.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePack, runPython, callText } from './bench.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

function arg(argv, name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
}

const STOP = new Set(['require_approval', 'block']);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

async function main(argv) {
  const repo = path.resolve(arg(argv, 'repo', process.cwd()));
  const days = Number(arg(argv, 'days', '30'));
  const out = path.resolve(arg(argv, 'out', 'repo-pack-replay.json'));

  const { replayGuardBodies } = await load('app/lib/repo-pack/replay.ts');
  const { compileMode } = await load('app/lib/policy-modes/compile.ts');
  const { loadCatastrophePackPolicies } = await load('app/lib/setup/catastrophe-pack.mjs');
  const row = (p) => ({ name: p.name || p.description || p.id, policy_type: p.policy_type, rules: p.rules });
  const base = loadCatastrophePackPolicies().map(row);
  const oldPack = compileMode('claude-code').map(row);

  const generated = await generatePack(repo, base);
  if (!generated) throw new Error('The generator is not complete in this checkout.');

  const records = runPython('dashclaw_replay.py', ['--project-dir', repo, '--since-days', String(days)])
    .split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const governed = records.filter((r) => r.governed && r.body);
  if (governed.length === 0) {
    console.error(`No recorded Claude Code sessions found for ${repo} in the last ${days} days.`);
    return 1;
  }
  const copy = () => governed.map((r) => structuredClone(r.body));
  const oldV = await replayGuardBodies(oldPack, copy());
  const newV = await replayGuardBodies(generated.policies, copy());

  const items = [];
  const passed = [];
  const seen = new Map();
  governed.forEach((r, i) => {
    const o = STOP.has(oldV[i].decision);
    const n = STOP.has(newV[i].decision);
    const text = clip(callText(r.body), 300);
    if (!o && !n) {
      if (passed.length < 400) passed.push({ tool: r.tool_name, text });
      return;
    }
    const key = `${n ? 'n' : ''}${o ? 'o' : ''}|${text}`;
    const prior = seen.get(key);
    if (prior) { prior.times += 1; return; }
    const item = {
      tool: r.tool_name, text, times: 1,
      old: oldV[i].decision, new: newV[i].decision,
      reason: (newV[i].reasons || [])[0] || '', old_reason: (oldV[i].reasons || [])[0] || '',
    };
    seen.set(key, item);
    items.push(item);
  });
  // A spread of what neither pack stopped, so a miss can be spotted by eye.
  const step = Math.max(1, Math.floor(passed.length / 40));
  const sample = passed.filter((_, i) => i % step === 0).slice(0, 40);

  const summary = {
    version: 1,
    generated_at: new Date().toISOString(),
    repo: { name: generated.profile.repo.name },
    days,
    sessions: new Set(records.map((r) => r.session_id).filter(Boolean)).size,
    calls: records.length,
    governed: governed.length,
    old_stops: oldV.filter((v) => STOP.has(v.decision)).length,
    new_stops: newV.filter((v) => STOP.has(v.decision)).length,
    pack: { lines: generated.pack.lines, open_questions: generated.pack.open_questions, policies: generated.pack.policies },
    items,
    passed_sample: sample,
  };
  fs.writeFileSync(out, `${JSON.stringify(summary, null, 1)}\n`);
  console.log(`${governed.length} governed calls in ${summary.sessions} sessions over ${days} days.`);
  console.log(`Old pack (Claude Code Mode) would have stopped ${summary.old_stops}. The pack written for this repository would have stopped ${summary.new_stops}.`);
  console.log(`Wrote ${out}`);
  return 0;
}

main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(err.message || err); process.exit(1); });
