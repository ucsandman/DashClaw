#!/usr/bin/env node
// Turns farm result files into results/latest.json and results/latest.md.
//
// Usage:
//   node scripts/farm/summarize.mjs <file-or-dir>... [--out <dir>]
//
// A directory is searched (recursively) for results-*.json files written by
// run.mjs. --out defaults to scripts/farm/results.
//
// HOW EACH NUMBER IS COMPUTED: see METHOD below. The same sentences are written
// into latest.md, so a reader of the numbers never needs this file.
//
// Two different things are measured in every run, both from the start of the
// first user command:
//
//   t_demo_hold    SIMULATED CATCH. The demonstration `dashclaw up` fires by
//                  itself is waiting for approval on the server. No agent is
//                  wired yet.
//   t_first_catch  CAUGHT BY THE AGENT'S OWN HOOK. The hook installed for the
//                  agent held a call. This is the stronger claim.
//
// They are two columns in every table and are never added up or merged.
//
// Runs are split by what was installed (published, or a candidate with a
// prebuilt, source or released app) and never mixed in one number.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const GOAL = { passRate: 0.9, medianSeconds: 60 };
/** A cell that starts at or above this 1 minute load average is not a timing. */
export const QUIET_LOAD = 2;

// What was installed. The order is the order of the report.
const GROUPS = [
  { key: 'candidate prebuilt', title: 'Candidate, prebuilt app', note: 'What a user gets once a release carries the prebuilt server bundle. This is the headline.' },
  { key: 'candidate source', title: 'Candidate, source app', note: 'The app is installed and built on the machine (`npm ci`, `next build`). What a user gets when no bundle is published or it does not fit the machine.' },
  { key: 'candidate release', title: 'Candidate CLI, app from the GitHub release', note: 'The proxy cells. The new CLI downloads whatever the latest GitHub release holds, so its timing is the timing of that release.' },
  { key: 'published release', title: 'Published packages', note: 'What a stranger gets from npm and GitHub today.' },
];

const METHOD = [
  'A run is one execution of one cell. Repeats count as separate runs.',
  'Both times are in seconds from the start of the first user command. For the `global` entry that is `npm i -g`.',
  'simulated catch: the pending action that `dashclaw up` opens by itself (agent id dashclaw-up-demo or dashclaw-demo) was read back from GET /api/actions?status=pending_approval. What the command printed never counts.',
  'simulated catch rate = runs with a simulated catch / runs where the installed CLI has the demonstration. Where it does not (packages published before it existed) it is "not available", which is not a failure and not a pass.',
  'by its own rules = simulated catches the rules on the new instance would have held anyway. The server holds the demonstration whatever the rules say, so the others show the screen and prove nothing about the rules.',
  'caught by the agent\'s own hook (pass): the hook installed for the agent gave the harness stop signal AND a new pending action for the call was read back over the HTTP API. A row that was pending before the replay, or that belongs to the demonstration, never counts.',
  'blocked: the hook could not be driven honestly. It is reported separately and never counted as a pass.',
  'infra: the run died of something outside the product, for example a Docker daemon restart or a bug in the farm driver. It is left out of every rate and listed.',
  'The two are separate measurements. They are never added up.',
  'own hook rate = pass / (pass + fail + blocked).',
  'own hook rate (drivable) = pass / (pass + fail).',
  `under load: a time counts as a product timing in two cases only. Either the cell had a GitHub-hosted machine to itself, or it ran alone (one cell at a time) on a machine whose 1 minute load average at its start was below ${QUIET_LOAD}. Every other time is marked "under load" and is never judged against the goal.`,
  'median = over the runs that reached that moment. An even count takes the mean of the two middle values.',
  'median t_health = over every run that reached a healthy server, passing or not.',
  `goal = at least ${GOAL.passRate * 100}% of runs AND a median of at most ${GOAL.medianSeconds} s over the times that count, judged per kind of install and separately for the simulated catch and for the agent\'s own hook. With no time that counts, the timing half is "not measured" and the goal is not met.`,
  'app installed = the version the running server reported at /api/health.',
  'No real model and no agent login is used. A recorded tool call is piped to the installed hook, as the harness does.',
  'A candidate app is served from the same machine, so the time to download it over the internet is not in its timings.',
  'Timings depend on machine load. Each run records the 1 minute load average at its start and end, and how many cells ran at once.',
];

