/**
 * Files and commands in the arguments of a tool this plugin has no reader for.
 *
 * MCP servers and new versions bring tools whose names mean nothing to us, and
 * most of them say plainly what they touch: `write_file {path}`,
 * `move_file {source, destination}`, `run_command {command}`. A path rule has
 * to see those too. The arguments are read by their names, so an argument that
 * hides a path under an unusual name is not found; block the tool itself for
 * that.
 *
 * Same reader as hooks/dashclaw_agent_intel/tool_arguments.py. Change both
 * together: __tests__/fixtures/tool-argument-paths.json runs against the two.
 */

import { posix } from 'node:path';
import { isSecret } from './code-write-paths.js';

const MAX_VALUES = 5000; // more names and commands than this in one call is refused
const MAX_SIZE = 200_000; // and more arguments of any kind
const MAX_DEPTH = 40;
const MAX_NAME = 1000;
const MAX_ARGUMENTS = 1_000_000; // characters of arguments, over all commands of the call

// A tool that starts with one of these, and says nothing else, changes nothing.
const READS = new Set(['read', 'get', 'list', 'ls', 'search', 'find', 'grep', 'glob', 'view', 'show', 'fetch', 'query', 'describe', 'stat',
  'info', 'count', 'check', 'lookup', 'head', 'tail', 'cat', 'inspect', 'analyze', 'summarize', 'explain', 'validate']);
const CHANGES = new Set(['write', 'create', 'edit', 'update', 'delete', 'remove', 'move', 'rename', 'copy', 'save', 'append', 'insert', 'replace',
  'set', 'put', 'download', 'export', 'run', 'exec', 'execute', 'patch', 'apply', 'truncate', 'mkdir', 'touch', 'undo']);
const GOES_AWAY = new Set(['delete', 'remove', 'rm', 'move', 'mv', 'rename', 'unlink']);
const NAMES_A_FILE = new Set(['path', 'paths', 'file', 'files', 'filename', 'filenames', 'filepath', 'filepaths', 'notebook', 'folder', 'folders',
  'dir', 'directory', 'directories', 'destination', 'dest']);
const ALONE = new Set(['source', 'src', 'target', 'output', 'out', 'from', 'to']);
/** Where a result is put, also by a tool that otherwise only reads. */
const PUT_THERE = new Set(['output', 'out', 'download', 'save', 'dest', 'destination', 'export']);
const WHERE_IT_RUNS = new Set(['cwd', 'workdir', 'working', 'work', 'workspace', 'root', 'base', 'project', 'repo', 'repository']);
const COMMANDS = new Set(['command', 'commands', 'cmd', 'cmds', 'cmdline', 'commandline', 'bash', 'shell']);
const PROGRAMS = new Map([['code', 'python'], ['python', 'python'], ['javascript', 'node'], ['js', 'node'], ['typescript', 'node'], ['script', 'node'],
  ['program', 'python'], ['expression', 'node'], ['function', 'node']]);
const TYPES_INTO = new Set(['terminal', 'process', 'shell', 'console', 'stdin', 'tmux', 'pty']);
const BY_TYPING = new Set(['write', 'send', 'input', 'type', 'keys', 'stdin', 'submit', 'interact', 'feed', 'paste', 'run', 'exec', 'execute']);
const ABOUT_FILES = new Set(['file', 'files', 'filesystem', 'fs', 'dir', 'directory', 'folder', 'path', 'disk']);
const TYPED = new Set(['data', 'text', 'input', 'keys', 'stdin', 'content']);
/** A tool that runs its command on this machine, unless it also says where. */
const RUNS = new Set(['run', 'exec', 'execute', 'bash', 'sh', 'shell', 'terminal', 'process', 'console', 'powershell', 'pwsh', 'spawn', 'start', 'launch']);
const ELSEWHERE = new Set(['image', 'container', 'host', 'hostname', 'pod', 'service', 'server']);
const ARGUMENTS = ['args', 'arguments', 'argv'];
const FOR_A_SHELL = ['script', 'code', 'stdin', 'input'];
const ONLY_A_SHELL = /^(?:.*[/\\])?(?:sh|bash|zsh|dash|ksh|ash|fish|cmd|powershell|pwsh)(?:\.exe)?$/i;
/** What a copy leaves as it is. */
const COPIED_FROM = new Set(['source', 'src', 'from', 'source_path', 'src_path', 'from_path', 'source_file', 'source_paths']);

