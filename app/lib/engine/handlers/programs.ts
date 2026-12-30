/**
 * Last resort sentences: engine-spec/programs.json.
 *
 * Runs only when no table and no handler knows the command. It can add a sentence
 * for a command that would otherwise be "not known", it never touches an effect
 * that is already there, and it returns false whenever part of the call says that
 * the command may do something else than its name promises.
 *
 *   cmdlets   PowerShell cmdlets with a sentence of their own
 *   nouns     what a cmdlet noun stands for: the verb gives the rest
 *   programs  small programs that do one thing, whatever their arguments are
 *   patterns  the same for a family of program names
 *   code      programs of that list that also take source text as an argument
 *
 * An entry is [kind, say] or [kind, say, level, rule].
 *
 * port: hooks/dashclaw_engine/handlers/programs.py
 */
import specData from '../../../../hooks/dashclaw_engine/spec.json';
import type { EffectKind, Level } from '../types';
import { emit, fx, has, lowerAscii, mkArg, own, showTarget, textFlow, toolName } from '../util';
import type { Arg, Flow, Walk } from '../util';
import { pathClass, writeFile } from './common';

type Row = [EffectKind, string] | [EffectKind, string, Level, string];

interface ProgramTable {
  cmdlets: Record<string, Row>;
  code: string[];
  nouns: Record<string, string>;
  /** [regex over the program name, kind, say] */
  patterns: Array<[string, EffectKind, string]>;
  programs: Record<string, Row>;
}

const TABLE = programTable();
const PATTERNS = programPatterns();

/** The approved verbs that only read or shape data, and how a sentence starts with them. */
const READ_VERBS: Record<string, string> = {
  get: 'reads {n}', find: 'searches for {n}', search: 'searches for {n}', test: 'checks {n}', measure: 'measures {n}', compare: 'compares {n}',
  resolve: 'looks up {n}', wait: 'waits for {n}',
};
/** Verbs that say enough about a noun nobody listed. */
const OPEN_READS = ['get', 'find', 'search', 'measure', 'compare', 'resolve'];
/** The approved verbs that change something. What they change is named, how far it goes is not known: a warning. */
const CHANGE_VERBS: Record<string, string> = {
  set: 'changes {n}', new: 'creates {n}', add: 'adds {n}', update: 'updates {n}', register: 'registers {n}', enable: 'turns on {n}', rename: 'renames {n}',
  import: 'imports {n}', export: 'exports {n}', connect: 'connects to {n}', restore: 'restores {n}', copy: 'copies {n}', move: 'moves {n}', save: 'saves {n}',
  publish: 'publishes {n}', install: 'installs {n}', mount: 'mounts {n}', edit: 'edits {n}', grant: 'grants access to {n}', repair: 'repairs {n}',
  optimize: 'optimizes {n}', resume: 'resumes {n}', restart: 'restarts {n}', start: 'starts {n}', push: 'pushes {n}', limit: 'limits {n}', initialize: 'prepares {n}',
};
/** The approved verbs that take something away or stop it. */
const DESTROY_VERBS: Record<string, string> = {
  remove: 'removes {n}', clear: 'clears {n}', uninstall: 'uninstalls {n}', disable: 'turns off {n}', stop: 'stops {n}', unregister: 'unregisters {n}',
  reset: 'resets {n}', revoke: 'revokes {n}', dismount: 'unmounts {n}', disconnect: 'disconnects from {n}', suspend: 'suspends {n}', block: 'blocks {n}',
};
/** Changes that need a listed noun: the verb alone does not say what is started, sent or let in. */
const CLOSED_CHANGES = ['start', 'restart', 'connect', 'push', 'publish', 'install', 'import', 'export', 'limit', 'initialize', 'repair', 'optimize'];

