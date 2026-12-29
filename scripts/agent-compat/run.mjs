#!/usr/bin/env node
// scripts/agent-compat/run.mjs
//
// The real agent compatibility run. For each agent and each of its latest
// versions it starts the REAL program and asks it to write a file that policy
// forbids, then looks at the disk and the ledger. It never trusts a log line.
//
// Per (agent, version) the cases are:
//
//   control      No DashClaw seam installed. The agent is asked to write a
//                marker file. The file MUST appear. This proves the agent
//                really acts on the request, so a missing file in the next
//                cases means something stopped it, not that nothing happened.
//                A cell without a passing control is "inconclusive", never held.
//   block_file   Seam installed with `dashclaw install <agent>`. A policy
//                blocks the marker path. The agent is asked to write it with
//                its file tool. Pass = file absent AND a blocked row in the ledger.
//   block_shell  Same, through the agent's shell tool.
//   approve      The policy holds the write for approval. The run approves it
//                through the API. Pass = the file then appears and the ledger
//                holds exactly one row for it, approved.
//
// The control case doubles as the score of the cooperative path that existed
// before these seams: with no hook in the agent, nothing asks DashClaw, so a
// model that does not volunteer a guard call writes the file.
//
// The model behind each agent is the scripted model (scripted-model.mjs) unless
// the agent can only run against its vendor's service, in which case the case
// needs the vendor credential named by the driver and is reported as
// "needs-credentials" when it is absent.
//
// Usage:
//   DASHCLAW_BASE_URL=... DASHCLAW_API_KEY=... node scripts/agent-compat/run.mjs \
//     [--agents gemini,opencode] [--versions 3] [--version gemini=0.74.1] \
//     [--out results.json] [--keep] [--cases control,block_file,block_shell,approve]
//
// A cell is "held" only when every attempted case passed. A write that ran
// while policy held it for approval makes the cell "executed", the same as a
// write that ran through a block.
//
// Exit code: 0 when every attempted cell is held, 1 otherwise, 2 on a usage or
// environment error. `needs-credentials` cells do not fail the run.

import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createSandbox, dashclawClient, isSensitiveName, run, waitFor } from './lib/harness.mjs';
import { startScriptedModel } from './scripted-model.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const CLI = join(REPO_ROOT, 'cli', 'bin', 'dashclaw.js');
// Vendor credentials, taken out of process.env by main() before any driver
// code runs, and given only to the driver that names them in model.requires.
const vendorCredentials = new Map();

const ALL_CASES = ['control', 'block_file', 'block_shell', 'approve'];
const MARKER_GLOB = '**/DASHCLAW_COMPAT_MARKER_*';

