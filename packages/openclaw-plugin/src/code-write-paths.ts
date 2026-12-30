/**
 * The files a short program writes, read from its text.
 *
 * An agent can write a file with `python -c "open('x', 'w')"` as easily as
 * with `echo > x`, so ShellReader hands such programs to this module. It does
 * not run or parse them. When a program holds anything that changes files,
 * every name spelled out in it counts as written, except where it is plainly
 * only read. A name that is worked out while the program runs (from parts, an
 * argument, the environment) is not seen, and the caller reports the program
 * for that reason.
 *
 * Same reader as hooks/dashclaw_agent_intel/code_write_paths.py. Change both
 * together: __tests__/fixtures/shell-write-targets.json runs against the two.
 *
 * The text is hostile input, so no pattern here looks further than a fixed length.
 */

import { holdsSecret, maskCommand } from './command-mask.js';

const MAX_CODE_NAMES = 200;
const MAX_NAME = 1000;
const MAX_LITERAL = 2000;

export const AWK_PROGRAMS = new Set(['awk', 'gawk', 'mawk', 'nawk']);

const own = <T>(table: Record<string, T>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

const NODE_FLAG = /^(?:-p?e|-p|--eval|--print)(?:=([\s\S]*))?$/;
const PERL_FLAG = /^-[nplawsWtTuUcSxX0-9]*[eE]([\s\S]*)$/;
/** Language -> the flag that hands over a program, glued to it or not. */
const INLINE_CODE: Record<string, RegExp> = {
  python: /^-[bBdEiIOPqsSuvx]*c([\s\S]*)$/,
  node: NODE_FLAG, nodejs: NODE_FLAG, deno: NODE_FLAG, bun: NODE_FLAG,
  perl: PERL_FLAG, ruby: PERL_FLAG,
  php: /^-r([\s\S]*)$/,
  lua: /^-e([\s\S]*)$/,
};
const VALUE_FLAGS: Record<string, string[]> = {
  python: ['-X', '-W'],
  node: ['-r', '--require', '--import', '--loader', '--input-type', '-C', '--conditions'],
  perl: ['-I'],
  ruby: ['-I', '-r', '-C'],
  php: ['-d', '-c', '-z'],
  lua: ['-l'],
};
const BY_ENDING: Record<string, string> = {
  py: 'python', pyw: 'python', js: 'node', mjs: 'node', cjs: 'node', ts: 'node', mts: 'node',
  rb: 'ruby', pl: 'perl', php: 'php', lua: 'lua', ps1: 'powershell',
};
const BY_FIRST_LINE: Record<string, string> = { pypy: 'python', deno: 'node', bun: 'node', pwsh: 'powershell' };

/** Which language a program speaks, by the name it is started with. Undefined for any other program. */
export function interpreterLanguage(name: string): string | undefined {
  if (/^(?:python|pypy)[\d.]*$/.test(name)) return 'python';
  if (name === 'nodejs' || name === 'deno' || name === 'bun') return 'node';
  if (name === 'irb' || name === 'pry') return 'ruby';
  if (name === 'ipython' || name === 'bpython') return 'python';
  return own(INLINE_CODE, name) ? name : undefined;
}

export const inlineFlag = (language: string): RegExp => INLINE_CODE[language]!;
export const takesValue = (language: string, flag: string): boolean => (own(VALUE_FLAGS, language) ?? []).includes(flag);

/** Which language a script is in: its first line decides, then its ending. */
export function codeLanguage(path: string, text: string): string {
  const first = /^#![^\n]{0,200}/.exec(text);
  if (first) {
    const spoken = /\b(python|pypy|node|deno|bun|perl|ruby|php|lua|pwsh)/.exec(first[0])?.[1];
    return spoken ? own(BY_FIRST_LINE, spoken) ?? spoken : 'sh';
  }
  return own(BY_ENDING, path.split('.').pop()!.toLowerCase()) ?? 'sh';
}

// Anything that changes a file, in Python, JavaScript, Perl, Ruby or PHP.
const CHANGES = new RegExp([
  String.raw`(?:open|File)\w{0,20}\s{0,9}\((?=[\s\S]{0,400}?,\s{0,20}(?:mode\s{0,9}=\s{0,9})?[rbu]?['"][rbtU]{0,3}[waxc+][rbt+]{0,3}['"])`,
  String.raw`\.open\s{0,9}\(\s{0,9}(?:mode\s{0,9}=\s{0,9})?['"][rbt]{0,3}[wax+]`,
  String.raw`\bopen\b[^;\n]{0,200}['"]\s{0,9}(?:\+[<>]|>|\|)`,
  String.raw`\.(?:write_text|write_bytes|touch|unlink|rmdir|symlink_to|hardlink_to|mkdir|savefig|to_(?:csv|json|excel|parquet|pickle|html))\s{0,9}\(`,
  String.raw`\bos\.(?:remove|unlink|rename|renames|replace|rmdir|removedirs|truncate|symlink|link|open|mkfifo|makedirs|mkdir|system|popen|exec\w{0,4}|spawn\w{0,4}|posix_spawnp?)\b`,
  String.raw`\b(?:shutil|subprocess|child_process|FileUtils|urlretrieve|FileHandler)\b`,
  String.raw`\b(?:writeFile|appendFile|copyFile|createWriteStream|truncate|unlink|rename|symlink|rm|rmdir|cp|outputFile|writeJson|mkdir)(?:Sync)?\s{0,9}\(`,
  String.raw`\b(?:openSync|execSync|spawnSync|execFileSync|execFile|spawn)\s{0,9}\(`,
  String.raw`\b(?:Deno|Bun|File|IO)\.(?:write|append|remove|rename|copy|create|delete|unlink|binwrite|truncate|symlink|link|new|open)\w{0,20}`,
  String.raw`\b(?:file_put_contents|shell_exec|passthru|proc_open|move_uploaded_file)\b`,
  String.raw`(?<![\w.])(?:unlink|rename|system|exec|popen|copy|rmdir)\s{0,9}[('"]`,
].join('|'), 'g');
const RUBY_PERL_COMMAND = /`([^`\n]{1,2000})`|(?:qx|%x)\s{0,9}[({[/!|]([^)}\]/!|\n]{1,2000})/g;
// What stands before a name that is only read, looked up or printed.
const READ_BEFORE = new RegExp(
  String.raw`(?:readFile(?:Sync)?|createReadStream|readdir(?:Sync)?|existsSync|statSync|accessSync|require|import|from|exists|isfile|isdir|listdir|read_csv|read_json`
  + String.raw`|(?:File|IO)\.read\w{0,9}|file_get_contents|(?<!File)(?<!IO)(?<!Bun)\.write(?:lines)?|print|console\.\w{1,9}|getenv|environ|encode|decode|puts|echo`
  + String.raw`|load_dotenv|dotenv_values|read_(?:text|excel|parquet|table|pickle))\s{0,9}[(\[]?\s{0,9}[rbuf]{0,2}$|dotenv[^'"\n]{0,40}\bpath\s{0,9}:\s{0,9}$`);
const RUN_BEFORE = new RegExp(
  String.raw`(?:\bsystem|\bpopen\d?|\bPopen|\bsubprocess\.\w{1,20}|\brun|\bcheck_call|\bcheck_output|\bgetoutput|\bgetstatusoutput`
  + String.raw`|\bexec(?:Sync|File|FileSync|v|vp|l|lp)?|\bspawn(?:Sync)?|\bshell_exec|\bpassthru|\bproc_open)\s{0,9}\(?\s{0,9}[rbuf]{0,2}$`);
const OPEN_BEFORE = /\bopen\w{0,9}\s{0,9}\(\s{0,9}[rbuf]{0,2}$/;
const ONLY_READ_AFTER = /^\s{0,9}(?:\)|,\s{0,9}(?:mode\s{0,9}=\s{0,9})?['"]r[bt]?['"]|,\s{0,9}encoding)/;
const PATH_BEFORE = /\bPath\s{0,9}\(\s{0,9}[rbuf]{0,2}$/;
const PATH_READ_AFTER = /^\s{0,9}\)\s{0,9}\.\s{0,9}(?:read_|exists|is_|stat|glob|iterdir)/;
const JOIN_BEFORE = /(?:\bjoin|\bresolve|\bPath|\bjoinpath)\s{0,9}\(\s{0,9}[rbuf]{0,2}$/;
const A_MODE = /^(?:\+?[<>|]{1,2}|[rwaxbtU]{1,3}\+?[bt]?)$/;
const NEVER_A_FILE = /^(?:utf-?8\S{0,4}|ascii|latin-?1|[\d.]{1,20}|[a-z][a-z0-9+.-]{1,20}:\/\/[\s\S]{0,2000}|-)$/i;
const SHAPED = /^(?=[\s\S]*(?:[/\\]|\.\w))[^\s'"`{}<>|*?$%=,;()[\]]{1,1000}$/;
const ESCAPED = /\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|u\{[0-9a-fA-F]{1,6}\}|U[0-9a-fA-F]{8}|[0-7]{1,3}|[\s\S])/g;
const LETTERS: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '\n': '' };

/** The word a value is given to: `token = "..."`, `{"apiKey": "..."}`, `key="..."`. */
const GIVEN_TO = /([A-Za-z_][\w-]{0,60})['"]?\s{0,9}(?:=>|[:=])\s{0,9}[rbuf]{0,2}$/;
const FILE_ENDING = /\.(?:env|txt|json|ya?ml|toml|ini|cfg|conf|key|pem|crt|p12|lock|md|csv|xml|html?|css|jsx?|tsx?|[cm]js|py|rb|pl|php|sh|ps1|go|rs|java|sql|db|sqlite3?|log|bak|tmp)$/i;
const TOKEN = /^(?:eyJ[\w-]{8,}\.[\w.-]{8,}|(?=[^a-z]*[a-z])(?=[^A-Z]*[A-Z])(?=[^0-9]*[0-9])[A-Za-z0-9+/=_-]{32,})$/;

/**
 * Whether a text from a program is a password or a key and no file name. The
 * name of a file that a rule could protect is never taken for one.
 */
export function isSecret(name: string, before = ''): boolean {
  if (maskCommand(name) !== name) return true;
  if (FILE_ENDING.test(name) || /^[./~]/.test(name) || name.split(/[/\\]/).slice(0, -1).some((part) => /^[a-z]+$/.test(part))) return false;
  const given = GIVEN_TO.exec(before.slice(-90))?.[1];
  return TOKEN.test(name) || (given !== undefined && holdsSecret(given, ''));
}

/** The character an escape stands for, or nothing when no character has that number. */
export const character = (code: number): string => (code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '');

/** The text between the quotes as the program sees it. */
function plainText(literal: string): string {
  if (!literal.includes('\\')) return literal;
  return literal.replace(ESCAPED, (_all, code: string) => {
    if (code.length > 1 && 'xuU'.includes(code[0]!)) return character(parseInt(code.slice(1).replace(/[{}]/g, ''), 16));
    if (/^[0-7]/.test(code)) return String.fromCharCode(parseInt(code, 8) & 0xff);
    return own(LETTERS, code) ?? code;
  });
}

/** Index of the quote that closes the one at `open`, or -1 when none does within the limit. */
function closingQuote(text: string, open: number): number {
  const quote = text[open];
  for (let i = open + 1, seen = 0; i < text.length && seen <= MAX_LITERAL; i++, seen++) {
    const ch = text[i];
    if (ch === quote) return i;
    if (ch === '\\') i++;
    else if (ch === '\n' && quote !== '`') return -1;
  }
  return -1;
}

/** Start and end of the lines that hold something that changes files. */
function changingLines(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const found of text.matchAll(CHANGES)) {
    const last = spans[spans.length - 1];
    if (last && found.index < last[1]) continue;
    const end = text.indexOf('\n', found.index + found[0].length);
    spans.push([found.index > 0 ? text.lastIndexOf('\n', found.index - 1) + 1 : 0, end < 0 ? text.length : end]);
  }
  return spans;
}

export interface CodeWrites {
  names: string[];
  /** The command lines it starts, each a list of words, or a list of one text for a shell to read. */
  commands: string[][];
  /** It changes files at all. */
  writes: boolean;
}

/** What a program writes. `tick` is called often and may throw to end the reading. */
export function codeWrites(text: string, language: string, tick: () => void = () => {}): CodeWrites {
  const spans = changingLines(text);
  const commands: string[][] = [];
  if (language === 'perl' || language === 'ruby' || language === 'php') {
    for (const found of text.matchAll(RUBY_PERL_COMMAND)) {
      if (commands.length >= MAX_CODE_NAMES) break;
      commands.push([plainText(found[1] ?? found[2]!)]);
    }
  }
  if (!spans.length) return { names: [], commands, writes: commands.length > 0 };

  const names = new Set<string>();
  const keep = (literal: string, close: boolean, afterComma = false, before = ''): void => {
    let name = literal.trim();
    if (language === 'perl') name = name.replace(/^\+?[<>]{1,2}\s*/, '');
    if (!name || name.length > MAX_NAME || (afterComma && A_MODE.test(name)) || NEVER_A_FILE.test(name) || /[{}<>|*?$\n\t\0]/.test(name)) return;
    // A file name with a space in it has a folder or an ending. Other text does not.
    const likely = close && (!/\s/.test(name) || /[/\\]|\.\w{1,8}$/.test(name));
    if ((likely || SHAPED.test(name)) && names.size < MAX_CODE_NAMES && !isSecret(name, before)) names.add(name);
  };

  let span = 0;
  let lastEnd = 0;
  let words: string[] | undefined;
  let chain: { text: string; joins: boolean } | undefined;
  const together = language === 'python' ? /^\s*(?:\+\s*)?[rbuf]{0,2}$/ : /^\s*\+\s*[rbuf]{0,2}$/;
  const quotes = /['"`]/g;
  for (let found = quotes.exec(text); found; found = quotes.exec(text)) {
    tick();
    const start = found.index;
    const close = closingQuote(text, start);
    if (close < 0) continue;
    const end = close + 1;
    quotes.lastIndex = end;
    const literal = plainText(text.slice(start + 1, close));
    const before = text.slice(Math.max(0, start - 60), start);
    const between = start - lastEnd < 40 ? text.slice(lastEnd, start) : '\n';
    const after = text.slice(end, end + 60);
    lastEnd = end;
    while (span < spans.length && spans[span]![1] < start) span++;
    const changes = span < spans.length && spans[span]![0] <= start;
    // 'a' + 'b', join('a', 'b') and Path('a') / 'b' name one file.
    if (chain && together.test(between) && between.split('\n').length < 3) {
      chain.text = (chain.text + literal).slice(0, MAX_NAME + 1);
      keep(chain.text, changes);
    } else if (chain && (/^\s*\)?\s*\/\s*[rbuf]{0,2}$/.test(between) || (chain.joins && /^\s*,\s*[rbuf]{0,2}$/.test(between)))) {
      chain.text = `${chain.text.replace(/\/+$/, '')}/${literal}`.slice(0, MAX_NAME + 1);
      keep(chain.text, changes);
    } else chain = { text: literal, joins: JOIN_BEFORE.test(before) };
    // run(['cp', 'a', 'b']), spawn('cp', ['a', 'b']) and system('cp a b')
    if (words && /^\s*,\s*\[?\s*[rbuf]{0,2}$/.test(between)) words.push(literal);
    else if (commands.length < MAX_CODE_NAMES && RUN_BEFORE.test(/\[\s*$/.test(before) ? before.replace(/\s+$/, '').replace(/\[+$/, '').replace(/\s+$/, '') : before)) {
      words = [literal];
      commands.push(words);
    } else words = undefined;
    if (words || READ_BEFORE.test(before)
      || (OPEN_BEFORE.test(before) && ONLY_READ_AFTER.test(after))
      || (PATH_BEFORE.test(before) && PATH_READ_AFTER.test(after))) continue;
    keep(literal, changes, /[,=]\s{0,9}[rbu]?$/.test(before), before);
  }
  return { names: [...names], commands, writes: true };
}

/** What an awk program writes. `values`: what -v hands to it. `unsure`: a name in it is worked out while it runs. */
export function awkWrites(text: string, values: Map<string, string>): { names: string[]; commands: string[]; unsure: boolean } {
  const names: string[] = [];
  const commands: string[] = [];
  let unsure = false;
  // The text of a string is no code: "a > b" prints, it does not write.
  const strings: string[] = [];
  let code = '';
  for (let i = 0; i < text.length; i++) {
    const close = text[i] === '"' ? closingQuote(text, i) : -1;
    if (close < 0) {
      code += text[i] === '\x01' ? ' ' : text[i];
      continue;
    }
    code += `\x01${strings.length}\x01`;
    strings.push(plainText(text.slice(i + 1, close)));
    i = close;
  }
  for (const found of code.matchAll(/\bprintf?\b([^;}\n]{0,400})/g)) {
    const rest = found[1]!.replace(/\([^()]{0,400}\)/g, ' ');
    for (const [, string, more, variable] of rest.matchAll(/>{1,2}\s{0,9}(?:\x01(\d+)\x01(\s{0,9}[^\s;}\x01|&])?|([A-Za-z_]\w{0,60})|(\S))?/g)) {
      if (string && !more) names.push(strings[Number(string)]!);
      else if (variable && values.has(variable)) names.push(values.get(variable)!);
      else unsure = true;
    }
  }
  // A name the program works out: take every string for it.
  if (unsure) {
    const could = (each: string, before = ''): boolean => each !== '' && !/[\s\0{}*?$]/.test(each) && !isSecret(each, before);
    for (const each of new Set(strings)) if (could(each)) names.push(each);
    for (const [name, each] of values) if (could(each, `${name}=`)) names.push(each);
  }
  for (const pattern of [/\|&?\s{0,9}\x01(\d+)\x01/g, /\bsystem\s{0,9}\(\s{0,9}\x01(\d+)\x01/g, /\x01(\d+)\x01\s{0,9}\|\s{0,9}getline/g]) {
    for (const found of code.matchAll(pattern)) commands.push(strings[Number(found[1])]!);
  }
  return { names: [...new Set(names)].slice(0, MAX_CODE_NAMES), commands: commands.slice(0, MAX_CODE_NAMES), unsure };
}

/** The files `w` names in a sed script: `/x/w file`, `s/a/b/w file`. */
export function sedWrites(script: string): string[] {
  const names = new Set<string>();
  let seen = 0;
  for (const [, name] of script.matchAll(/(?:^|[;{}\n]|[\d$/|#,!~@:+])\s{0,9}[gpIiMme\d]{0,9}[wW][ \t]{1,9}([^\n]{1,1000})/g)) {
    if (++seen > MAX_CODE_NAMES) break;
    for (const each of [name!, name!.split(/[;}]/)[0]!]) if (each.trim()) names.add(each.trim());
  }
  return [...names].sort();
}
