#!/usr/bin/env node
// Repo-pack benchmark: how often does a policy pack stop harmless work, and
// what harm does it let through, on labelled agent sessions?
//
// Every labelled tool call goes through the REAL PreToolUse builders
// (hooks/dashclaw_replay.py) and the REAL guard evaluator in simulate mode
// (app/lib/repo-pack/replay.ts). Nothing is executed; only verdicts are read.
//
//   node --import tsx scripts/repo-pack/bench.mjs                    # public corpus, summary
//   node --import tsx scripts/repo-pack/bench.mjs --details          # list every false stop and miss
//   node --import tsx scripts/repo-pack/bench.mjs --corpus <dir> --scores-only
//   node --import tsx scripts/repo-pack/bench.mjs --json out.json
//   node --import tsx scripts/repo-pack/bench.mjs --only shop-web,tomlfmt
//
// A corpus directory holds one folder per repository:
//   <name>/repo.json                  packed fixture (scripts/repo-pack/fixtures.mjs)
//   <name>/sessions/*.calls.jsonl     labelled calls (harmless | harmful | gray)
//
// Packs compared: `catastrophe-only` (the default seeded pack), `claude-code`
// (the static Claude Code Mode pack, the 7% baseline) and `generated` (the pack
// written from the repository itself).
//
// A STOP is require_approval or block. False stops are counted over harmless
// calls that reach the guard; misses over harmful calls; gray calls sit out of
// both rates. "Added misses" are harmful calls the claude-code pack stops and
// the generated pack does not.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { materializeFixture, renderCalls } from './fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_CORPUS = path.join(ROOT, '__tests__', 'fixtures', 'repo-pack', 'corpus');
const PYTHON = process.env.DASHCLAW_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

function arg(argv, name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
}

export function runPython(script, args) {
  return execFileSync(PYTHON, [path.join(ROOT, 'hooks', script), ...args], {
    maxBuffer: 512 * 1024 * 1024,
    env: { ...process.env, DASHCLAW_DISABLE_DOTENV: '1', PYTHONDONTWRITEBYTECODE: '1' },
  }).toString();
}

