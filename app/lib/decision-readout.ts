// Turns a recorded decision into text a person can read: what the agent asked
// for, in one line and in full, and the folder it happened in. Pure and free of
// imports, so it is tested without a page.
//
// Everything here comes from an agent, so nothing in it is trusted. The laid out
// command is for reading only; copying always gives the recorded text. A path
// reaches a command or a link only after it passed `localFolder`.

type Row = Record<string, unknown>;

export type ReadoutKind = 'command' | 'file' | 'text';

export interface ActionReadout {
  kind: ReadoutKind;
  /** The tool name in front of the goal, like "Bash" or "Write"; null for a plain goal. */
  tool: string | null;
  /** The recorded text without the tool name. This is what a copy button copies. */
  text: string;
  /** The same text laid out for reading: one step of a long command per line. */
  display: string;
  /** One short line for headings and the timeline. */
  headline: string;
  /** True when the goal fills the limit, so its end may be missing. */
  cutOff: boolean;
  /** True when a secret was masked before the goal was saved. */
  masked: boolean;
}

const GOAL_LIMIT = 2000;
const HEADLINE_LIMIT = 90;
const ONE_LINE = 72;
const SHELL_TOOLS = new Set(['bash', 'powershell', 'shell']);
const FILE_TOOLS = new Set(['read', 'write', 'edit', 'multiedit', 'notebookedit']);

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const obj = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};