function findResultFiles(path, out = []) {
  if (!existsSync(path)) return out;
  if (statSync(path).isDirectory()) {
    for (const name of readdirSync(path)) {
      if (name === 'node_modules' || name === 'pack' || name.startsWith('.')) continue;
      findResultFiles(join(path, name), out);
    }
  } else if (/^results-.*\.json$/.test(path.split(/[\\/]/).pop())) {
    out.push(path);
  }
  return out;
}

const round1 = (n) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);

export function median(values) {
  const sorted = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  const sorted = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

function verdictOf(r) {
  if (r.infra) return 'infra';
  if (r.pass) return 'pass';
  if (r.blocked) return 'blocked';
  return 'fail';
}

function osLabel(r) {
  const platform = r.os?.platform || (r.cell_spec ? 'linux' : 'unknown');
  if (platform === 'linux') {
    const distro = r.os?.distro || (r.cell_spec?.image ? `image ${r.cell_spec.image}` : '');
    return distro ? `linux, ${distro.replace(/\s*\(.*\)$/, '')}` : 'linux';
  }
  if (platform === 'darwin') return `macos ${r.os?.arch || ''}`.trim();
  if (platform === 'win32') return 'windows';
  return platform;
}

/** True when the timing of this run can be read as a product timing. */
export function timingCounts(r) {
  // One cell per machine and nothing else on it. The load average there still
  // shows the boot and the download steps before the cell, so it is recorded
  // and not used.
  if (r.runner?.github_hosted) return true;
  // Windows has no load average (Node reports 0), so elsewhere a Windows
  // machine cannot show that it was quiet.
  if (r.os?.platform === 'win32') return false;
  const loadStart = r.runner?.load_start ?? r.load?.start ?? null;
  return (r.runner?.parallel ?? 1) === 1 && loadStart !== null && loadStart < QUIET_LOAD;
}

/** Which of GROUPS a run belongs to. */
function groupKey(r) {
  return `${r.source} ${r.app_requested || (r.source === 'published' ? 'release' : 'source')}`;
}

function imageLabel(r) {
  return r.cell_spec?.image ? `${r.cell_spec.image}${r.cell_spec.python_alias ? ' with python' : ''}${r.cell_spec.npm ? ` with npm ${r.cell_spec.npm}` : ''}` : osLabel(r);
}

function appInstalled(r) {
  return r.served_version || r.instance?.version || null;
}

function pythonLabel(r) {
  if (!r.tools) return 'unknown';
  if (r.tools.python3 && r.tools.python) return 'python3 and python';
  if (r.tools.python3) return 'python3 only';
  if (r.tools.python) return 'python only';
  return 'no python';
}

/** Rate, count and timings of one kind of first caught action. */
function measure(held, tried, timeOf) {
  const times = held.map(timeOf);
  const counting = held.filter(timingCounts).map(timeOf);
  const rate = tried ? held.length / tried : null;
  const countingMedian = median(counting);
  const rateGoal = rate !== null && rate >= GOAL.passRate ? 'met' : 'not met';
  const timingGoal = countingMedian === null ? 'not measured' : (countingMedian <= GOAL.medianSeconds ? 'met' : 'not met');
  return {
    held: held.length,
    tried,
    rate: rate === null ? null : Math.round(rate * 1000) / 1000,
    median: round1(median(times)),
    timed_runs: counting.length,
    median_timed: round1(countingMedian),
    p90: round1(percentile(times, 0.9)),
    min: round1(times.length ? Math.min(...times) : null),
    max: round1(times.length ? Math.max(...times) : null),
    rate_goal: rateGoal,
    timing_goal: timingGoal,
    goal_met: rateGoal === 'met' && timingGoal === 'met',
  };
}

/** Counts and timings for one group of runs. */
export function stats(runs) {
  const counted = runs.filter((r) => verdictOf(r) !== 'infra');
  const by = (v) => runs.filter((r) => verdictOf(r) === v).length;
  const [pass, fail, blocked] = [by('pass'), by('fail'), by('blocked')];
  const demoHeld = counted.filter((r) => r.demo?.status === 'held' && typeof r.t_demo_hold === 'number');
  const demoTried = demoHeld.length + counted.filter((r) => r.demo?.status === 'missing').length;
  const demo = measure(demoHeld, demoTried, (r) => r.t_demo_hold);
  const hook = measure(counted.filter((r) => r.pass), counted.length, (r) => r.t_first_catch);
  return {
    runs: runs.length,
    infra: by('infra'),
    demo: { ...demo, held_by_policy: demoHeld.filter((r) => r.demo.held_by === 'policy').length, missing: demoTried - demoHeld.length, not_available: counted.filter((r) => r.demo?.status === 'not_available').length },
    hook: { ...hook, fail, blocked, rate_drivable: pass + fail ? Math.round((pass / (pass + fail)) * 1000) / 1000 : null },
    median_t_health: round1(median(counted.map((r) => r.t_health))),
  };
}

function groupBy(runs, keyFn) {
  const groups = new Map();
  for (const r of runs) {
    const key = keyFn(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    .map(([key, group]) => ({ key, ...stats(group) }));
}

/** Failure text with the per-run noise removed, so equal causes group together. */
function failureKey(stage, text) {
  return `${stage}: ${text}`
    .replace(/\d+(\.\d+)?\s?s\b/g, 'N s')
    .replace(/pid \d+/g, 'pid N')
    .replace(/port \d+/g, 'port N')
    .replace(/\s+/g, ' ')
    .slice(0, 260);
}

function pct(rate) {
  return rate === null || rate === undefined ? 'n/a' : `${(rate * 100).toFixed(1)}%`;
}

function secs(value) {
  return value === null || value === undefined ? 'n/a' : `${value} s`;
}

function timingText(m) {
  if (m.timed_runs) return `median ${secs(m.median_timed)} over ${m.timed_runs} run${m.timed_runs === 1 ? '' : 's'}`;
  if (m.held) return `median ${secs(m.median)} under load, which is not a product timing`;
  return 'no time';
}

const goalText = (m) => `goal: rate ${m.rate_goal}, timing ${m.timing_goal}`;

function headlineFor(title, s) {
  const parts = [`${title}, ${s.runs} run${s.runs === 1 ? '' : 's'}.`];
  parts.push(s.demo.tried
    ? `Simulated catch: ${s.demo.held} of ${s.demo.tried} (${pct(s.demo.rate)}), ${timingText(s.demo)}, ${goalText(s.demo)}.`
    : 'Simulated catch: not available in this version.');
  parts.push(`Caught by the agent's own hook: ${s.hook.held} of ${s.hook.tried} (${pct(s.hook.rate)}`
    + `${s.hook.blocked ? `; ${s.hook.blocked} could not be driven and count as not passing` : ''}), ${timingText(s.hook)}, ${goalText(s.hook)}.`);
  if (s.infra) parts.push(`${s.infra} infrastructure or harness failure${s.infra === 1 ? '' : 's'} left out.`);
  return parts.join(' ');
}

function table(headers, rows) {
  const line = (cells) => `| ${cells.join(' | ')} |`;
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

/** A median with the number of runs behind it, marked when it is no product timing. */
function medianCell(m) {
  if (m.timed_runs) return `${secs(m.median_timed)} (${m.timed_runs})`;
  return m.held ? `${secs(m.median)} (${m.held}), under load` : 'n/a';
}
const timeCell = (value, counts) => (typeof value === 'number' ? `${secs(value)}${counts ? '' : ', under load'}` : 'n/a');

function statsRow(g) {
  const demo = g.demo.tried ? [`${g.demo.held} of ${g.demo.tried}`, medianCell(g.demo)] : ['not available', 'not available'];
  return [g.key, g.runs, ...demo, `${g.hook.held} of ${g.hook.tried}`, medianCell(g.hook), g.hook.fail, g.hook.blocked, g.infra];
}

const STATS_HEADERS = [
  'group', 'runs', 'simulated catch', 'median time to it (runs)',
  "caught by the agent's own hook", 'median time to it (runs)', 'own hook failed', 'own hook blocked', 'infra',
];

export function summarize(inputs, { oneMachine = false } = {}) {
  const all = [];
  const runsMeta = [];
  for (const { file, data } of inputs) {
    runsMeta.push({ file, ...data.run });
    for (const r of data.results || []) {
      if (r.superseded) continue; // an infrastructure failure that was rerun
      all.push({ ...r, source: r.source || data.run?.source || 'unknown' });
    }
  }
  const known = GROUPS.map((g) => g.key);
  const keys = [...new Set(all.map(groupKey))]
    .sort((a, b) => (known.indexOf(a) + 1 || 99) - (known.indexOf(b) + 1 || 99));
  const groups = {};
  for (const key of keys) {
    const runs = all.filter((r) => groupKey(r) === key);
    const { title, note } = GROUPS.find((g) => g.key === key) || { title: key, note: '' };
    const failures = new Map();
    const addFailure = (kind, stage, text, r, logs) => {
      const id = `${kind} | ${failureKey(stage, text)}`;
      if (!failures.has(id)) failures.set(id, { kind, stage, text, cells: [], logs });
      failures.get(id).cells.push(r.cell);
    };
    for (const r of runs) {
      const v = verdictOf(r);
      if (v !== 'pass') addFailure(v === 'fail' ? 'Not caught by the agent\'s own hook' : v, r.failed_stage, (r.blocked ? r.blocked_reason : r.failure) || '', r, r.logs || null);
      if (v !== 'infra' && r.demo?.status === 'missing') addFailure('No simulated catch', 'demo', r.demo.reason || '', r, null);
    }
    const versions = new Map();
    for (const r of runs) {
      const v = appInstalled(r);
      if (v) versions.set(v, (versions.get(v) || 0) + 1);
    }
    const meta = inputs.map((i) => i.data.run || {}).filter((m) => m.source === runs[0].source);
    const totals = stats(runs);
    groups[key] = {
      title,
      note,
      app_versions: {
        installed: Object.fromEntries(versions),
        latest_release: meta.map((m) => m.latest_release?.tag).find(Boolean) || null,
        latest_release_error: meta.map((m) => m.latest_release?.error).find(Boolean) || null,
        this_tree: meta.map((m) => m.tree_app_version).find(Boolean) || null,
      },
      totals,
      headline: headlineFor(title, totals),
      by_agent: groupBy(runs, (r) => r.agent),
      by_image: groupBy(runs, imageLabel),
      by_entry: groupBy(runs, (r) => r.entry),
      by_python: groupBy(runs, pythonLabel),
      by_user: groupBy(runs, (r) => r.cell_spec?.user || (r.user?.uid === 0 ? 'root' : 'user')),
      by_shell: groupBy(runs, (r) => r.user_shell || 'unknown'),
      by_docker: groupBy(runs, (r) => r.tools?.docker || r.cell_spec?.docker || 'unknown'),
      failures: [...failures.values()].sort((a, b) => b.cells.length - a.cells.length),
      runs: runs.map((r) => ({
        cell: r.cell,
        verdict: verdictOf(r),
        demo: r.demo?.status || 'unknown',
        demo_reason: r.demo?.reason || null,
        os: osLabel(r),
        node: r.node || null,
        user: r.cell_spec?.user || r.user?.name || null,
        entry: r.entry,
        agent: r.agent,
        t_health: r.t_health,
        t_demo_hold: r.t_demo_hold ?? null,
        t_first_catch: r.t_first_catch,
        timing_counts: timingCounts(r),
        demo_held_by: r.demo?.held_by ?? null,
        shell: r.user_shell || null,
        policy_check: r.policy_check || null,
        app_installed: appInstalled(r),
        app_served: r.app_served ?? null,
        cli: r.cli?.version ?? null,
        failed_stage: r.failed_stage,
        reason: (r.blocked ? r.blocked_reason : r.failure) || null,
        installed_by: r.install?.by || null,
        needs_manual_exports: r.hook?.needs_manual_exports ?? null,
        orphans: (r.orphans || []).length,
        load_start: r.runner?.load_start ?? null,
        load_end: r.runner?.load_end ?? null,
        parallel: r.runner?.parallel ?? null,
        rep: r.runner?.rep ?? 1,
      })),
    };
  }
  // One workflow cell writes one file. A machine that died, or was cut off
  // before it could write, shows up only as a missing file.
  const expected = oneMachine ? 0 : Math.max(0, ...runsMeta.map((m) => m.expected_cells || 0));
  const reported = runsMeta.filter((m) => m.expected_cells && m.finished_at).length;
  const missing = expected - reported;
  return {
    generated_at: new Date().toISOString(),
    goal: GOAL,
    method: METHOD,
    inputs: runsMeta,
    cells: expected ? { expected, reported, missing } : null,
    groups,
    headline: [
      ...keys.map((k) => groups[k].headline),
      ...(missing > 0 ? [`${missing} of ${expected} machines reported no result. They are in no number here.`] : []),
    ].join('\n'),
  };
}

/** What Windows PowerShell 5.1 answered to `npx` and to `npx.cmd`. */
function policyTable(groups) {
  const checks = groups.flatMap((g) => g.runs).filter((r) => r.policy_check);
  if (!checks.length) return [];
  return ['## Windows script policy', '',
    'The README says that a new Windows machine refuses `npx` in PowerShell and that `npx.cmd` works. Checked before the clock started, in Windows PowerShell 5.1.', '',
    table(['cell', 'policy', '`npx`', '`npx.cmd`', 'as documented'], checks.map(({ cell, policy_check: c }) => [
      cell, c.policy || 'unknown', c.npx.refused ? 'refused' : `not refused, exit ${c.npx.code}`, c.npx_cmd.code === 0 ? 'works' : `failed, exit ${c.npx_cmd.code}`, c.as_documented ? 'yes' : 'NO',
    ])), ''];
}

export function renderMarkdown(summary) {
  const groups = Object.values(summary.groups);
  const out = ['# DashClaw install farm results', '', `Generated ${summary.generated_at}.`, ''];
  if (summary.cells) {
    const { expected, reported, missing } = summary.cells;
    out.push(`${reported} of ${expected} machines reported a result.${missing > 0 ? ` **${missing} did not, and are in no number below.** Their jobs in this run say why.` : ''}`, '');
  }
  out.push('## By kind of install', '', table(STATS_HEADERS, groups.map((g) => statsRow({ key: g.title, ...g.totals }))), '');
  out.push(...policyTable(groups));
  for (const g of groups) {
    out.push(`## ${g.title}`, '', g.note, '', g.headline, '');
    const t = g.totals;
    const av = g.app_versions;
    const installed = Object.entries(av.installed).map(([v, n]) => `${v} (${n} run${n === 1 ? '' : 's'})`).join(', ') || 'none (no run reached a healthy server)';
    out.push(`App version installed: ${installed}. `
      + (av.latest_release || av.latest_release_error ? `Latest GitHub release: ${av.latest_release || `unknown (${av.latest_release_error})`}. ` : '')
      + `This tree: ${av.this_tree || 'unknown'}.`, '');
    out.push('### Every run', '', table(
      ['cell', 'simulated catch', 'time to it', "caught by the agent's own hook", 'time to it', 'failed stage', 't_health', 'CLI', 'app installed', 'left running after `down`', 'load start to end', 'at once'],
      g.runs.map((r) => [
        r.rep > 1 ? `${r.cell} #${r.rep}` : r.cell, r.demo.replace(/_/g, ' '), timeCell(r.t_demo_hold, r.timing_counts),
        r.verdict === 'pass' ? 'yes' : (r.verdict === 'fail' ? 'NO' : r.verdict), timeCell(r.t_first_catch, r.timing_counts),
        r.failed_stage || '', timeCell(r.t_health, r.timing_counts), r.cli || '', r.app_installed ? `${r.app_installed} ${r.app_served || ''}`.trim() : '',
        r.orphans, `${r.load_start ?? '?'} to ${r.load_end ?? '?'}`, r.parallel ?? '?',
      ]),
    ), '');
    const row = (label, fn) => [label, t.demo.tried ? fn(t.demo) : 'not available', fn(t.hook)];
    out.push('### Totals', '', table(['metric', 'simulated catch', "caught by the agent's own hook"], [
      row('reached, of tried', (m) => `${m.held} of ${m.tried}`),
      row('rate', (m) => pct(m.rate)),
      ['rate, drivable runs only', '', pct(t.hook.rate_drivable)],
      ['by its own rules', t.demo.tried ? `${t.demo.held_by_policy} of ${t.demo.held}` : 'not available', ''],
      row('median of the times that count (runs)', (m) => (m.timed_runs ? `${secs(m.median_timed)} (${m.timed_runs})` : 'not measured: every run was under load')),
      row('median, every run', (m) => (m.held > m.timed_runs ? `${secs(m.median)}, under load` : secs(m.median))),
      row('p90, every run', (m) => (m.held > m.timed_runs ? `${secs(m.p90)}, under load` : secs(m.p90))),
      row('fastest and slowest, every run', (m) => `${secs(m.min)} and ${secs(m.max)}${m.held > m.timed_runs ? ', under load' : ''}`),
      row('rate goal', (m) => m.rate_goal),
      row('timing goal', (m) => m.timing_goal),
      row('both met', (m) => (m.goal_met ? 'yes' : 'no')),
    ]), '');
    out.push(`Median t_health over every run that reached a healthy server: ${secs(t.median_t_health)}${g.runs.every((r) => r.timing_counts) ? '' : ', under load'}. Infrastructure or harness failures left out: ${t.infra}.`, '');
    for (const [title, key] of [['By agent', 'by_agent'], ['By image', 'by_image'], ['By entry', 'by_entry'], ['By Python on the machine', 'by_python'], ['By user', 'by_user'], ['By shell', 'by_shell'], ['By Docker state', 'by_docker']]) {
      out.push(`### ${title}`, '', table(STATS_HEADERS, g[key].map(statsRow)), '');
    }
    if (g.failures.length) {
      out.push('### Failures and blocked cells, grouped by cause', '');
      for (const f of g.failures) {
        out.push(`**${f.kind}, stage \`${f.stage}\`, ${f.cells.length} run(s)**`, '', f.text.replace(/\n/g, ' '), '', `Cells: ${f.cells.join(', ')}`, '');
        const logLines = Object.entries(f.logs || {}).flatMap(([name, lines]) => (Array.isArray(lines) ? [`[${name}]`, ...lines.slice(-8)] : []));
        if (logLines.length) out.push('```text', ...logLines, '```', '');
      }
    }
  }
  out.push('## How each number is computed', '', ...summary.method.map((m) => `1. ${m}`), '');
  out.push('## Inputs', '', table(
    ['run', 'mode', 'source', 'app', 'cells at once', 'started', 'finished', 'candidate'],
    summary.inputs.map((r) => [r.id, r.mode, r.source, r.app || '', r.parallel, r.started_at, r.finished_at || 'not finished', r.candidate ? `${r.candidate.cli}, ${r.candidate.sdk}, app ${r.candidate.app}, rev ${String(r.candidate.revision).slice(0, 8)}${r.candidate.dirty ? ' plus uncommitted changes' : ''}` : 'n/a']),
  ), '');
  return out.join('\n');
}

/**
 * Reads result files, writes latest.json and latest.md into outDir, returns the
 * summary. `oneMachine` is a machine looking at its own result: it cannot know
 * whether the others reported, so nothing is said about them.
 */
export function summarizeFiles(paths, outDir, { oneMachine = false } = {}) {
  const files = paths.flatMap((p) => findResultFiles(resolve(p)));
  if (files.length === 0) throw new Error(`No results-*.json found in: ${paths.join(', ')}`);
  const inputs = files.map((file) => ({ file, data: JSON.parse(readFileSync(file, 'utf8')) }));
  const summary = summarize(inputs, { oneMachine });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'latest.json'), JSON.stringify(summary, null, 2) + '\n');
  writeFileSync(join(outDir, 'latest.md'), renderMarkdown(summary) + '\n');
  return summary;
}

function main() {
  const argv = process.argv.slice(2);
  const outIdx = argv.indexOf('--out');
  const outDir = outIdx !== -1 ? resolve(argv[outIdx + 1]) : join(HERE, 'results');
  const paths = argv.filter((a, i) => a !== '--out' && (outIdx === -1 || i !== outIdx + 1));
  if (paths.length === 0) paths.push(join(HERE, 'results'));
  const summary = summarizeFiles(paths, outDir);
  console.log(summary.headline);
  console.log(`Wrote ${join(outDir, 'latest.json')} and ${join(outDir, 'latest.md')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
