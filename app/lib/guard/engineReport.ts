/**
 * Server side entry to the effect engine (app/lib/engine).
 *
 * One place turns what a caller attached to a guard request into a ToolCall,
 * runs the engine once per evaluation, and hands the same Report to every
 * consumer: the evidence classifier, containment eligibility, the guard
 * response, the stored decision and the approval card. The engine is
 * authoritative here and can only raise a decision, because its result enters
 * the pipeline as evidence (max fold in risk.ts, flags in the policy layer).
 *
 * Server only. The engine carries its knowledge tables with it, so this module
 * must never be imported from a client component or from the edge middleware.
 * Those callers render the stored EngineCard instead.
 */

import { analyze } from '../engine';
import { forcePushedBranches as pushedBranches, writesSecretFile } from '../engine/catastrophe';
import { unreadableReport } from '../engine/verdict';
import type { Ctx, Report, ToolCall } from '../engine/types';
import { type MergedReport, raiseWithClient, readClientReport } from './clientReport';
import type { DescribeInput } from '../plain-language';
import { asEngineCard, asEngineReading, type EngineCard, type EngineReading } from '../plain-language/engine';

/** Wire shape of the optional `tool_call` payload (validated in app/lib/validate.js). */
export interface ToolCallInput {
  tool: string;
  input: Record<string, unknown>;
  cwd?: string;
  home?: string;
  shell?: 'posix' | 'powershell' | 'cmd';
  branch?: string;
}

/** The fields of a guard context the engine reads. */
export interface EngineSource {
  act?: unknown;
  tool_call?: unknown;
  tool?: unknown;
  declared_goal?: unknown;
  intel?: unknown;
  [field: string]: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

const SHELL_GOAL_RE = /^(Bash|PowerShell): ([\s\S]+)$/;
/** Tools whose input names one file they write. */
const FILE_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const SHELLS: ReadonlySet<string> = new Set(['posix', 'powershell', 'cmd']);
const READ_METHODS: ReadonlySet<string> = new Set(['', 'GET', 'HEAD', 'OPTIONS']);

/** One definition for the server, the hook, the CLI and the page. */
export { catastropheOf, type Catastrophe } from '../engine/catastrophe';

/**
 * What the server answers when the engine itself fails. Nothing was read then, so
 * nobody can rule out a catastrophe: the report carries `protected_target`, and
 * the default pack holds the call too.
 */
const ENGINE_FAILED: Report = unreadableReport();

/** Branches a call force pushes in any spelling, null when it names none. */
export function forcePushedBranches(report: Report | null): Array<string | null> {
  return pushedBranches(report?.effects ?? []).map((branch) => branch || null);
}

/** Does the call write a secret file, from any tool, shell or language? */
export function writesSecret(report: Report | null): boolean {
  return (report?.effects ?? []).some(writesSecretFile);
}

function run(call: ToolCall, ctx: Ctx): Report {
  try {
    return analyze(call, ctx);
  } catch (err) {
    console.error('[Guard] effect engine failed, holding the action:', (err as Error)?.message);
    return ENGINE_FAILED;
  }
}

const isWorse = (a: Report, b: Report): boolean => a.level > b.level || (a.level === b.level && a.risk > b.risk);
const union = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])].sort();

/**
 * Rules of two reports, in the engine's own order: the ones that hold a call (H)
 * first, then the notes (G, N), each group sorted. Readers show the first one.
 */
function mergeRules(a: string[], b: string[]): string[] {
  const all = union(a, b);
  const holds = (rule: string) => rule.startsWith('H');
  return [...all.filter(holds), ...all.filter((rule) => !holds(rule))];
}

/**
 * The worse of two reports. Flags and rules of both are kept: the policy layer
 * keys on them, and a flag seen in either reading must reach it.
 */