const CMDLET_RE = /^([a-z]+)-([a-z][a-z0-9]*)$/;
const WRITTEN_CMDLET_RE = /^[A-Z][A-Za-z]*-[A-Z][A-Za-z0-9]*$/;
/** Nouns whose reading is a harm of its own, and nouns of attack tools. */
const TOUCHY_NOUN_RE = /cred|secret|passw|hash|token|ticket|keystroke|keylog|lsa|^sam|dump|vault|^system$|shell|exploit|inject|cookie|browser|spoof|payload|bypass|kerbero|roast|screenshot|backdoor|persist|malicious|aadint/;
/** Parameters that make a reading cmdlet act: a file it writes, a repair, a script it runs. */
const ACTING_PARAM_RE = /^-(?:out|destination|dest|export|repair|remediate|fix|enable|disable|reset|remove|delete|clear|set|scriptblock|command|filepath|action|install|save|update|download)/;
const PREVIEW_PARAMS = ['-whatif', '-whatif:$true', '-?'];
/** Effects after which any name may stand for code that came from somewhere else. */
const FOREIGN_OP_RE = /^(?:exec[.](?:remote_script|decoded|dynamic|hidden)|shell[.](?:eval|script)|eval[.]|powershell[.]script|source)/;
const FOREIGN_FILE_RE = /[/\\$]|[.]ps(?:m|d)?1$/;