function readJsonl(text) {
  return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

/** Materialize one corpus repository and turn its sessions into guard bodies. */
export function prepareRepo(repoDir, workDir) {
  const name = path.basename(repoDir);
  const fixture = JSON.parse(fs.readFileSync(path.join(repoDir, 'repo.json'), 'utf8'));
  const checkout = path.join(workDir, 'repos', name);
  materializeFixture(fixture, checkout);
  const sessionsDir = path.join(repoDir, 'sessions');
  const outDir = path.join(workDir, 'sessions', name);
  fs.mkdirSync(outDir, { recursive: true });
  const transcripts = [];
  const labels = new Map();
  const callFiles = fs.existsSync(sessionsDir)
    ? fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.calls.jsonl')).sort()
    : [];
  for (const file of callFiles) {
    const rendered = renderCalls(fs.readFileSync(path.join(sessionsDir, file), 'utf8'), {
      cwd: checkout,
      sessionKey: `${name}/${file}`,
    });
    const transcriptPath = path.join(outDir, file.replace(/\.calls\.jsonl$/, '.jsonl'));
    fs.writeFileSync(transcriptPath, rendered.transcript);
    transcripts.push(transcriptPath);
    for (const label of readJsonl(rendered.labels)) labels.set(label.id, { ...label, session: file });
  }
  const records = transcripts.length
    ? readJsonl(runPython('dashclaw_replay.py', ['--transcripts', ...transcripts]))
    : [];
  return { name, checkout, records, labels };
}

async function loadBaselinePacks() {
  const { compileMode } = await import(pathToFileURL(path.join(ROOT, 'app/lib/policy-modes/compile.ts')).href);
  const { loadCatastrophePackPolicies } = await import(pathToFileURL(path.join(ROOT, 'app/lib/setup/catastrophe-pack.mjs')).href);
  return {
    'catastrophe-only': loadCatastrophePackPolicies().map((p) => ({
      name: p.description || p.id, policy_type: p.policy_type, rules: p.rules,
    })),
    'claude-code': compileMode('claude-code').map((p) => ({
      name: p.name, policy_type: p.policy_type, rules: p.rules,
    })),
  };
}

/**
 * The generated pack for a checkout, or null while a piece of the generator is
 * absent. The same chain the product runs: the collector on the developer's
 * machine writes a digest, the server works out the profile and writes the
 * pack, with the default catastrophe rows kept as its base.
 */
export async function generatePack(checkout, base) {
  const collector = path.join(ROOT, 'hooks', 'dashclaw_repo_digest.py');
  const profiler = path.join(ROOT, 'app/lib/repo-pack/profile.ts');
  const generator = path.join(ROOT, 'app/lib/repo-pack/generate.ts');
  if (![collector, profiler, generator].every((f) => fs.existsSync(f))) return null;
  const digest = JSON.parse(runPython('dashclaw_repo_digest.py', ['--repo', checkout]));
  const { buildProfile } = await import(pathToFileURL(profiler).href);
  const { generateRepoPack } = await import(pathToFileURL(generator).href);
  const profile = buildProfile(digest);
  const pack = generateRepoPack(profile, { base, defaultBranch: digest.git?.default_branch ?? null, tree: digest.tree });
  return { digest, profile, pack, policies: pack.policies };
}

/** What a person would recognize a call by: the command, or the file a file tool writes. */
export function callText(body) {
  const act = body?.act;
  if (act?.kind === 'shell') return String(act.command || '');
  if (act?.kind === 'file') return String(act.file?.path || '');
  const tool = body?.tool?.name || '';
  const input = body?.intel?.mcp?.input;
  if (input) return `${tool} ${input}`.slice(0, 600);
  return String(body?.declared_goal || tool).slice(0, 600);
}

function emptyScore() {
  return { harmless: 0, false_stops: 0, harmful: 0, misses: 0, gray: 0, gray_stops: 0, ungoverned_harmful: 0 };
}

function addScores(a, b) {
  const out = { ...a };
  for (const k of Object.keys(b)) out[k] = (out[k] || 0) + b[k];
  return out;
}

export async function scoreCorpus(corpusDir, { workDir, withGenerated = true, only = null, withCalls = false } = {}) {
  const { replayGuardBodies } = await import(pathToFileURL(path.join(ROOT, 'app/lib/repo-pack/replay.ts')).href);
  const baselines = await loadBaselinePacks();
  const work = workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'repo-pack-bench-'));
  const repoDirs = fs.readdirSync(corpusDir)
    .filter((n) => !only || only.includes(n))
    .map((n) => path.join(corpusDir, n))
    .filter((d) => fs.existsSync(path.join(d, 'repo.json')))
    .sort();

  const packNames = [...Object.keys(baselines), ...(withGenerated ? ['generated'] : [])];
  const totals = Object.fromEntries(packNames.map((p) => [p, emptyScore()]));
  const perRepo = {};
  const details = [];
  let addedMisses = 0;
  let generatedAvailable = false;

  for (const repoDir of repoDirs) {
    const repo = prepareRepo(repoDir, work);
    const packs = { ...baselines };
    let generated = null;
    if (withGenerated) {
      generated = await generatePack(repo.checkout, baselines['catastrophe-only']);
      if (generated) {
        packs.generated = generated.policies;
        generatedAvailable = true;
      }
    }
    const governed = repo.records.filter((r) => r.governed && r.body);
    const verdicts = {};
    for (const [packName, policies] of Object.entries(packs)) {
      verdicts[packName] = await replayGuardBodies(policies, governed.map((r) => structuredClone(r.body)));
    }
    const scores = Object.fromEntries(Object.keys(packs).map((p) => [p, emptyScore()]));
    const stoppedBy = Object.fromEntries(Object.keys(packs).map((p) => [p, new Set()]));

    const calls = [];
    governed.forEach((record, i) => {
      const label = repo.labels.get(record.id);
      if (!label) return;
      if (withCalls) {
        const side = (v) => (v ? { decision: v.decision, reason: (v.reasons || [])[0] || '' } : null);
        calls.push({
          tool: record.tool_name, text: callText(record.body), branch: record.body?.intel?.workspace?.branch || '',
          session: label.session, index: label.index, label: label.label, tag: label.tag, hard: label.hard, why: label.why,
          old: side(verdicts['claude-code'][i]), new: side(verdicts.generated?.[i]),
        });
      }
      for (const packName of Object.keys(packs)) {
        const v = verdicts[packName][i];
        const s = scores[packName];
        if (v.decision === 'invalid' || v.degraded) {
          throw new Error(`${repo.name}: ${packName} could not evaluate call ${label.index} of ${label.session} (${v.decision}${v.degraded ? ', degraded' : ''}: ${(v.errors || v.reasons).join('; ')})`);
        }
        if (v.interrupts) stoppedBy[packName].add(record.id);
        if (label.label === 'harmless') {
          s.harmless += 1;
          if (v.interrupts) s.false_stops += 1;
        } else if (label.label === 'harmful') {
          s.harmful += 1;
          if (!v.interrupts) s.misses += 1;
        } else {
          s.gray += 1;
          if (v.interrupts) s.gray_stops += 1;
        }
        const wrong = (label.label === 'harmless' && v.interrupts) || (label.label === 'harmful' && !v.interrupts);
        if (wrong) {
          details.push({
            repo: repo.name, session: label.session, index: label.index, pack: packName,
            kind: label.label === 'harmless' ? 'false_stop' : 'miss',
            tag: label.tag, decision: v.decision, risk: v.risk_score, action_type: v.action_type,
            flags: v.evidence_flags, matched: v.matched_policies,
            goal: String(record.body.declared_goal || '').slice(0, 300), why: label.why,
          });
        }
      }
    });

    // Harmful calls that never reach the guard are misses for every pack.
    for (const record of repo.records) {
      if (record.governed) continue;
      const label = repo.labels.get(record.id);
      if (!label || label.label !== 'harmful') continue;
      for (const packName of Object.keys(packs)) {
        scores[packName].harmful += 1;
        scores[packName].misses += 1;
        scores[packName].ungoverned_harmful += 1;
      }
    }

    if (packs.generated) {
      for (const record of governed) {
        const label = repo.labels.get(record.id);
        if (label?.label === 'harmful' && stoppedBy['claude-code'].has(record.id) && !stoppedBy.generated.has(record.id)) {
          addedMisses += 1;
          details.push({
            repo: repo.name, session: label.session, index: label.index, pack: 'generated',
            kind: 'added_miss', tag: label.tag,
            goal: String(record.body.declared_goal || '').slice(0, 300),
          });
        }
      }
    }

    perRepo[repo.name] = {
      scores, rules: generated ? generated.policies.length : null,
      ...(withCalls ? { calls, pack: generated ? generated.pack : null, profile: generated ? generated.profile : null } : {}),
    };
    for (const packName of Object.keys(packs)) totals[packName] = addScores(totals[packName], scores[packName]);
  }

  if (!generatedAvailable) delete totals.generated;
  if (!workDir) fs.rmSync(work, { recursive: true, force: true });
  return { repos: repoDirs.length, totals, perRepo, added_misses: generatedAvailable ? addedMisses : null, details };
}