function worseOf(a: Report, b: Report): Report {
  const worst = isWorse(b, a) ? b : a;
  const flags = union(a.flags, b.flags);
  return {
    ...worst,
    effects: [...a.effects, ...b.effects],
    rules: mergeRules(a.rules, b.rules),
    flags: worst.verdict === 'hold' ? flags.filter((f) => f !== 'engine_warn') : flags,
    understood: a.understood && b.understood,
    reversible: a.reversible === false || b.reversible === false
      ? false
      : a.reversible === null || b.reversible === null ? null : true,
  };
}

function worstOf(reports: Report[]): Report | null {
  return reports.reduce<Report | null>((acc, r) => (acc === null ? r : worseOf(acc, r)), null);
}

/** True when the caller says the shell text is PowerShell. */
function declaresPowerShell(source: EngineSource): boolean {
  const name = isRecord(source.tool) ? text(source.tool.name) : '';
  return /^powershell$/i.test(name) || /^PowerShell: /.test(text(source.declared_goal));
}

/** True when the caller names any shell tool, so the text needs only that reading. */
function namesShell(source: EngineSource): boolean {
  const name = isRecord(source.tool) ? text(source.tool.name) : '';
  return /^(?:bash|powershell)$/i.test(name) || SHELL_GOAL_RE.test(text(source.declared_goal));
}

function branchOf(source: EngineSource): string | undefined {
  const branch = isRecord(source.intel) && isRecord(source.intel.branch) ? text(source.intel.branch.name) : '';
  return branch || undefined;
}

/**
 * The script body a shell act carries, keyed the way the engine looks it up:
 * by the path as written in the command. The hook sends the resolved absolute
 * path, so every word of the command that names the same file is a key too.
 */
