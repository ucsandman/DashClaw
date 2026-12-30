/**
 * Effect engine: public entry.
 *
 * analyze(call, ctx) reads one tool call and returns a Report. It is pure and
 * synchronous, never throws, and fails closed: a call the engine cannot get
 * through is held under H8.unreadable.
 */

import { classifyPath } from './paths';
import { analyzeRoute } from './routes';
import type { ShellResult } from './shell';
import { analyzeQuery, analyzeShell, analyzeSource, uniqueEffects } from './shell';
import { specTable } from './spec';
import type { Ctx, Dialect, Effect, Report, RouteDeps, RouteResult, ToolCall } from './types';
import { addOnce, fx, lowerAscii, own, showTarget } from './util';
import { buildReport, unreadableReport } from './verdict';

interface ShellTable {
  shell: string[];
  commandKeys: string[];
}

const ROUTES = specTable('routes') as unknown as ShellTable;
const DEFAULT_CTX: Ctx = { cwd: '/work/project', home: '/home/user' };
const PLAIN_WORD_RE = /^[A-Za-z0-9_@%+=:,./~*-]+$/;
const KEY_NOISE_RE = /[_-]/g;

function shellQuote(s: string): string {
  if (PLAIN_WORD_RE.test(s)) return s;
  return "'" + s.split("'").join("'\\''") + "'";
}

/** The command text of a shell tool call: a string, a list of lines, or an argument vector. */
function commandText(value: unknown, argv: boolean): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') parts.push(item);
    else if (item !== null && typeof item === 'object') {
      const text = shellCommand(item as Record<string, unknown>);
      if (text !== '') return shellCommands(value);
    }
  }
  if (parts.length === 1) return parts[0] as string;
  if (!argv) return parts.join('\n');
  let out = '';
  for (const p of parts) out += (out === '' ? '' : ' ') + shellQuote(p);
  return out;
}

/** [{command: "..."}, {command: "..."}] */
function shellCommands(list: unknown[]): string {
  const out: string[] = [];
  for (const item of list) {
    if (typeof item === 'string') out.push(item);
    else if (item !== null && typeof item === 'object') out.push(shellCommand(item as Record<string, unknown>));
  }
  return out.join('\n');
}

function shellCommand(input: Record<string, unknown>): string {
  const out: string[] = [];
  for (const key of ROUTES.commandKeys) {
    for (const k of Object.keys(input)) {
      if (lowerAscii(k).replace(KEY_NOISE_RE, '') !== key) continue;
      const text = commandText(input[k], key !== 'commands');
      if (text !== '') out.push(text);
    }
  }
  return out.join('\n');
}

function textField(input: Record<string, unknown>, names: string[]): string {
  for (const n of names) {
    const v = own(input, n);
    if (typeof v === 'string' && v !== '') return v;
  }
  return '';
}

function shellReport(tool: string, call: ToolCall, ctx: Ctx): Report {
  const input = call.input !== null && typeof call.input === 'object' && !Array.isArray(call.input) ? call.input : {};
  const text = typeof (call.input as unknown) === 'string' ? (call.input as unknown as string) : shellCommand(input);
  if (text === '') {
    const e = fx('read', 'shell.empty', tool, '', '', 0, '', 'manages a shell session without running a command');
    return buildReport([e], true, []);
  }
  let dialect: Dialect = tool === 'powershell' || tool === 'pwsh' ? 'powershell' : tool === 'cmd' ? 'cmd' : 'posix';
  if (ctx.shell !== undefined) dialect = ctx.shell;
  let at = ctx;
  const dir = textField(input, ['cwd', 'workdir', 'working_directory', 'workingDirectory']);
  if (dir !== '') {
    // the tool runs the command in a folder of its own
    const info = classifyPath(dir, ctx);
    if (info.norm !== '' && info.cls !== 'dynamic') at = { cwd: info.norm, home: ctx.home, shell: ctx.shell, branch: ctx.branch, files: ctx.files };
  }
  const r = analyzeShell(text, dialect, at);
  return buildReport(r.effects, r.understood, r.flags);
}

function readCall(call: ToolCall, ctx: Ctx): Report {
  const written = call.tool;
  if (typeof written !== 'string') throw new Error('no tool name');
  const tool = lowerAscii(written);
  if (ROUTES.shell.indexOf(tool) >= 0) return shellReport(tool, call, ctx);
  const flags: string[] = [];
  const keep = (r: ShellResult): RouteResult => {
    for (const f of r.flags) addOnce(flags, f);
    return { effects: r.effects, understood: r.understood };
  };
  const deps: RouteDeps = {
    shell: (text, dialect, c) => keep(analyzeShell(text, dialect, c)),
    code: (lang, src, c) => keep(analyzeSource(lang, src, c)),
    sql: (text, envWords, c) => keep(analyzeQuery(text, envWords, c)),
  };
  const route = analyzeRoute(call, ctx, deps);
  if (route !== null) return buildReport(uniqueEffects(route.effects), route.understood, flags);
  const e: Effect = fx('exec', 'tool.unknown', tool, '', '', 1, 'N.not_understood', 'uses the tool `' + showTarget(written) + '`, which DashClaw does not know');
  return buildReport([e], false, flags);
}

/** Read one tool call. Never throws. */
export function analyze(call: ToolCall, ctx?: Ctx): Report {
  try {
    return readCall(call, ctx === undefined || ctx === null ? DEFAULT_CTX : ctx);
  } catch {
    return unreadableReport();
  }
}

export { catastropheOf } from './catastrophe';
export type { Catastrophe } from './catastrophe';
export type { Ctx, Effect, Report, ToolCall } from './types';
