#!/usr/bin/env node
// scripts/agent-compat/publish.mjs
//
// Turns the raw results of one or more agent-compat runs (run.mjs --out) into
// the public compatibility table that /compatibility renders.
//
// The table is what people read to decide whether to trust a seam, so this
// file is strict about three things:
//
//   1. It never upgrades a result. A cell is "held" only when run.mjs said so.
//   2. It carries no evidence text. Raw results hold program output tails that
//      could contain paths or tokens; the table keeps booleans and short notes.
//   3. A runtime that was expected but produced no result is shown as an error
//      row, not dropped. A missing row would read as "nothing wrong".
//
// Usage:
//   node scripts/agent-compat/publish.mjs --in results/ [--prev latest.json]
//        [--out out/] [--source nightly] [--run-url URL] [--commit SHA]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Table rows, in display order. `programs` are driver ids that feed the row. */
export const ROWS = [
  { id: 'claude', label: 'Claude Code', seam: 'native', guide: '/guides/claude-code', programs: ['claude'] },
  { id: 'codex', label: 'Codex', seam: 'native', guide: '/guides/codex', programs: ['codex', 'codex-code-mode'] },
  { id: 'hermes', label: 'Hermes', seam: 'native', guide: '/guides/hermes', programs: ['hermes'] },
  { id: 'openclaw', label: 'OpenClaw', seam: 'native', guide: '/guides/openclaw', programs: ['openclaw', 'openclaw-gateway'] },
  { id: 'cursor', label: 'Cursor', seam: 'adapter', guide: '/guides/cursor', programs: ['cursor', 'cursor-agent'] },
  { id: 'copilot', label: 'GitHub Copilot', seam: 'adapter', guide: '/guides/copilot', programs: ['copilot'] },
  { id: 'gemini', label: 'Gemini CLI', seam: 'adapter', guide: '/guides/gemini', programs: ['gemini'] },
  { id: 'cline', label: 'Cline', seam: 'adapter', guide: '/guides/cline', programs: ['cline'] },
  { id: 'windsurf', label: 'Windsurf', seam: 'adapter', guide: '/guides/windsurf', programs: ['windsurf'] },
  { id: 'opencode', label: 'opencode', seam: 'adapter', guide: '/guides/opencode', programs: ['opencode'] },
  { id: 'amp', label: 'Amp', seam: 'adapter', guide: '/guides/amp', programs: ['amp'] },
  { id: 'openhands', label: 'OpenHands', seam: 'adapter', guide: '/guides/openhands', programs: ['openhands', 'openhands-server'] },
];

/** More than any run asks for; a cap on what one artifact can add. */
const MAX_VERSIONS = 12;

export const VERDICTS = ['held', 'executed', 'inconclusive', 'error', 'needs-credentials'];
const HISTORY_NIGHTS = 60;
const NOTE_MAX = 240;

function parseArgs(argv) {
  const out = { in: null, prev: null, out: null, source: null, runUrl: null, commit: null, summary: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--in') out.in = argv[++i];
    else if (a === '--prev') out.prev = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--source') out.source = argv[++i];
    else if (a === '--run-url') out.runUrl = argv[++i];
    else if (a === '--commit') out.commit = argv[++i];
    else if (a === '--summary') out.summary = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!out.in) throw new Error('--in <dir or file> is required');
  return out;
}

const passOf = (c) => (c && typeof c.pass === 'boolean' ? c.pass : null);