const wordsOf = (name: string): string[] => (name.slice(0, 200).match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g) ?? []).map((word) => word.toLowerCase());

/** One word for a shell, whatever is in it. */
export const shellQuote = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`);

/** A web address, or a file whose content is in the name of it. */
const NO_FILE = /^(?:[A-Za-z][A-Za-z0-9+.-]{1,20}:\/\/|data:[\p{L}\p{N}_.+-]*(?:\/[\p{L}\p{N}_.+-]*)?[;,])/u;

/** The name without `..`: a server can take `data:/../.env` for `.env`. */
const withoutDots = (text: string): string =>
  /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(text) ? posix.normalize(text.replaceAll('\\', '/')).replace(/(.)\/$/, '$1') : text;

/**
 * `to`, `from`, `output` and `destination` can hold anything: a person, an
 * account, a state of a ticket, an answer. Only what is written like a file
 * leaves this machine.
 */
function likeAPath(text: string, aboutFiles: boolean): boolean {
  if (text.includes('@') && !/[/\\]/.test(text)) return false;
  if (/\s/.test(text)) return /^(?:~?[/\\]|\.{1,2}[/\\]|[A-Za-z]:[\\/])/.test(text) || (aboutFiles && /[/\\][^/\\]*\.[\p{L}\p{N}_]{1,8}$/u.test(text));
  return aboutFiles || /[/\\]|\.[\p{L}\p{N}_]{1,8}$/u.test(text);
}

/** Whether an argument has a value at all. */
const holds = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : Boolean(value));

/** What one call says about files. */
export interface ToolArguments {
  paths: string[];
  /** A command line, or the words of one command, and what it reads on its input. */
  commands: Array<{ command: string | string[]; typed: string | null }>;
  programs: Array<{ text: string; language: string }>;
  /** What the call may write without a name for it. */
  unsure: string[];
  /** Whether its commands run on this machine for sure. */
  runsHere: boolean;
  /** Where its commands run. */
  folder: string | null;
  goesAway: boolean;
  /** Why the call cannot be checked. */
  tooMuch: string | null;
}

/** The files a call changes and the commands it runs, by argument name. */
export function readArguments(toolName: string, params: Record<string, unknown> | undefined): ToolArguments {
  const said = wordsOf(toolName.split('__').pop()!); // OpenClaw calls an MCP tool server__tool
  const tells = (...sets: Array<Set<string>>): boolean => said.some((word) => sets.some((set) => set.has(word)));
  const onlyReads = (said.length > 0 && READS.has(said[0]!) && !tells(CHANGES))
    || params?.command === 'view' || params?.command === 'read'; // an editor that says what it does
  const aboutFiles = wordsOf(toolName).some((word) => ABOUT_FILES.has(word));
  const runsHere = (tells(RUNS) || ['command', 'cmd'].includes(said.join(' ')))
    && !Object.keys(params ?? {}).slice(0, 200).some((key) => ELSEWHERE.has(key.toLowerCase()));
  const out: ToolArguments = { paths: [], commands: [], programs: [], unsure: [], runsHere, folder: null, goesAway: tells(GOES_AWAY), tooMuch: null };
  const copies = said.includes('copy') || said.includes('cp');
  const types = !onlyReads && tells(TYPES_INTO) && (said.length === 1 || tells(BY_TYPING));
  const spoken = typeof params?.language === 'string' ? params.language.toLowerCase() : '';
  let seen = 0;
  let handed = 0; // `args` that stand beside many commands go to each of them
  let dropped = false;

  const file = (value: string): void => {
    const text = value.trim().replace(/^file:\/\//, '');
    if (!text || text.length > MAX_NAME || /[\0\r\n]/.test(text)) return;
    const bare = withoutDots(text);
    const noFile = NO_FILE.test(text);
    if (noFile && bare.split(':')[0] === text.split(':')[0]) return;
    if (!isSecret(bare)) {
      out.paths.push(noFile || isSecret(text) ? bare : text);
      return;
    }
    if (!out.unsure.length) out.unsure.push('a file whose name looks like a key');
    const parts = bare.split(/[/\\]/); // the rest of the name can match a rule
    const hidden = parts.map((part) => (isSecret(part) ? '[REDACTED]' : part));
    if (parts.length > 1 && hidden.includes('[REDACTED]')) out.paths.push(hidden.join('/'));
  };
  const given = (beside: Record<string, unknown>, names: string[]): string | unknown[] | undefined =>
    names.map((name) => beside[name]).find((each): each is string | unknown[] => (typeof each === 'string' || Array.isArray(each)) && each.length > 0);
  /** The command, with the arguments and the input that stand beside it. */
  const command = (value: string | string[], beside: Record<string, unknown>): void => {
    const typed = given(beside, ['stdin', 'input']);
    const more = given(beside, ARGUMENTS);
    const words = typeof more === 'string' ? [more] : (more ?? []).map(String);
    handed += words.reduce((sum, word) => sum + word.length + 4, 0) + (typeof typed === 'string' ? typed.length : 0);
    if (handed > MAX_ARGUMENTS) {
      out.tooMuch = `its commands have more than ${MAX_ARGUMENTS} characters of arguments`;
      dropped = true;
      return;
    }
    let whole = value;
    if (typeof value === 'string' && more) {
      if (typeof more === 'string') whole = `${value} ${more}`;
      else whole = /\s/.test(value.trim()) ? [value, ...words.map(shellQuote)].join(' ') : [value].concat(words);
    }
    out.commands.push({ command: whole, typed: typeof typed === 'string' ? typed : null });
  };
  const read = (key: string, value: unknown, depth: number, beside: Record<string, unknown>): void => {
    if (++seen > MAX_SIZE || depth > MAX_DEPTH) {
      out.tooMuch ??= depth > MAX_DEPTH ? 'its arguments are nested too deep' : `it holds more than ${MAX_SIZE} arguments`;
      return;
    }
    if (out.paths.length + out.commands.length + out.programs.length > MAX_VALUES) {
      out.tooMuch = `it names more than ${MAX_VALUES} files and commands`;
      return;
    }
    const words = wordsOf(key);
    const last = words[words.length - 1] ?? '';
    const whole = words.join('_');
    if (Array.isArray(value)) {
      if (COMMANDS.has(last) && !last.endsWith('s') && value.length && value.every((each): each is string => typeof each === 'string')) {
        command(value, beside); // one command, word by word
        return;
      }
      for (const each of value) read(key, each, depth + 1, beside);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [each, inner] of Object.entries(value)) read(each, inner, depth + 1, value as Record<string, unknown>);
      return;
    }
    if (typeof value !== 'string' || !value.trim()) return;
    if (words.some((word) => WHERE_IT_RUNS.has(word)) && (NAMES_A_FILE.has(last) || words.length === 1 || last === 'cwd')) {
      if (last !== 'file') out.folder ??= value;
      return;
    }
    if (!onlyReads && (COMMANDS.has(last) || whole === 'command_line' || whole === 'shell_command')) {
      if ((last === 'shell' || last === 'bash') && ONLY_A_SHELL.test(value.trim())) { // which shell, not what it does
        const several = [...COMMANDS].filter((name) => Object.hasOwn(beside, name) && holds(beside[name])).length > 1;
        for (const each of several ? FOR_A_SHELL.slice(0, 2) : FOR_A_SHELL) { // the input belongs to the other command
          const script = Object.hasOwn(beside, each) ? beside[each] : undefined;
          if (Array.isArray(script)) { // lines, or the words of one line
            const lines = script.filter((line): line is string => typeof line === 'string');
            out.commands.push({ command: lines.join('\n'), typed: null });
            if (lines.length > 1 && !/\s/.test(lines[0]!)) out.commands.push({ command: lines.map(shellQuote).join(' '), typed: null });
          } else if (typeof script === 'string' && script) out.commands.push({ command: script, typed: null });
        }
        if (several) return;
        if (!given(beside, ARGUMENTS)) return;
      }
      command(value, beside);
    } else if (!onlyReads && PROGRAMS.has(last) && ((last !== 'function' && last !== 'expression') || value.length > 20)) {
      const language = ['javascript', 'typescript', 'js', 'ts', 'node'].includes(spoken) ? 'node' : spoken.startsWith('py') ? 'python' : PROGRAMS.get(last)!;
      out.programs.push({ text: value, language });
    } else if (types && TYPED.has(last)) out.commands.push({ command: value, typed: null });
    else if (NAMES_A_FILE.has(last) || ALONE.has(whole) || words.includes('destination')) {
      if (onlyReads && !words.some((word) => PUT_THERE.has(word))) return;
      if (copies && COPIED_FROM.has(whole)) return;
      const sure = NAMES_A_FILE.has(last) && !['dest', 'destination', 'file'].includes(last) && !ALONE.has(whole);
      if (sure || likeAPath(value.trim(), aboutFiles || last === 'file')) file(value);
    }
  };

  for (const [each, inner] of Object.entries(params ?? {})) read(each, inner, 0, params!);
  if (onlyReads && !out.paths.length && !dropped) out.tooMuch = null; // nothing in it is written
  return out;
}

const KEYS: Record<string, string> = {
  enter: '\n', return: '\n', kpenter: '\n', space: ' ', tab: '\t', bspace: '', backspace: '', escape: '\n', esc: '\n',
};
const MOVES = /^(?:up|down|left|right|home|end|page(?:up|down)|pg(?:up|dn)|[np]page|insert|ic|delete|del|dc|btab|f\d{1,2})$/;

/** One key token of `send-keys` as the text it types. A control key ends the line. */
function typedKey(token: string): string {
  const key = token.trim();
  if (/^\^.$/.test(key)) return '\n';
  const [, modifiers, base] = /^((?:[cms]-(?=.))*)([\s\S]*)$/i.exec(key)!;
  const name = base!.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(KEYS, name)) return KEYS[name]!;
  if (MOVES.test(name)) return '';
  if (!modifiers || base!.length > 1) return base!; // OpenClaw types a longer text as it is
  return /[cm]/i.test(modifiers) ? '\n' : base!.toUpperCase();
}

/**
 * What OpenClaw's `process` and `terminal` tools type into a program that is
 * running: `data`, `text`, or the keys of `send-keys` (literal text, then hex
 * bytes, then key tokens, in the order OpenClaw sends them). Enter and control
 * characters end a line.
 */
export function typedText(params: Record<string, unknown> | undefined): string {
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((each): each is string => typeof each === 'string') : []);
  const bytes = list(params?.hex).map((byte) => parseInt(byte.trim().replace(/^0x/i, ''), 16)).filter((byte) => byte >= 0 && byte < 256);
  const keys = (typeof params?.literal === 'string' ? params.literal : '') + Buffer.from(bytes).toString('utf8') + list(params?.keys).map(typedKey).join('');
  return [params?.data, params?.text, keys].filter((value) => typeof value === 'string' && value)
    .join('\n').replace(/[\0-\x08\x0b-\x1f\x7f]/g, '\n');
}