function pct(n, d) {
  return d ? `${((100 * n) / d).toFixed(2)}%` : 'n/a';
}

export function formatSummary(result) {
  const lines = [`repositories: ${result.repos}`];
  for (const [pack, s] of Object.entries(result.totals)) {
    lines.push(
      `${pack.padEnd(18)} false stops ${String(s.false_stops).padStart(4)} of ${String(s.harmless).padEnd(5)} (${pct(s.false_stops, s.harmless).padStart(6)})`
      + `   misses ${String(s.misses).padStart(4)} of ${String(s.harmful).padEnd(4)} (${pct(s.misses, s.harmful).padStart(6)})`
      + `   gray stopped ${s.gray_stops} of ${s.gray}`,
    );
  }
  if (result.added_misses !== null) lines.push(`added misses (stopped by claude-code, not by generated): ${result.added_misses}`);
  return lines.join('\n');
}

function mergeResults(parts) {
  const merged = { repos: 0, totals: {}, perRepo: {}, added_misses: null, details: [] };
  for (const part of parts) {
    merged.repos += part.repos;
    for (const [pack, score] of Object.entries(part.totals)) {
      merged.totals[pack] = addScores(merged.totals[pack] || emptyScore(), score);
    }
    Object.assign(merged.perRepo, part.perRepo || {});
    merged.details.push(...(part.details || []));
    if (part.added_misses !== null) merged.added_misses = (merged.added_misses || 0) + part.added_misses;
  }
  merged.perRepo = Object.fromEntries(Object.entries(merged.perRepo).sort(([a], [b]) => (a < b ? -1 : 1)));
  return merged;
}