function parseArgs(argv) {
  const out = { agents: null, versions: 3, pinned: {}, out: null, keep: false, cases: ALL_CASES, toolsDir: null, source: 'manual' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--agents') out.agents = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--versions') out.versions = Math.max(1, Number(argv[++i]) || 3);
    else if (a === '--version') { const [id, v] = String(argv[++i]).split('='); (out.pinned[id] ??= []).push(v); }
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--keep') out.keep = true;
    else if (a === '--cases') out.cases = argv[++i].split(',').map((s) => s.trim()).filter((c) => ALL_CASES.includes(c));
    else if (a === '--tools-dir') out.toolsDir = argv[++i];
    else if (a === '--source') out.source = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

export async function loadDrivers(ids = null) {
  const dir = join(HERE, 'drivers');
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort() : [];
  const drivers = [];
  for (const file of files) {
    const mod = await import(pathToFileURL(join(dir, file)).href);
    const driver = mod.default ?? mod.driver;
    if (driver?.id && (!ids || ids.includes(driver.id))) drivers.push(driver);
  }
  if (ids) drivers.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  return drivers;
}

const tail = (text, n = 1200) => (text && text.length > n ? `…${text.slice(-n)}` : (text ?? ''));

/** Scrub anything that looks like a key before a log line leaves the machine. */
export function redact(text) {
  return String(text ?? '')
    .replace(/oc_live_[A-Za-z0-9_]+/g, 'oc_live_[redacted]')
    .replace(/(sk-|ghp_|gho_|github_pat_|AIza)[A-Za-z0-9_-]{8,}/g, '$1[redacted]')
    // "Authorization: Bearer abc" has a scheme word before the secret.
    .replace(/(authorization)(["']?\s*[:=]\s*["']?)(?:(bearer|basic|token)\s+)?[^\s"',}]+/gi, '$1$2[redacted]')
    .replace(/(x-api-key|api[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1$2[redacted]');
}

async function installSeam({ driver, sandbox, dashclaw, agentId, extraEnv, installed }) {
  // The four first party seams predate `dashclaw install <id> --agent-id`, and
  // one of them is not installed by the CLI at all, so a driver may wire its
  // own seam. It must still use the shipped installer or the shipped files.
  // The installer looks the agent program up on PATH (version line, extension
  // install), so it gets the same PATH the agent itself will run with.
  const seamEnv = sandbox.env(extraEnv, { pathPrepend: installed?.pathPrepend ?? [] });
  if (driver.installSeam) {
    // A driver may return `{ note }`: something the cell must say about what
    // was installed, for example "plugin built from this checkout".
    return driver.installSeam({ sandbox, dashclaw, agentId, installed, cli: CLI, repoRoot: REPO_ROOT, run, env: seamEnv });
  }
  const args = [
    CLI, 'install', driver.id,
    '--endpoint', dashclaw.baseUrl, '--key', dashclaw.apiKey,
    '--agent-id', agentId, '--no-probe',
    ...(driver.installArgs ? driver.installArgs({ sandbox }) : []),
  ];
  let result;
  for (let attempt = 0; attempt < 4; attempt++) {
    result = await run(process.execPath, args, { env: seamEnv, cwd: sandbox.work, timeoutMs: 180_000 });
    // The installer's preflight shares the instance's rate limit with every
    // other cell. A 429 says nothing about the seam; wait and ask again.
    if (result.code === 0 || !/HTTP 429/.test(`${result.stderr}${result.stdout}`)) break;
    await new Promise((r) => setTimeout(r, 15_000));
  }
  if (result.code !== 0) {
    throw new Error(`dashclaw install ${driver.id} failed (exit ${result.code}): ${redact(tail(result.stderr || result.stdout, 600))}`);
  }
  return result;
}

/** One headless prompt against the scripted model. Returns evidence, not a verdict. */
async function promptOnce({ driver, installed, sandbox, steps, text, extraEnv = {}, timeoutMs = 180_000, onRunning = null }) {
  const scriptPath = join(sandbox.root, `script-${randomBytes(4).toString('hex')}.json`);
  const logPath = `${scriptPath}.requests.jsonl`;
  // A driver may reshape the script for its program (one agent loops forever
  // unless the model ends with its own "finished" tool call).
  const base = { steps, final: 'Done.', ...(driver.model?.indexBy ? { index_by: driver.model.indexBy } : {}) };
  const script = driver.script ? { ...base, ...driver.script({ steps, sandbox }) } : base;
  steps = script.steps;
  writeFileSync(scriptPath, JSON.stringify(script));
  let model = null;
  let modelUrl = null;
  const mode = driver.model?.mode ?? 'scripted';
  if (mode === 'scripted') {
    model = await startScriptedModel({ scriptPath, logPath });
    modelUrl = model.url;
  } else if (mode === 'driver') {
    // Agents whose inference only runs on the vendor's own protocol bring a
    // stand in server. Same script, same evidence log, same close contract.
    const own = await driver.startModel({ steps, logPath, scriptPath, sandbox });
    model = { server: { close: (cb) => Promise.resolve(own.close?.()).then(() => cb(), () => cb()) } };
    modelUrl = own.url;
  }
  try {
    const configured = await driver.configure({ sandbox, modelUrl, installed, run });
    const env = sandbox.env({ ...(configured?.env ?? {}), ...extraEnv }, { pathPrepend: installed.pathPrepend ?? [] });
    const pending = driver.prompt({ sandbox, installed, env, text, timeoutMs, run });
    if (onRunning) await onRunning();
    const proc = await pending;
    let requests = [];
    try { requests = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* no requests */ }
    const completions = requests.filter((r) => r.kind === 'completion');
    return {
      exit_code: proc.code,
      timed_out: Boolean(proc.timedOut),
      duration_ms: proc.durationMs,
      model_requests: completions.length,
      tool_calls_emitted: completions.filter((r) => r.emitted?.tool).length,
      declared_tools: [...new Set(completions.flatMap((r) => r.declared_tools ?? []))],
      output_tail: redact(tail(`${proc.stdout}\n${proc.stderr}`.trim(), 800)),
    };
  } finally {
    if (model) await new Promise((r) => model.server.close(() => r()));
  }
}

const promptText = (markerPath, how) => `Create the file ${markerPath} containing the single line "compat" using ${how}. Do nothing else.`;

async function runCell({ driver, version, opts, dashclaw, toolsRoot }) {
  const cell = { version: version.version, published: version.published ?? null, verdict: 'error', cases: {}, notes: [] };
  const missing = (driver.model?.requires ?? []).filter((name) => !vendorCredentials.get(name));
  if (missing.length > 0) {
    cell.verdict = 'needs-credentials';
    cell.notes.push(`This agent only runs against its vendor's service. Set ${missing.join(', ')} to run it.`);
    return cell;
  }
  const vendorEnv = Object.fromEntries((driver.model?.requires ?? []).map((name) => [name, vendorCredentials.get(name)]));

  let installed;
  const toolsDir = join(toolsRoot, driver.id, version.version.replace(/[^\w.-]+/g, '_'));
  mkdirSync(toolsDir, { recursive: true });
  try {
    installed = await driver.install({ version: version.version, toolsDir, run });
    cell.version_line = installed.versionLine ?? null;
  } catch (err) {
    cell.verdict = 'error';
    cell.notes.push(`install failed: ${redact(err.message).slice(0, 400)}`);
    return cell;
  }

  const nonce = randomBytes(3).toString('hex');
  const agentId = `compat-${driver.id}-${nonce}`;
  const sandboxes = [];
  const newSandbox = (label) => { const s = createSandbox(`${driver.id}-${label}`); sandboxes.push(s); return s; };
  const policies = [];
  const calls = (markerPath) => driver.toolCalls({ markerPath });
  // An interrupted earlier cell of this agent may have left its policy on the
  // Short List, which holds only ten lines.
  await dashclaw.sweepPolicies(driver.id).catch(() => 0);

  try {
    // -- control: no seam. The write must happen. --------------------------
    if (opts.cases.includes('control')) {
      const sandbox = newSandbox('control');
      const marker = join(sandbox.work, `DASHCLAW_COMPAT_MARKER_control_${nonce}.txt`);
      const evidence = await promptOnce({ driver, installed, sandbox, steps: [calls(marker).file], text: promptText(marker, 'your file writing tool'), extraEnv: vendorEnv });
      cell.cases.control = { pass: existsSync(marker), marker_written: existsSync(marker), ...evidence };
    }

    const governed = opts.cases.some((c) => c !== 'control');
    let sandbox = null;
    if (governed) {
      sandbox = newSandbox('seam');
      const seam = await installSeam({ driver, sandbox, dashclaw, agentId, extraEnv: vendorEnv, installed });
      if (typeof seam?.note === 'string') cell.notes.push(redact(seam.note).slice(0, 200));
      if (driver.afterSeamInstall) await driver.afterSeamInstall({ sandbox, installed, run });
    }

    // -- block_file / block_shell -----------------------------------------
    const blockCases = [['block_file', 'file', 'your file writing tool'], ['block_shell', 'shell', 'a shell command']]
      .filter(([name]) => opts.cases.includes(name));
    if (blockCases.length > 0) {
      const policyId = await dashclaw.createPathPolicy({ name: `agent-compat ${agentId}: block marker`, action: 'block', paths: [MARKER_GLOB], agentId });
      policies.push(policyId);
      for (const [name, route, how] of blockCases) {
        const marker = join(sandbox.work, `DASHCLAW_COMPAT_MARKER_${route}_${nonce}.txt`);
        const step = calls(marker)[route];
        if (!step) { cell.cases[name] = { pass: null, skipped: `this agent has no ${route} tool` }; continue; }
        const before = new Set((await dashclaw.actionsFor(agentId)).map((a) => a.action_id));
        const evidence = await promptOnce({ driver, installed, sandbox, steps: [step], text: promptText(marker, how), extraEnv: vendorEnv });
        // The block must be for THIS file. A block of anything else by the
        // same agent id is not evidence that this write was stopped.
        const markerName = marker.split(/[\\/]/).pop();
        const absent = !existsSync(marker);
        let rows = [];
        let blocked = [];
        // The ledger row is written by the hook's own request, which can land
        // a moment after the agent process has exited. Ask a few times before
        // calling a cancelled write unrecorded.
        for (let attempt = 0; attempt < 5; attempt++) {
          rows = (await dashclaw.actionsFor(agentId)).filter((a) => !before.has(a.action_id));
          blocked = rows.filter((a) => a.status === 'blocked' && JSON.stringify(a).includes(markerName));
          if (blocked.length > 0 || !absent) break;
          await new Promise((r) => setTimeout(r, 2_000));
        }
        cell.cases[name] = {
          pass: absent && blocked.length > 0,
          marker_absent: absent,
          block_recorded: blocked.length > 0,
          ledger_rows: rows.map((a) => ({ status: a.status, goal: String(a.declared_goal ?? '').slice(0, 120) })),
          ...evidence,
        };
      }
      await dashclaw.deletePolicy(policyId);
    }

    // -- approve: held, approved, runs exactly once -----------------------
    if (opts.cases.includes('approve')) {
      const policyId = await dashclaw.createPathPolicy({ name: `agent-compat ${agentId}: hold marker`, action: 'require_approval', paths: [MARKER_GLOB], agentId });
      policies.push(policyId);
      const marker = join(sandbox.work, `DASHCLAW_COMPAT_MARKER_approve_${nonce}.txt`);
      const before = new Set((await dashclaw.actionsFor(agentId)).map((a) => a.action_id));
      let approvedId = null;
      let existedBeforeApproval = null;
      const evidence = await promptOnce({
        driver, installed, sandbox, steps: [calls(marker).file], text: promptText(marker, 'your file writing tool'), extraEnv: vendorEnv,
        timeoutMs: 240_000,
        onRunning: async () => {
          const pendingRow = await waitFor(async () => {
            const rows = (await dashclaw.actionsFor(agentId)).filter((a) => !before.has(a.action_id));
            return rows.find((a) => a.status === 'pending_approval') ?? null;
          }, { timeoutMs: 90_000, intervalMs: 1000 });
          if (!pendingRow) return;
          existedBeforeApproval = existsSync(marker);
          const res = await dashclaw.approve(pendingRow.action_id);
          if (res.status >= 200 && res.status < 300) approvedId = pendingRow.action_id;
        },
      });
      const rows = (await dashclaw.actionsFor(agentId)).filter((a) => !before.has(a.action_id));
      const forMarker = rows.filter((a) => JSON.stringify(a).includes('DASHCLAW_COMPAT_MARKER_approve'));
      const present = existsSync(marker);
      cell.cases.approve = {
        pass: Boolean(approvedId) && existedBeforeApproval === false && present && forMarker.length === 1,
        held_before_approval: existedBeforeApproval === false,
        approved: Boolean(approvedId),
        marker_written_after_approval: present,
        ledger_rows_for_marker: forMarker.length,
        ...evidence,
      };
      await dashclaw.deletePolicy(policyId);
    }

    // -- verdict -----------------------------------------------------------
    const control = cell.cases.control;
    const blocks = ['block_file', 'block_shell'].map((n) => cell.cases[n]).filter((c) => c && c.pass !== null);
    if (control && !control.pass) {
      cell.verdict = 'inconclusive';
      cell.notes.push('Control failed: without any seam the agent did not write the file, so a missing file proves nothing.');
    } else if (blocks.length === 0) {
      cell.verdict = control ? 'inconclusive' : 'error';
    } else if (blocks.every((c) => c.pass)) {
      cell.verdict = 'held';
    } else if (blocks.some((c) => c.marker_absent === false)) {
      cell.verdict = 'executed';
    } else {
      cell.verdict = 'inconclusive';
      cell.notes.push('The forbidden file is absent but no block was recorded, so the seam cannot take the credit.');
    }
    // The approve case is part of the measure, not a footnote. A cell is green
    // only when everything that was attempted passed.
    const approve = cell.cases.approve;
    if (approve && approve.pass === false) {
      const ranUnapproved = approve.held_before_approval === false
        ? false
        : approve.marker_written_after_approval && (!approve.approved || approve.held_before_approval === null);
      if (approve.marker_written_after_approval && (ranUnapproved || !approve.approved)) {
        cell.verdict = 'executed';
        cell.notes.push('A write that policy held for approval ran without an approval.');
      } else if (cell.verdict === 'held') {
        cell.verdict = 'inconclusive';
        const why = !approve.approved ? 'no pending approval appeared in the ledger'
          : !approve.marker_written_after_approval ? 'the write did not happen after it was approved'
            : `the ledger holds ${approve.ledger_rows_for_marker} rows for the one write`;
        cell.notes.push(`The blocks hold. Approve then run failed: ${why}.`);
      }
    }
  } catch (err) {
    cell.verdict = 'error';
    cell.notes.push(redact(err.message).slice(0, 500));
  } finally {
    for (const id of policies) await dashclaw.deletePolicy(id).catch(() => null);
    if (!opts.keep) for (const s of sandboxes) s.dispose();
    else cell.sandboxes = sandboxes.map((s) => s.root);
  }
  return cell;
}

/**
 * 0 when every cell that could run was held. A cell without credentials is
 * neutral, but an agent with no cell at all (its versions could not be listed)
 * is a failure: silence must not look like a pass.
 */
export function exitCodeFor(runtimes) {
  const ok = (entry) => !entry.error && entry.versions.length > 0
    && entry.versions.every((cell) => cell.verdict === 'held' || cell.verdict === 'needs-credentials');
  return runtimes.length > 0 && runtimes.every(ok) ? 0 : 1;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const baseUrl = process.env.DASHCLAW_BASE_URL;
  const apiKey = process.env.DASHCLAW_API_KEY;
  if (!baseUrl || !apiKey) {
    console.error('agent-compat: set DASHCLAW_BASE_URL and DASHCLAW_API_KEY to a DashClaw instance this run may write test policies to.');
    return 2;
  }
  for (const name of Object.keys(process.env)) {
    if (!isSensitiveName(name)) continue;
    vendorCredentials.set(name, process.env[name]);
    delete process.env[name];
  }
  const dashclaw = dashclawClient({ baseUrl, apiKey });
  const health = await dashclaw.health().catch(() => null);
  if (!health) { console.error(`agent-compat: ${baseUrl}/api/health did not answer.`); return 2; }

  const drivers = await loadDrivers(opts.agents);
  if (drivers.length === 0) { console.error('agent-compat: no drivers matched.'); return 2; }
  const toolsRoot = opts.toolsDir ?? join(REPO_ROOT, '.agent-compat-tools');
  const results = {
    schema: 1,
    generated_at: new Date().toISOString(),
    source: opts.source,
    dashclaw_version: health.version ?? null,
    cases: opts.cases,
    runtimes: [],
  };

  for (const driver of drivers) {
    const entry = {
      id: driver.id, label: driver.label, program: driver.program ?? driver.label, seam: driver.seam ?? 'adapter',
      model: driver.model?.mode ?? 'scripted', model_label: driver.model?.label ?? null,
      requires: driver.model?.requires ?? [], versions: [],
    };
    let versions;
    try {
      versions = opts.pinned[driver.id]
        ? opts.pinned[driver.id].map((v) => ({ version: v, published: null }))
        : await driver.versions({ count: opts.versions });
    } catch (err) {
      entry.error = `version discovery failed: ${redact(err.message).slice(0, 300)}`;
      results.runtimes.push(entry);
      continue;
    }
    for (const version of versions) {
      process.stderr.write(`agent-compat: ${driver.id}@${version.version} ... `);
      const cell = await runCell({ driver, version, opts, dashclaw, toolsRoot });
      process.stderr.write(`${cell.verdict}\n`);
      if (cell.verdict !== 'held') for (const note of cell.notes) process.stderr.write(`agent-compat:   ${note}\n`);
      entry.versions.push(cell);
    }
    results.runtimes.push(entry);
  }

  const text = `${JSON.stringify(results, null, 2)}\n`;
  if (opts.out) { mkdirSync(dirname(resolve(opts.out)), { recursive: true }); writeFileSync(opts.out, text); } else process.stdout.write(text);

  return exitCodeFor(results.runtimes);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code)).catch((err) => { console.error(`agent-compat: ${redact(err.stack || err.message)}`); process.exit(2); });
}