const HELP_WORDS = ['--help', '-help', '-?', '/?', 'help'];
const VERSION_WORDS = ['--version', '-version', 'version'];
/** Places a small program has no business with. When one is named, its one sentence is not the whole story. */
const TOUCHY_CLASSES = ['secret', 'credential', 'guard', 'startup', 'device', 'githook', 'vcs', 'home_top'];
const PATHISH_RE = /[/.~\\]/;
/** An argument that hands a program a command of its own to run. */
const HANDS_CODE_RE = /(?:^|[^A-Za-z0-9_.])(?:ba|z|da|k|c|tc|fi)?sh(?:[^A-Za-z0-9_.-]|$)|[Ss]ystem[ ]?\(|exec[ ]?\(|exec[ ]|spawn|popen|`|\$\(/;
/** The same for a program that takes code of its own, "fzf --bind 'enter:execute(rm {})'": any common command counts. */
const COMMAND_RE = /(?:^|[^A-Za-z0-9_.-])(?:rm|mv|dd|curl|wget|nc|ncat|python[0-9.]*|perl|ruby|node|sudo|eval|exec|execute|execute-silent|become|kill|chmod|git|docker|kubectl)[ (]/;
/** "--list-services": the program only lists something, whatever its sentence says. */
const LIST_FLAG_RE = /^--(?:list|show|dump|print|describe|check|dry-run|simulate)(?:-[a-z-]+)?$/;
/** Of the programs that take code, those whose standard input is text to show or to pick from. */
const STDIN_IS_DATA = ['fzf', 'peco', 'gum', 'dialog', 'feh', 'cowsay'];
const SHADOW_DELETE_RE = /(?:^|\n)[ \t]*delete[ \t]+shadows/;
/** Source text handed to an interpreter, which this file does not read. */
const CODE_FLAGS = ['-e', '-E', '-c', '-i', '-r', '-f', '--eval', '--execute', '--exec', '--command', '--print', '-p', '-pe', '-ne'];
/** Flags that make a program that only reads change something as well. */
const WRITE_FLAG_RE = /^--?(?:write|fix|in-?place|delete|remove|set|update|refactor|upload|kill|clear|reset|apply|install)/;
const BLOCK_PARAMS = ['-scriptblock', '-action', '-expression', '-initializationscript', '-script', '-filterscript', '-process', '-begin', '-end'];
/** Flags that hand a program something to run. */
const RUN_FLAG_RE = /^--?(?:exec(?:ute)?|shell|command|cmd|eval|script|hook|run-command|[a-z]+-script|on-[a-z-]+|post-[a-z-]+|pre-[a-z-]+)(?:=|$)/;
/** Parameters that make a cmdlet work on another machine. */
const REMOTE_PARAMS = ['-computername', '-cn', '-cimsession', '-session', '-hostname', '-vmname'];
const PATCH_TOOLS = ['apply_patch', 'applypatch', 'apply-patch'];
const PATCH_FILE_RE = /^[*]{3} (Update File|Add File|Delete File|Move to): ([^ ][^\r\n]*[^ \r]|[^ \r])[ \r]*$/;
const SUB_WORD_RE = /^[a-z][a-z0-9:_-]*$/;

function programTable(): ProgramTable {
  const tables = (specData as unknown as { tables: Record<string, unknown> }).tables;
  const table = own(tables, 'programs') as Partial<ProgramTable> | null;
  return {
    cmdlets: table !== null && table.cmdlets !== undefined ? table.cmdlets : {},
    code: table !== null && table.code !== undefined ? table.code : [],
    nouns: table !== null && table.nouns !== undefined ? table.nouns : {},
    patterns: table !== null && table.patterns !== undefined ? table.patterns : [],
    programs: table !== null && table.programs !== undefined ? table.programs : {},
  };
}

function programPatterns(): RegExp[] {
  const out: RegExp[] = [];
  for (const p of TABLE.patterns) out.push(new RegExp(p[0])); // port: re.compile(p[0], re.ASCII)
  return out;
}

/** The row of a program: by its name, else by the family its name belongs to. */
function programRow(tool: string): Row | null {
  const row = own(TABLE.programs, tool);
  if (row !== null) return row;
  for (let i = 0; i < PATTERNS.length; i += 1) {
    const p = TABLE.patterns[i] as [string, EffectKind, string];
    if ((PATTERNS[i] as RegExp).test(tool)) return [p[1], p[2]];
  }
  return null;
}

function emitRow(w: Walk, op: string, tool: string, row: Row): boolean {
  const level = row.length > 2 ? (row[2] as Level) : 0;
  const rule = row.length > 3 ? (row[3] as string) : '';
  // A change this table warns about is not promised to be reversible, so it is an 'exec'.
  const kind = level > 0 && row[0] === 'change' ? 'exec' : row[0];
  emit(w, fx(kind, op, tool, '', '', level, rule, row[1]));
  return true;
}

/** True when the call itself gives the name a meaning: its body decides, not its name. */
function definedHere(w: Walk, lower: string): boolean {
  for (const name of Object.keys(w.funcs)) {
    if (lowerAscii(name) === lower) return true;
  }
  return false;
}

/** True when the call ran or loaded code that may have defined the name. */
function loadedCode(w: Walk): boolean {
  for (const e of w.effects) {
    if (FOREIGN_OP_RE.test(e.op)) return true;
    if (e.tool === 'import-module' && FOREIGN_FILE_RE.test(e.target)) return true;
    if (e.tool === 'install-module') return true;
  }
  return false;
}

function actingParam(args: Arg[]): boolean {
  for (const a of args) {
    if (a.block !== null) return true;
    if (!a.quoted && ACTING_PARAM_RE.test(lowerAscii(a.text))) return true;
  }
  return false;
}

function hasParam(args: Arg[], names: string[]): boolean {
  for (const a of args) {
    if (!a.quoted && has(names, lowerAscii(a.text))) return true;
  }
  return false;
}

/** The script blocks a cmdlet is given run sooner or later: "Register-ArgumentCompleter -ScriptBlock { ... }". */
function runBlocks(w: Walk, args: Arg[]): void {
  for (const a of args) {
    if (a.block !== null) w.api.runArgs(w, [a], null, 'tty');
  }
}

/** True when a cmdlet is given code by name, "-ScriptBlock $code": nobody read it. */
function unreadBlock(args: Arg[]): boolean {
  for (let i = 0; i + 1 < args.length; i += 1) {
    const value = args[i + 1] as Arg;
    if (has(BLOCK_PARAMS, lowerAscii((args[i] as Arg).text)) && value.block === null && value.dyn) return true;
  }
  return false;
}

/** A row of the cmdlet table, corrected by the parameters that change what every cmdlet does. */
function cmdletRow(w: Walk, op: string, noun: string, row: Row, args: Arg[]): boolean {
  let said = row;
  if (hasParam(args, REMOTE_PARAMS)) {
    said = row.slice(0) as Row;
    said[1] = row[1].replace('this computer', 'the named computer');
  }
  emitRow(w, op, 'powershell', said);
  runBlocks(w, args);
  if (hasParam(args, ['-restart'])) {
    if (noun === 'computer') emit(w, fx('exec', 'power', 'powershell', '', '', 2, 'H9.power', 'restarts the computer'));
    else emit(w, fx('exec', 'power', 'powershell', '', '', 1, 'G.power', 'restarts the computer when that is needed'));
  }
  return true;
}

/** "PSBreakpoint" as written, for a noun nobody listed. */
function nounWritten(name: string): string {
  return name.slice(name.indexOf('-') + 1);
}

function cmdletSentence(w: Walk, name: string, lower: string, args: Arg[]): boolean {
  const m = CMDLET_RE.exec(lower);
  if (m === null) return false;
  const verb = m[1] as string;
  const noun = m[2] as string;
  const row = own(TABLE.cmdlets, lower);
  const known = own(TABLE.nouns, noun);
  const read = own(READ_VERBS, verb);
  const change = own(CHANGE_VERBS, verb);
  const destroy = own(DESTROY_VERBS, verb);
  if (row === null && read === null && change === null && destroy === null) return false;
  const op = 'cmdlet.' + verb + '.' + noun;
  if (row !== null || known !== null) {
    for (const a of args) {
      if (!has(PREVIEW_PARAMS, lowerAscii(a.text))) continue;
      emit(w, fx('read', op, 'powershell', '', '', 0, '', 'previews ' + name + ' without changing anything'));
      return true;
    }
  }
  if (unreadBlock(args)) return false;
  if (row !== null) return cmdletRow(w, op, noun, row, args);
  if (known === null && (TOUCHY_NOUN_RE.test(noun) || loadedCode(w))) return false;
  const what = known === null ? nounWritten(name) + ' information with ' + name : known;
  if (read !== null) {
    if (known === null && !has(OPEN_READS, verb)) return false;
    if (actingParam(args)) return false;
    emit(w, fx('read', op, 'powershell', '', '', 0, '', read.replace('{n}', what)));
    return true;
  }
  if (known === null && change !== null && has(CLOSED_CHANGES, verb)) return false;
  const thing = known === null ? nounWritten(name) + ' with ' + name : known;
  if (change === null) emit(w, fx('destroy', op, 'powershell', '', '', 1, 'N.cmdlet_change', (destroy as string).replace('{n}', thing)));
  else emit(w, fx('exec', op, 'powershell', '', '', 1, 'N.cmdlet_change', change.replace('{n}', thing)));
  runBlocks(w, args);
  return true;
}

/** "tool --help", "tool sub --version": the program is asked about itself and nothing else. */
function asksForHelp(args: Arg[]): string {
  if (args.length === 0 || args.length > 4) return '';
  const last = (args[args.length - 1] as Arg).text;
  for (let i = 0; i < args.length - 1; i += 1) {
    const a = args[i] as Arg;
    if (a.dyn || !SUB_WORD_RE.test(a.text)) return '';
  }
  if (has(HELP_WORDS, last) || (args.length === 1 && last === '-h')) return 'help';
  if (has(VERSION_WORDS, last) && (args.length === 1 || last !== 'version')) return 'version';
  return '';
}

function programSentence(w: Walk, name: string, args: Arg[], stdin: Flow | null): boolean {
  const tool = toolName(name);
  const row = programRow(tool);
  if (row === null) return false;
  if (stdin !== null && (stdin.secret !== '' || stdin.net !== '' || stdin.decoded)) return false;
  const code = has(TABLE.code, tool);
  const piped = stdin !== null && stdin.text !== null ? stdin.text : '';
  if (tool === 'diskshadow' && SHADOW_DELETE_RE.test(lowerAscii(piped))) {
    emit(w, fx('destroy', 'diskshadow.delete', tool, '', '', 2, 'H1.backup_delete', 'deletes Windows shadow copy backups'));
    return true;
  }
  if ((code && stdin !== null && !has(STDIN_IS_DATA, tool)) || HANDS_CODE_RE.test(piped)) return false;
  const lists = row[1].indexOf('list') >= 0 || row[1].indexOf('show') >= 0 || row[1].indexOf('check') >= 0;
  for (const a of args) {
    if (a.block !== null || HANDS_CODE_RE.test(a.text)) return false;
    if (code && (has(CODE_FLAGS, a.text) || COMMAND_RE.test(a.text))) return false;
    if (RUN_FLAG_RE.test(a.text) || (LIST_FLAG_RE.test(a.text) && (!lists || a.text.startsWith('--list-')))) return false;
    if (row[0] === 'read' && WRITE_FLAG_RE.test(a.text)) return false;
    if (a.flow !== null && (a.flow.secret !== '' || a.flow.net !== '')) return false;
    const eq = a.text.indexOf('=');
    const word = a.text.charAt(0) === '-' && eq > 0 ? a.text.slice(eq + 1) : a.text;
    if (word === '' || word.charAt(0) === '-' || a.dyn || !PATHISH_RE.test(word)) continue;
    const cls = pathClass(w, { text: word, show: word, dyn: false, glob: a.glob, quoted: a.quoted, flow: null, block: null, items: null });
    if (has(TOUCHY_CLASSES, cls) || (cls === 'system' && row[0] !== 'read')) return false;
  }
  return emitRow(w, tool, tool, row);
}

/**
 * A known program with no entry for these words, asked only for its help or version
 * ("vault -v", "dotnet --help"). False when it is asked for anything else.
 */
export function helpSentence(w: Walk, tool: string, args: Arg[]): boolean {
  let asked = asksForHelp(args);
  if (asked === '' && args.length === 1 && has(['-v', '-V'], (args[0] as Arg).text)) asked = 'version';
  if (asked === '') return false;
  emit(w, fx('read', tool + '.' + asked, tool, '', '', 0, '', asked === 'help' ? 'shows help for ' + tool : 'shows the version of ' + tool));
  return true;
}

/**
 * apply_patch, the edit command of coding agents: the patch text names each file it
 * touches. Every file gets the verdict of a write or a delete. False when no text is there.
 */
function patchFiles(w: Walk, tool: string, args: Arg[], stdin: Flow | null): boolean {
  let text = stdin !== null && stdin.text !== null ? stdin.text : '';
  if (text === '' && args.length === 1 && !(args[0] as Arg).dyn) text = (args[0] as Arg).text;
  if (text.indexOf('*** Begin Patch') < 0) return false;
  const lines = text.split('\n');
  let found = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const m = PATCH_FILE_RE.exec(lines[i] as string);
    if (m === null) continue;
    const act = m[1] as string;
    const file = mkArg(m[2] as string);
    found += 1;
    if (act === 'Delete File') {
      w.api.runArgs(w, [mkArg('rm'), file], null, '');
      continue;
    }
    const added: string[] = [];
    for (let k = i + 1; k < lines.length; k += 1) {
      const line = lines[k] as string;
      if (line.startsWith('*** ')) break;
      if (line.startsWith('+')) added.push(line.slice(1));
    }
    const flow = textFlow(added.join('\n'));
    if (act === 'Add File') {
      writeFile(w, file, tool, flow, false);
      continue;
    }
    const e = writeFile(w, file, tool, flow, true);
    e.say = e.say.replace('appends to ', act === 'Move to' ? 'writes to ' : 'changes ');
  }
  return found > 0;
}

/** Say what an unknown command does when its name tells. False when nothing true can be said. */
export function describeUnknown(w: Walk, name: string, args: Arg[], stdin: Flow | null): boolean {
  const lower = lowerAscii(name);
  if (definedHere(w, lower)) return false;
  if (w.dialect === 'powershell' || WRITTEN_CMDLET_RE.test(name)) {
    if (cmdletSentence(w, name, lower, args)) return true;
  }
  if (has(PATCH_TOOLS, toolName(name)) && patchFiles(w, toolName(name), args, stdin)) return true;
  const asked = SUB_WORD_RE.test(toolName(name)) ? asksForHelp(args) : '';
  if (asked !== '') {
    emit(w, fx('exec', 'exec.' + asked, toolName(name), '', '', 0, '', (asked === 'help' ? 'asks `' + showTarget(name) + '` for its help text' : 'asks `' + showTarget(name) + '` for its version')));
    return true;
  }
  return programSentence(w, name, args, stdin);
}