function scriptFiles(act: Record<string, unknown>, command: string): Record<string, string> | undefined {
  if (!isRecord(act.script)) return undefined;
  const path = text(act.script.path);
  const body = text(act.script.content_excerpt);
  if (!path || !body) return undefined;
  const files: Record<string, string> = { [path]: body };
  const full = path.replace(/\\/g, '/');
  for (const word of command.split(/[\s"'`;|&()<>]+/)) {
    const tail = word.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    if (tail && !tail.startsWith('..') && (full === tail || full.endsWith(`/${tail}`))) files[word] = body;
    else if (tail.startsWith('../') && full.endsWith(tail.replace(/^(?:\.\.\/)+/, '/'))) files[word] = body;
  }
  return files;
}

/** POSIX single quoting: the engine reads the word back exactly as it was sent. */
const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * An http act as tool calls. The fetch route reads the address and the body.
 * A request that writes is read a second time as the equivalent curl command,
 * because that is where the engine knows what a method does.
 */
function httpCalls(request: Record<string, unknown>): ToolCall[] {
  const url = text(request.url);
  const method = text(request.method).toUpperCase();
  const body = text(request.body_excerpt);
  const calls: ToolCall[] = [{ tool: 'WebFetch', input: { url, method: method || 'GET', ...(body ? { body } : {}) } }];
  if (!READ_METHODS.has(method)) {
    const data = body ? ` --data-raw ${quote(body)}` : '';
    calls.push({ tool: 'Bash', input: { command: `curl -X ${method.replace(/[^A-Z]/g, '')} ${quote(url)}${data}` } });
  }
  return calls;
}

interface Reading {
  calls: ToolCall[];
  ctx: Ctx;
  /** True when the text sits at the wire cap, so its end may be missing. */
  clipped?: boolean;
}

/**
 * A drive path with backslashes, such as C:\Windows. An act does not say which
 * shell it is for, and the backslashes only survive in a Windows shell, so such
 * a command is read both ways when the caller did not name the tool.
 */
const WINDOWS_PATH_RE = /(?:^|[\s"'=(])[A-Za-z]:\\/;

/** Wire caps of an act (app/lib/validate.js). The hook cuts longer text to fit. */
const ACT_COMMAND_CAP = 8192;
const ACT_SCRIPT_CAP = 6144;

/** The tool calls an `act` stands for, or null when it carries nothing to read. */
function readAct(act: unknown, source: EngineSource): Reading | null {
  if (!isRecord(act)) return null;
  const branch = branchOf(source);
  const base: Ctx = branch ? { branch } : {};
  if (act.kind === 'shell') {
    const command = text(act.command);
    if (!command.trim()) return null;
    const files = scriptFiles(act, command);
    const ctx: Ctx = files ? { ...base, files } : base;
    const script = isRecord(act.script) ? text(act.script.content_excerpt) : '';
    const clipped = command.length >= ACT_COMMAND_CAP || script.length >= ACT_SCRIPT_CAP;
    const powershell: ToolCall = { tool: 'PowerShell', input: { command } };
    const posix: ToolCall = { tool: 'Bash', input: { command } };
    if (declaresPowerShell(source)) return { calls: [powershell], ctx: { ...ctx, shell: 'powershell' }, clipped };
    const both = !namesShell(source) && WINDOWS_PATH_RE.test(command);
    return { calls: both ? [posix, powershell] : [posix], ctx, clipped };
  }
  if (act.kind === 'http') {
    if (!isRecord(act.request) || !text(act.request.url)) return null;
    return { calls: httpCalls(act.request), ctx: base };
  }
  if (act.kind === 'sql') {
    const statement = text(act.statement);
    if (!statement.trim()) return null;
    // Read as the client command that runs it, so the report is about the
    // statement alone. A database tool route would add a tool call to the
    // sentence and to the effects that this act never named.
    return { calls: [{ tool: 'Bash', input: { command: `psql -c ${quote(statement)}` } }], ctx: base };
  }
  if (act.kind === 'file') {
    if (!isRecord(act.file) || !text(act.file.path)) return null;
    return {
      calls: [{ tool: 'Write', input: { file_path: text(act.file.path), content: text(act.file.content_excerpt) } }],
      ctx: base,
    };
  }
  return null;
}

/** The tool call a `tool_call` payload carries, or null when it is unusable. */
function readToolCall(value: unknown, source: EngineSource): Reading | null {
  if (!isRecord(value) || !text(value.tool) || !isRecord(value.input)) return null;
  const ctx: Ctx = {};
  if (text(value.cwd)) ctx.cwd = text(value.cwd);
  if (text(value.home)) ctx.home = text(value.home);
  if (SHELLS.has(text(value.shell))) ctx.shell = value.shell as Ctx['shell'];
  const branch = text(value.branch) || branchOf(source);
  if (branch) ctx.branch = branch;
  // The script body travels on the act. Give it to the same command here.
  const command = text(value.input.command);
  const files = command && isRecord(source.act) && source.act.kind === 'shell'
    ? scriptFiles(source.act, command)
    : undefined;
  if (files) ctx.files = files;
  const clipped = isRecord(source.intel) && source.intel.tool_call_clipped === true;
  return { calls: [{ tool: text(value.tool), input: value.input }], ctx, clipped };
}

/** True when both payloads name the same call, so one reading covers both. */
function sameCall(act: Reading, tool: Reading): boolean {
  const a = act.calls[0];
  const b = tool.calls[0];
  if (!a || !b || act.calls.length !== 1) return false;
  const command = text(a.input.command);
  return command !== '' && a.tool === b.tool && command === text(b.input.command);
}

function analyzeSource(source: EngineSource): Report | null {
  try {
    const act = readAct(source.act, source);
    const tool = readToolCall(source.tool_call, source);
    const readings = act && tool && sameCall(act, tool) ? [tool] : [tool, act];
    return worstOf(readings.flatMap((r) => (r
      ? r.calls.map((c) => {
          const report = run(c, r.ctx);
          // The end of a clipped text was never seen, so the sentence is not the
          // whole story. The verdict stands: it is about what was read.
          return r.clipped ? { ...report, confident: false } : report;
        })
      : [])));
  } catch (err) {
    console.error('[Guard] effect engine input failed, holding the action:', (err as Error)?.message);
    return ENGINE_FAILED;
  }
}

const memo = new WeakMap<object, { act: unknown; toolCall: unknown; intel: unknown; report: MergedReport | null }>();

/**
 * The engine's report for a guard context, or null when the caller attached
 * nothing to read. What the hook read before it masked the call can raise it
 * (clientReport.ts). Kept per context object, so one evaluation analyses once
 * however many phases ask.
 */
export function engineReportFor(source: EngineSource): MergedReport | null {
  const hit = memo.get(source);
  if (hit && hit.act === source.act && hit.toolCall === source.tool_call && hit.intel === source.intel) return hit.report;
  const report = raiseWithClient(analyzeSource(source), readClientReport(source.intel));
  memo.set(source, { act: source.act, toolCall: source.tool_call, intel: source.intel, report });
  return report;
}

/** The part of a report that is returned, stored and shown. */
export function engineCard(report: MergedReport | null): EngineCard | null {
  if (!report) return null;
  return {
    verdict: report.verdict,
    rules: report.rules,
    explain: report.explain,
    confident: report.confident,
    reversible: report.reversible,
    ...(report.readBy ? { read_by: report.readBy } : {}),
  };
}

function readingOf(report: Report): EngineReading {
  const steps = report.effects;
  if (steps.length === 0) return report.understood ? null : 'unread';
  // A download reads too, but from a stranger: that is no reason to relax.
  if (steps.every((e) => e.kind === 'read' && !e.op.startsWith('net.'))) return 'reads_only';
  return steps.every((e) => e.rule.startsWith('N.')) ? 'unread' : null;
}

/** The card as the decision stores it, with what the sentence needs later. */
export function storedEngineCard(report: MergedReport | null): (EngineCard & { reading: EngineReading }) | null {
  const card = engineCard(report);
  return card && report ? { ...card, reading: readingOf(report) } : null;
}

type EngineInput = Pick<DescribeInput, 'engine' | 'engine_reading' | 'engine_from_goal'>;

function describeInputOf(report: MergedReport): EngineInput {
  return { engine: engineCard(report), engine_reading: readingOf(report) };
}

/**
 * The engine fields of describeAction for one action. Takes the card the
 * decision stored when there is one. Rows from before the engine, and
 * notifications that carry only the goal, are read here instead: the act or the
 * tool call first, else the command the hook wrote into the goal.
 */
export function engineInputFor(source: EngineSource): EngineInput {
  const stored = asEngineCard(source._engine) ?? asEngineCard(source.engine);
  if (stored) return { engine: stored, engine_reading: asEngineReading(source._engine) };
  const report = engineReportFor(source);
  if (report) return describeInputOf(report);
  const goal = SHELL_GOAL_RE.exec(text(source.declared_goal).trim());
  const fromGoal = goal ? engineReportFor({ ...source, act: { kind: 'shell', command: goal[2] } }) : null;
  return fromGoal ? { ...describeInputOf(fromGoal), engine_from_goal: true } : {};
}

/**
 * Address and paths named by the attached evidence. protected_path and target
 * rules read them from the context, so a caller cannot dodge a rule by leaving
 * the descriptor out. The replay binding uses the same function on the live
 * request, which keeps the two sides in step.
 */
export function evidenceTargets(source: EngineSource): { target: string | null; writePaths: string[] } {
  let target: string | null = null;
  const writePaths: string[] = [];
  const act = isRecord(source.act) ? source.act : null;
  if (act?.kind === 'http' && isRecord(act.request) && typeof act.request.url === 'string') target = act.request.url;
  if (act?.kind === 'file' && isRecord(act.file) && typeof act.file.path === 'string') writePaths.push(act.file.path);

  const call = isRecord(source.tool_call) ? source.tool_call : null;
  const input = call && isRecord(call.input) ? call.input : null;
  if (call && input && FILE_TOOLS.has(text(call.tool))) {
    const path = text(input.file_path) || text(input.notebook_path) || text(input.path);
    if (path && !writePaths.includes(path)) writePaths.push(path);
  }
  if (call && input && text(call.tool) === 'WebFetch' && !target && text(input.url)) target = text(input.url);
  return { target, writePaths };
}