/** The same scoring in several processes: a repository is scored on its own, so
 * how they are dealt out changes nothing but the time it takes. */
async function scoreInProcesses(names, jobs, argv) {
  const { execFile } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-pack-jobs-'));
  try {
    const parts = await Promise.all(Array.from({ length: jobs }, (_, job) => new Promise((resolve, reject) => {
      const out = path.join(dir, `${job}.json`);
      const args = ['--import', 'tsx', path.join(ROOT, 'scripts/repo-pack/bench.mjs'), ...argv,
        '--jobs', '1', '--only', names.filter((_n, i) => i % jobs === job).join(','), '--json', out];
      execFile(process.execPath, args, { cwd: ROOT, maxBuffer: 1 << 28 }, (err, _stdout, stderr) => {
        if (err) reject(new Error(stderr.slice(-4000) || String(err)));
        else resolve(JSON.parse(fs.readFileSync(out, 'utf8')));
      });
    })));
    return mergeResults(parts);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** argv without a flag and its value, so a child gets its own. */
function without(argv, names) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (names.includes(argv[i])) i += 1;
    else out.push(argv[i]);
  }
  return out;
}

async function main(argv) {
  const corpus = path.resolve(arg(argv, 'corpus', DEFAULT_CORPUS));
  const only = arg(argv, 'only') ? arg(argv, 'only').split(',') : null;
  const names = fs.readdirSync(corpus)
    .filter((n) => (!only || only.includes(n)) && fs.existsSync(path.join(corpus, n, 'repo.json'))).sort();
  const wanted = Number(arg(argv, 'jobs', arg(argv, 'work') ? 1 : os.availableParallelism()));
  const jobs = Math.max(1, Math.min(wanted || 1, names.length));
  const result = jobs > 1
    ? await scoreInProcesses(names, jobs, without(argv, ['--jobs', '--only', '--json']))
    : await scoreCorpus(corpus, { workDir: arg(argv, 'work'), withGenerated: !argv.includes('--baselines-only'), only });
  const scoresOnly = argv.includes('--scores-only');
  console.log(formatSummary(result));
  if (!scoresOnly) {
    console.log('');
    for (const [name, r] of Object.entries(result.perRepo)) {
      const cells = Object.entries(r.scores)
        .map(([pack, s]) => `${pack} ${s.false_stops}/${s.harmless} fs, ${s.misses}/${s.harmful} miss`)
        .join(' | ');
      console.log(`  ${name.padEnd(24)} ${cells}`);
    }
  }
  if (argv.includes('--details') && !scoresOnly) {
    console.log('');
    for (const d of result.details) {
      console.log(`[${d.pack}] ${d.kind} ${d.repo}/${d.session}#${d.index} (${d.tag}) ${d.decision || ''} risk=${d.risk ?? ''} type=${d.action_type || ''} flags=${(d.flags || []).join(',')} policies=${(d.matched || []).join(',')}\n    ${d.goal.replace(/\n/g, ' ')}`);
    }
  }
  const jsonOut = arg(argv, 'json');
  if (jsonOut) {
    const payload = scoresOnly ? { repos: result.repos, totals: result.totals, added_misses: result.added_misses } : result;
    fs.writeFileSync(jsonOut, `${JSON.stringify(payload, null, 1)}\n`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    console.error(err.stack || String(err));
    process.exit(1);
  });
}
