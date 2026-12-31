// Command line for the dependency workflow. Needs only Node, no install.
//   node scripts/dependency-maintenance/run.mjs review [--head-sha SHA] [--json FILE]
//   node scripts/dependency-maintenance/run.mjs merge --pr N
//   node scripts/dependency-maintenance/run.mjs digest
// `review` cannot write to GitHub. `merge` acts only when decideMode says enforce.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { baseHead, collect, createClient, listAlerts, listCandidates } from './github.mjs';
import { decideMode, evaluate, serverSideChecks } from './policy.mjs';
import { buildReport, classify } from './report.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Everything that runs with the write token or decides what a passing check
// means. An approval covers these exact files.
export const APPROVED_FILES = [
  '.github/dependency-policy.json',
  '.github/workflows/ci.yml',
  '.github/workflows/codeql.yml',
  '.github/workflows/dependency-maintenance.yml',
  'scripts/dependency-maintenance/github.mjs',
  'scripts/dependency-maintenance/policy.mjs',
  'scripts/dependency-maintenance/report.mjs',
  'scripts/dependency-maintenance/run.mjs',
];

export function policyDigest(read = (f) => readFileSync(path.join(ROOT, f), 'utf8')) {
  const hash = createHash('sha256');
  for (const f of APPROVED_FILES) hash.update(`${f}\0${read(f).replace(/\r\n/g, '\n')}\0`);
  return hash.digest('hex');
}

const judge = async (gh, policy, number, baseSha) =>
  evaluate(await collect(gh, policy, number, { baseSha }), policy, Date.now());

async function currentMode(gh, policy, digest) {
  const serverSide = serverSideChecks(await gh.list(`/rules/branches/${policy.baseBranch}`), policy);
  return { serverSide, mode: decideMode({ approved: process.env.APPROVED_POLICY, digest, serverSide, policy }) };
}

const output = (key, value) => process.env.GITHUB_OUTPUT && appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
const summary = (text) => (process.env.GITHUB_STEP_SUMMARY ? appendFileSync(process.env.GITHUB_STEP_SUMMARY, text) : process.stdout.write(text));

async function review({ repo, policy, headSha, json }) {
  const gh = createClient({ token: process.env.GITHUB_TOKEN, repo });
  const digest = policyDigest();
  const { serverSide, mode } = await currentMode(gh, policy, digest);
  const baseSha = await baseHead(gh, policy);
  const candidates = (await listCandidates(gh, policy)).filter((p) => !headSha || p.head.sha === headSha);

  const results = [];
  const errors = [];
  const queue = candidates.map((p) => p.number);
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const number = queue.shift();
      try {
        results.push(await judge(gh, policy, number, baseSha));
      } catch (e) {
        errors.push({ number, message: e.message });
      }
    }
  }));
  results.sort((a, b) => a.number - b.number);
  const eligible = results.filter((r) => r.eligible).map((r) => r.number);
  output('mode', mode.mode);
  output('next', eligible[0] ?? '');

  if (headSha) {
    output('attention', 'false');
    const lines = results.map((r) => `- #${r.number}: **${classify(r).label}** (${mode.mode} mode). ${classify(r).action}`);
    summary(`${lines.join('\n') || 'No open update is at this commit any more.'}\n`);
  } else {
    let alerts = null;
    let alertsError = null;
    try {
      alerts = await listAlerts(gh);
    } catch (e) {
      alertsError = e.message;
    }
    const report = buildReport({ results, alerts, alertsError, errors, mode, digest, serverSide, repo, date: new Date().toISOString().slice(0, 10) });
    output('attention', String(report.attention));
    summary(report.markdown);
  }
  if (json) writeFileSync(json, JSON.stringify({ baseSha, mode, digest, serverSide, results, errors }, null, 1));
  process.stderr.write(`checked ${results.length} of ${candidates.length} updates, ${eligible.length} eligible, ${mode.mode} mode\n`);
  if (headSha && errors.length) throw new Error(`could not check ${errors.map((e) => `#${e.number}: ${e.message}`).join(', ')}`);
}

/** Re-reads everything, then merges exactly the commit it just judged. */
export async function mergeOne({ gh, policy, number, mode, judgeNow, log = () => {} }) {
  if (mode.mode !== 'enforce') return { merged: false, why: mode.why };
  const result = await judgeNow(number);
  if (!result.eligible) return { merged: false, why: result.reasons.map((r) => r.detail).join('; ') };
  if ((await baseHead(gh, policy)) !== result.baseSha) return { merged: false, why: `${policy.baseBranch} moved during the check` };
  // GitHub refuses this when the head is no longer the commit that was judged.
  const done = await gh.request('PUT', `/pulls/${number}/merge`, { body: { sha: result.headSha, merge_method: 'squash' } });
  log(`merged #${number} as ${done.sha}`);
  // A merge made with GITHUB_TOKEN starts no push workflows, so ask for CI.
  await gh.request('POST', `/actions/workflows/${policy.postMergeWorkflow}/dispatches`, { body: { ref: policy.baseBranch } });
  const parent = (await gh.get(`/git/commits/${done.sha}`)).parents[0]?.sha;
  if (parent !== result.baseSha) throw new Error(`#${number} merged on top of ${parent}, not the tested ${result.baseSha}. Check CI on ${policy.baseBranch}.`);
  return { merged: true, sha: done.sha };
}

async function merge({ repo, policy, number }) {
  if (!Number.isInteger(number) || number < 1) throw new Error('merge needs --pr N');
  const gh = createClient({ token: process.env.GITHUB_TOKEN, repo, allowWrite: true });
  const { mode } = await currentMode(gh, policy, policyDigest());
  const outcome = await mergeOne({
    gh, policy, number, mode,
    judgeNow: async (n) => judge(gh, policy, n, await baseHead(gh, policy)),
    log: (line) => process.stderr.write(`${line}\n`),
  });
  summary(outcome.merged ? `Merged #${number} as ${outcome.sha}.\n` : `Did not merge #${number}: ${outcome.why}.\n`);
}

async function main(argv) {
  const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const policy = JSON.parse(readFileSync(path.join(ROOT, '.github/dependency-policy.json'), 'utf8'));
  const repo = process.env.GITHUB_REPOSITORY;
  if (argv[0] === 'digest') return process.stdout.write(`${policyDigest()}\n`);
  if (argv[0] === 'review') return review({ repo, policy, headSha: flag('--head-sha'), json: flag('--json') });
  if (argv[0] === 'merge') return merge({ repo, policy, number: Number(flag('--pr')) });
  throw new Error('usage: run.mjs review | merge --pr N | digest');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  });
}