function clip(text: string, limit: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

/**
 * Splits a shell command after each `&&`, `||`, `|`, `;` and line break that is
 * outside quotes and brackets. The pieces joined together are the command again.
 * From a here-document on, the rest stays in one piece.
 */
export function commandSteps(command: string): string[] {
  const steps: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  const cut = (end: number) => {
    steps.push(command.slice(start, end));
    start = end;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '\\' && next !== undefined && /["'\\ &|;]/.test(next)) i++;
    else if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') depth = Math.max(0, depth - 1);
    else if (c === '<' && next === '<') break;
    else if (depth > 0) continue;
    else if (c === '\n' || c === ';') cut(i + 1);
    else if ((c === '&' || c === '|') && next === c) {
      cut(i + 2);
      i++;
    } else if (c === '|' && command[i - 1] !== '>') cut(next === '&' ? ++i + 1 : i + 1);
  }
  if (start < command.length) steps.push(command.slice(start));
  return steps;
}

/** A long command with one step per line, and the steps of a pipe indented. */
export function layOutCommand(command: string): string {
  if (command.length <= ONE_LINE && !command.includes('\n')) return command;
  let out = '';
  let piped = false;
  for (const step of commandSteps(command)) {
    const fresh = out === '' || out.endsWith('\n');
    if (!step.trim()) {
      out += step.replace(/[ \t]/g, '');
      continue;
    }
    const line = fresh && !piped ? step : step.replace(/^[ \t]+/, '');
    out += `${fresh ? '' : '\n'}${piped ? '  ' : ''}${line.replace(/[ \t]+$/, '')}`;
    piped = /(^|[^|])\|&?\s*$/.test(step);
  }
  return out;
}

/** The first step that does something: moving to a folder is not the point. */
function commandHeadline(command: string): string {
  const steps = commandSteps(command)
    .map((step) => step.replace(/(&&|\|\||\|&?|;)\s*$/, '').trim())
    .filter((step) => step && !step.startsWith('#'));
  const main = steps.find((step) => !/^(cd|pushd|set-location|sl)\s/i.test(step)) ?? steps[0] ?? command;
  return clip(main, HEADLINE_LIMIT);
}

export function readAction(goal: unknown): ActionReadout {
  const full = str(goal);
  const base = { cutOff: full.length >= GOAL_LIMIT, masked: full.includes('[REDACTED]') };
  const match = /^([A-Za-z]{2,20}): ([\s\S]+)$/.exec(full);
  const tool = match?.[1] ?? null;
  const text = match?.[2] ?? '';
  if (tool && SHELL_TOOLS.has(tool.toLowerCase())) {
    return { ...base, kind: 'command', tool, text, display: layOutCommand(text), headline: commandHeadline(text) };
  }
  if (tool && FILE_TOOLS.has(tool.toLowerCase())) {
    return { ...base, kind: 'file', tool, text, display: text, headline: clip(`${tool} ${text.split(/[\\/]/).pop() || text}`, HEADLINE_LIMIT) };
  }
  return { ...base, kind: 'text', tool: null, text: full, display: full, headline: clip(full, HEADLINE_LIMIT) };
}

export interface LocalFolder {
  /** The folder as its own computer writes it: `C:\Projects\app` or `/srv/app`. */
  path: string;
  windows: boolean;
  /** Set when the command moves on to a folder that the record does not show. */
  startOnly?: boolean;
}

// Line breaks and other control characters, and characters that hide or reorder
// text, so that a path never reads as something else than what is copied.
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const MAX_PATH = 1024;

/**
 * A full path to a folder on a normal drive, or null. Git Bash (`/c/app`) and
 * WSL (`/mnt/c/app`) spellings become `C:\app`. Relative paths, variables,
 * masked values and network shares are refused: opening a share sends the
 * person's sign in to whoever runs it.
 */
export function localFolder(value: unknown): LocalFolder | null {
  const raw = str(value).trim();
  if (!raw || raw.length > MAX_PATH || UNSAFE_CHARACTERS.test(raw) || raw.includes('[REDACTED]')) return null;
  if (/^[\\/]{2}/.test(raw)) return null;

  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(raw) ?? /^\/(?:mnt\/)?([A-Za-z])(?:\/(.*))?$/.exec(raw);
  if (drive) {
    const parts = (drive[2] ?? '').split(/[\\/]+/).filter(Boolean);
    if (parts.some((part) => /[<>:"|?*%$`]/.test(part) || /^\.+$/.test(part) || /[. ]$/.test(part))) return null;
    return { path: `${drive[1]!.toUpperCase()}:\\${parts.join('\\')}`, windows: true };
  }
  if (!raw.startsWith('/')) return null;
  const parts = raw.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((part) => /[<>"|?*$`\\]/.test(part) || /^\.+$/.test(part))) return null;
  return { path: `/${parts.join('/')}`, windows: false };
}

function parentFolder(file: unknown): LocalFolder | null {
  const path = localFolder(file);
  if (!path) return null;
  const at = path.path.lastIndexOf(path.windows ? '\\' : '/');
  if (at <= 0) return null;
  // "C:\file" sits in "C:\"; the slash belongs to the drive.
  return localFolder(path.path.slice(0, path.windows && at === 2 ? 3 : at));
}

/** Where a command moves to first, as in `cd /c/app && npm test`. */
function firstMove(command: string): string | null {
  const first = (commandSteps(command)[0] ?? '').replace(/(&&|;|\n)\s*$/, '').trim();
  const match = /^(?:cd|pushd|set-location|sl)\s+(?:\/d\s+|-literalpath\s+|-path\s+)?(?:"([^"]+)"|'([^']+)'|([^\s"'|&;]+))$/i.exec(first);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
}

/** The folder a command ran in: where it moves to first, else where the hook says it started. */
function commandFolder(command: string, cwd: unknown): LocalFolder | null {
  const move = firstMove(command);
  const start = localFolder(cwd);
  if (move === null) return start;
  const target = localFolder(move);
  if (target || !start) return target;
  // `cd src` starts from the recorded folder. localFolder refuses `..` and variables.
  const joined = /^[~\\/-]/.test(move) || /^[A-Za-z]:/.test(move) ? null : localFolder(`${start.path}/${move.replace(/^\.[\\/]/, '')}`);
  return joined ?? { ...start, startOnly: true };
}

/**
 * Where the action happened, as far as the record shows it: the folder that a
 * command ran in, or the folder of the file it names. Null when the record names
 * neither, as on decisions from before the hook sent the folder.
 */
export function actionFolder(readout: ActionReadout, guardContext: unknown): LocalFolder | null {
  const context = obj(guardContext);
  if (readout.kind === 'command') return commandFolder(readout.text, context.cwd);
  const file = obj(obj(context.act).file).path;
  if (readout.kind !== 'file') return parentFolder(file);
  return parentFolder(file) ?? parentFolder(context.target) ?? parentFolder(readout.text);
}

/**
 * A PowerShell line that opens the folder in Explorer. It opens only a folder: a
 * recorded path that is really a program would otherwise start it. PowerShell
 * ends a quoted text at curly quotes too, so each kind of quote is doubled.
 */
export function explorerCommand(folder: LocalFolder): string | null {
  if (!folder.windows) return null;
  const quoted = `'${folder.path.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
  return `if (Test-Path -LiteralPath ${quoted} -PathType Container) { Invoke-Item -LiteralPath ${quoted} } else { 'This folder is not on this computer.' }`;
}

/** A link that opens the folder in VS Code, which asks before it opens anything. */
export function vsCodeLink(folder: LocalFolder): string {
  const parts = folder.path.split(folder.windows ? '\\' : '/').filter(Boolean);
  const encoded = parts.map((part, i) => (folder.windows && i === 0 ? part : encodeURIComponent(part)));
  return `vscode://file/${encoded.join('/')}/`;
}

const ASKED: Record<ReadoutKind, string> = {
  command: 'asked to run a command',
  file: 'asked to work on a file',
  text: 'asked to do this',
};

const DECIDED: Record<string, string> = {
  allow: 'DashClaw allowed it.',
  warn: 'DashClaw allowed it with a warning.',
  block: 'DashClaw blocked it.',
  require_approval: 'DashClaw asked for an approval first.',
  allow_contained: 'DashClaw allowed it on a separate copy.',
};

const ENDED: Record<string, string> = {
  completed: 'It completed',
  failed: 'It is recorded as failed',
  running: 'It has not reported an end yet',
  pending: 'It has not reported an end yet',
  pending_approval: 'It is waiting for an approval',
  cancelled: 'It was cancelled',
  expired: 'Nobody approved it in time',
  unknown: 'How it ended was never confirmed',
};

/** Server-recorded approval is evidence of a decision, not of execution. */
export function hasRecordedApproval(action: Row): boolean {
  return Boolean(str(action.approved_by).trim()) && Number.isFinite(Date.parse(str(action.approved_at)));
}

/** A display-only open-state label. Never change the stored lifecycle. */
export function approvedOpenStatus(action: Row): string | null {
  if (action.status !== 'running' || action.outcome_status === 'lost_confirmation' || !hasRecordedApproval(action)) return null;
  return action.execution_claimed_at ? 'Execution claimed' : 'Execution unconfirmed';
}

/** The whole decision in plain sentences. */
export function summarizeDecision(action: Row, guardDecision: Row | null, readout: ActionReadout): string {
  const who = str(action.agent_name) || str(action.agent_id) || 'An agent';
  const sentences = [`${who} ${ASKED[readout.kind]}.`];
  const decided = DECIDED[str(guardDecision?.decision)];
  if (decided) sentences.push(decided);
  if (hasRecordedApproval(action)) sentences.push('Human approval was recorded.');
  const status = action.outcome_status === 'lost_confirmation' ? 'unknown' : str(action.status);
  const approvedOpen = approvedOpenStatus(action);
  if (approvedOpen) {
    sentences.push(action.execution_claimed_at
      ? 'Execution was claimed but no outcome was reported yet.'
      : 'Execution has not been confirmed.');
    return sentences.join(' ');
  }
  const ended = ENDED[status];
  if (ended) {
    const ms = Number(action.duration_ms);
    const timed = (status === 'completed' || status === 'failed') && ms > 0;
    sentences.push(`${ended}${timed ? ` after ${ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`}` : ''}.`);
  }
  return sentences.join(' ');
}

export interface ReadoutResult {
  label: string;
  text: string;
  failed: boolean;
}

/** What came back, each text once even when two fields hold the same one. */
export function decisionResults(action: Row): ReadoutResult[] {
  const seen = new Set<string>();
  return [
    { label: 'Output', text: str(action.output_summary), failed: false },
    { label: 'Error', text: str(action.error_message), failed: true },
    { label: 'Reported failure', text: action.outcome_status === 'failed' ? str(action.outcome_error) : '', failed: true },
    { label: 'Reported outcome', text: str(action.outcome_summary), failed: false },
  ].filter(({ text }) => {
    const key = text.trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
