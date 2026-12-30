#!/usr/bin/env node
// Replays the pack written for a repository against that repository's own
// recorded Claude Code sessions, on this machine, and writes one summary file.
//
//   node --import tsx scripts/repo-pack/own-history.mjs [--repo <path>] [--days 30] [--out repo-pack-replay.json]
//
// Nothing is sent anywhere. The file holds:
//   - counts: sessions, calls, and how many each pack would have stopped;
//   - the repository's folder name and the whole pack: its lines, its open
//     questions and its rules, which name hosts, projects, branches, paths and
//     variables of this repository;
//   - every call one of the two packs would have stopped: the tool and the
//     first 300 characters of the command, the written path or the reduced
//     MCP arguments, with both verdicts and reasons.
// Calls neither pack stopped are only counted. The checkout is written as `.`
// and the home folder as `~`.
//
// Every text goes through scrub_text (hooks/dashclaw_repo_digest.py), which
// blanks what it recognizes as a secret. A password written like an ordinary
// word is not recognized. Read the file before you share it.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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
const PYTHON = process.env.DASHCLAW_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

/** Every string in `value` run through the hook's scrub_text, in one Python call. */
function scrubAll(value, folders) {
  const texts = [];
  const short = (s) => folders.reduce((t, [folder, name]) => t.split(folder).join(name), s);
  const collect = (v) => {
    if (typeof v === 'string') texts.push(short(v));
    else if (v && typeof v === 'object') Object.values(v).forEach(collect);
  };
  collect(value);
  const out = execFileSync(PYTHON, [path.join(ROOT, 'hooks', 'dashclaw_replay.py'), '--scrub'], {
    input: JSON.stringify(texts), maxBuffer: 512 * 1024 * 1024,
    env: { ...process.env, DASHCLAW_DISABLE_DOTENV: '1', PYTHONDONTWRITEBYTECODE: '1' },
  });
  const clean = JSON.parse(out.toString());
  if (!Array.isArray(clean) || clean.length !== texts.length) throw new Error('The texts could not be scrubbed, so nothing was written.');
  let i = 0;
  const rebuild = (v) => {
    if (typeof v === 'string') { i += 1; return clean[i - 1]; }
    if (Array.isArray(v)) return v.map(rebuild);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rebuild(x)]));
    return v;
  };
  return rebuild(value);
}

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
  const seen = new Map();
  governed.forEach((r, i) => {
    const o = STOP.has(oldV[i].decision);
    const n = STOP.has(newV[i].decision);
    const text = clip(callText(r.body), 300);
    if (!o && !n) return;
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
  };
  // The checkout first: it usually lies in the home folder.
  const folders = [...new Set([[repo, '.'], [fs.realpathSync(repo), '.'], [os.homedir(), '~']].map((f) => f.join('\n')))]
    .map((f) => f.split('\n')).filter(([folder]) => folder.length > 1);
  fs.writeFileSync(out, `${JSON.stringify(scrubAll(summary, folders), null, 1)}\n`);
  console.log(`${governed.length} governed calls in ${summary.sessions} sessions over ${days} days.`);
  console.log(`Old pack (Claude Code Mode) would have stopped ${summary.old_stops}. The pack written for this repository would have stopped ${summary.new_stops}.`);
  console.log(`Wrote ${out}. Read it before you share it.`);
  return 0;
}

main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(err.message || err); process.exit(1); });