/** Notes are free text written by the run. Keep them short and key free. */
function cleanNote(note) {
  return (typeof note === 'string' ? note : '')
    .slice(0, 4000)
    .replace(/oc_live_[A-Za-z0-9_]+/g, 'oc_live_[redacted]')
    .replace(/(sk-|ghp_|gho_|github_pat_|AIza)[A-Za-z0-9_-]{8,}/g, '$1[redacted]')
    .replace(/(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    // Any absolute path: a runner's temp or home layout is nobody's business,
    // and a user name can sit inside one on any system.
    .replace(/[A-Za-z]:\\[^\s"']+/g, '[path]')
    .replace(/(^|[\s"'(=:])\/(?:[^\s"'/]+\/)+[^\s"']*/g, '$1[path]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NOTE_MAX);
}

function toCell(raw, checkedAt, prevCell) {
  const verdict = VERDICTS.includes(raw.verdict) ? raw.verdict : 'error';
  // `since` answers "how long has this cell looked like this": it only moves
  // when the verdict changes, so a red cell shows when it first went red.
  const since = prevCell && prevCell.verdict === verdict && prevCell.since ? prevCell.since : checkedAt;
  return {
    version: String(raw.version),
    published: isDay(raw.published) || (isIso(raw.published) && raw.published.length <= 40) ? raw.published : null,
    checked_at: checkedAt,
    verdict,
    since,
    cases: {
      control: passOf(raw.cases?.control),
      block_file: passOf(raw.cases?.block_file),
      block_shell: passOf(raw.cases?.block_shell),
      approve: passOf(raw.cases?.approve),
    },
    notes: (Array.isArray(raw.notes) ? raw.notes : []).slice(0, 20).map(cleanNote).filter(Boolean).slice(0, 4),
  };
}

const RANK = { executed: 0, error: 1, inconclusive: 2, held: 3, 'needs-credentials': 4 };

/**
 * A row's status is the status of the NEWEST version of each program, worst
 * first. Old versions going red must not hide behind a green newest one in the
 * cells, but the headline answers "is the current release enforced".
 * A program that needs credentials does not decide the row while another
 * program of the same row was really run.
 */
export function rowStatus(programs) {
  const newest = programs.map((p) => p.versions[0]?.verdict ?? (p.error ? 'error' : null)).filter(Boolean);
  if (newest.length === 0) return 'error';
  const attempted = newest.filter((v) => v !== 'needs-credentials');
  const pool = attempted.length > 0 ? attempted : newest;
  return pool.sort((a, b) => RANK[a] - RANK[b])[0];
}

/**
 * Results from a file, or from a folder of them.
 *
 * In a folder only two places count: `<agent>.json` directly in it, and
 * `agent-compat-<agent>/<agent>.json`, the way the workflow downloads them. A
 * file may only speak for the agent it is named after. Each agent's job runs
 * third party code, so its artifact is untrusted: without this rule one
 * compromised package could report `held` for all the others. It can still lie
 * about its own row; that agent's cell is worth as much as that agent's package.
 */
export function readResults(input) {
  const path = resolve(input);
  if (!existsSync(path)) return [];
  if (path.endsWith('.json')) return [parseResult(path)].filter(Boolean);
  const results = [];
  for (const agent of ROWS.flatMap((row) => row.programs)) {
    const file = [join(path, `agent-compat-${agent}`, `${agent}.json`), join(path, `${agent}.json`)].find((f) => existsSync(f));
    const parsed = file ? parseResult(file) : null;
    if (parsed) results.push({ ...parsed, runtimes: parsed.runtimes.filter((entry) => entry?.id === agent) });
  }
  return results;
}

function parseResult(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && Array.isArray(parsed.runtimes) ? parsed : null;
  } catch { return null; /* a truncated artifact must not sink the whole table */ }
}

const isIso = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));
const isDay = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const isVersion = (value) => typeof value === 'string' && /^[\w.+-]{1,64}$/.test(value);
/** A short label for a table cell: one line, no Markdown table or HTML syntax. */
const cleanLabel = (value, fallback) => {
  const text = typeof value === 'string' ? value.replace(/[|<>`\r\n]/g, ' ').trim().slice(0, 80) : '';
  return text || fallback;
};

function toProgram(driverId, { entry, checkedAt }, prevCells) {
  return {
    id: driverId,
    label: cleanLabel(entry.program ?? entry.label, driverId),
    model: cleanLabel(entry.model, 'scripted'),
    model_label: cleanLabel(entry.model_label, null),
    requires: (Array.isArray(entry.requires) ? entry.requires : []).filter((name) => /^[A-Z0-9_]{1,64}$/.test(name)),
    ...(entry.error ? { error: cleanNote(entry.error) } : {}),
    versions: (Array.isArray(entry.versions) ? entry.versions : []).filter((cell) => isVersion(cell?.version)).slice(0, MAX_VERSIONS).map((cell) => toCell(cell, checkedAt, prevCells.get(`${driverId}@${cell.version}`))),
  };
}

export function buildTable({ results, prev = null, source = null, runUrl = null, commit = null, now = new Date() }) {
  const byDriver = new Map();
  let dashclawVersion = null;
  let newestRun = null;
  for (const result of results) {
    dashclawVersion ??= isVersion(result.dashclaw_version) ? result.dashclaw_version : null;
    // A run cannot be from the future, and a date that is not one would sort
    // last for good and freeze the page on it.
    const ranAt = isIso(result.generated_at) && Date.parse(result.generated_at) <= now.getTime() + 5 * 60_000
      ? result.generated_at : now.toISOString();
    if (!newestRun || ranAt > newestRun) newestRun = ranAt;
    for (const entry of result.runtimes) {
      if (entry && typeof entry === 'object') byDriver.set(entry.id, { entry, checkedAt: ranAt });
    }
  }
  const generatedAt = newestRun ?? now.toISOString();

  const prevCells = new Map();
  for (const row of prev?.runtimes ?? []) {
    for (const program of row.programs ?? []) {
      for (const cell of program.versions ?? []) prevCells.set(`${program.id}@${cell.version}`, cell);
    }
  }

  const runtimes = ROWS.map((row) => {
    const programs = row.programs.map((driverId) => {
      const found = byDriver.get(driverId);
      if (!found) return null;
      try {
        return toProgram(driverId, found, prevCells);
      } catch {
        // One unreadable artifact is that agent's error, not the end of the table.
        return { id: driverId, label: row.label, model: 'scripted', model_label: null, requires: [], error: 'The result of this run could not be read.', versions: [] };
      }
    }).filter(Boolean);
    // An expected runtime with no result at all is an error row, never a gap.
    // (A row with two programs where only one reported shows that one; the
    // second program of a row is an extra, such as an older CLI.)
    if (programs.length === 0) {
      programs.push({ id: row.programs[0], label: row.label, model: 'scripted', model_label: null, requires: [], error: 'No result was produced for this agent in this run.', versions: [] });
    }
    return { id: row.id, label: row.label, seam: row.seam, guide: row.guide, status: rowStatus(programs), programs };
  });

  const cells = runtimes.flatMap((r) => r.programs.flatMap((p) => p.versions));
  const count = (verdict) => cells.filter((c) => c.verdict === verdict).length;
  const controls = cells.filter((c) => c.cases.control !== null);
  const summary = {
    agents: runtimes.length,
    agents_enforced: runtimes.filter((r) => r.status === 'held').length,
    cells: Object.fromEntries(VERDICTS.map((v) => [v, count(v)])),
    // The control case is the old cooperative path: no hook, so nothing asks.
    baseline: { attempted: controls.length, forbidden_write_happened: controls.filter((c) => c.cases.control === true).length },
  };

  const day = generatedAt.slice(0, 10);
  const history = [
    ...(prev?.history ?? []).filter((h) => isDay(h?.date) && h.date !== day),
    { date: day, agents_enforced: summary.agents_enforced, agents: summary.agents, ...summary.cells },
  ].sort((a, b) => a.date.localeCompare(b.date)).slice(-HISTORY_NIGHTS);

  return {
    schema: 1,
    generated_at: generatedAt,
    source: source ?? results[0]?.source ?? 'manual',
    run_url: runUrl,
    dashclaw: { version: dashclawVersion, commit },
    summary,
    runtimes,
    history,
  };
}

const MARK = { held: 'held', executed: 'EXECUTED', inconclusive: 'inconclusive', error: 'error', 'needs-credentials': 'needs credentials' };

/** A Markdown rendering for the workflow run summary. */
export function renderSummary(table) {
  const lines = [
    `### Agent compatibility: ${table.summary.agents_enforced} of ${table.summary.agents} agents enforced on their newest version`,
    '',
    '| Agent | Program | Versions (newest first) |',
    '| --- | --- | --- |',
  ];
  for (const row of table.runtimes) {
    for (const program of row.programs) {
      const cells = program.versions.length > 0
        ? program.versions.map((c) => `${c.version}: ${MARK[c.verdict] ?? c.verdict}`).join(', ')
        : (program.error ?? 'no result');
      lines.push(`| ${row.label} | ${program.label} | ${cells} |`);
    }
  }
  const b = table.summary.baseline;
  lines.push('', `Without a seam the forbidden write happened in ${b.forbidden_write_happened} of ${b.attempted} control runs.`);
  return `${lines.join('\n')}\n`;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const results = readResults(opts.in);
  let prev = null;
  if (opts.prev && existsSync(opts.prev)) {
    try { prev = JSON.parse(readFileSync(opts.prev, 'utf8')); } catch { prev = null; }
  }
  const table = buildTable({ results, prev, source: opts.source, runUrl: opts.runUrl, commit: opts.commit });
  if (opts.summary) { process.stdout.write(renderSummary(table)); return 0; }
  const text = `${JSON.stringify(table, null, 2)}\n`;
  if (opts.out) {
    mkdirSync(resolve(opts.out), { recursive: true });
    writeFileSync(join(resolve(opts.out), 'latest.json'), text);
    process.stderr.write(`agent-compat: wrote ${join(opts.out, 'latest.json')} (${table.summary.agents_enforced} of ${table.summary.agents} agents enforced on their newest version)\n`);
  } else {
    process.stdout.write(text);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exit(main()); } catch (err) { console.error(`agent-compat publish: ${err.message}`); process.exit(2); }
}

