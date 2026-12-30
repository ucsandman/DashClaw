/**
 * Guard engine, dev readers: running a program in a language that has no full
 * reader. Finds the code on the command line or in the here document and hands
 * it to the shape reader. A program file nobody showed is said to be unread.
 */
import type { CliReader, Effect } from '../../types';
import { rawContext } from '../data/args';
import { readShape } from '../../code/shape';
import { readCode } from '../../code';
import { registry } from './registry';
import { toolName } from './util';

/** Tool names, the options after which code follows, and whether code may come on standard input. */
const LANGS: Array<{ names: string[]; flag: RegExp; as: string }> = [
  { names: ['lua', 'luajit', 'texlua', 'luau', 'fennel', 'th'], flag: /^(-e|--eval)$/, as: 'lua' },
  { names: ['rscript', 'r', 'littler', 'radian'], flag: /^-e$/, as: 'R' },
  { names: ['julia'], flag: /^(-[eE]|--eval|--print)$/, as: 'julia' },
  { names: ['groovy', 'groovysh'], flag: /^(-e|-pe|-ne|-p|-n)$/, as: 'groovy' },
  { names: ['scala', 'scala-cli', 'amm', 'jshell'], flag: /^(-e|-c|--code|--script-snippet|--scala-snippet)$/, as: 'scala' },
  { names: ['kotlin', 'kotlinc', 'kscript'], flag: /^(-e|-expression)$/, as: 'kotlin' },
  { names: ['swift'], flag: /^-e$/, as: 'swift' },
  { names: ['osascript'], flag: /^-e$/, as: 'osascript' },
  { names: ['tclsh', 'wish', 'jimsh', 'expect'], flag: /^-c$/, as: 'tclsh' },
  { names: ['elixir', 'iex'], flag: /^(-e|--eval|--rpc-eval)$/, as: 'elixir' },
  { names: ['erl', 'escript'], flag: /^-eval$/, as: 'erl' },
  { names: ['guile', 'racket', 'sbcl', 'clisp', 'ecl', 'ccl', 'gsi', 'csi', 'chez', 'scheme', 'janet', 'gosh', 'ros'], flag: /^(-c|-e|-x|-p|--eval|-eval)$/, as: 'racket' },
  { names: ['clojure', 'clj', 'bb', 'lein', 'nbb', 'planck', 'lumo'], flag: /^(-e|--eval)$/, as: 'clojure' },
  { names: ['ghc', 'runghc', 'runhaskell', 'stack'], flag: /^-e$/, as: 'ghc' },
  { names: ['ocaml', 'ocamlfind', 'utop', 'dune-utop'], flag: /^-e$/, as: 'ocaml' },
  { names: ['crystal', 'nim', 'dart', 'raku', 'perl6', 'nu', 'xonsh', 'pike', 'jq-lang', 'ponyc', 'v', 'zig', 'rust-script', 'evcxr', 'yaegi', 'gomacro', 'gore', 'ballerina', 'pharo', 'gst', 'io', 'red', 'rebol', 'factor', 'newlisp', 'rakudo'], flag: /^(-e|-c|--eval|--execute|eval|exec)$/, as: 'other' },
  { names: ['octave', 'octave-cli', 'matlab', 'scilab', 'sage', 'gp', 'maxima', 'wolframscript', 'math'], flag: /^(--eval|-batch|-r|-e|-c|-code|--batch-string)$/, as: 'octave' },
];
const NODE_LIKE: Array<{ names: string[]; flag: RegExp }> = [{ names: ['coffee', 'qjs', 'jsc', 'd8', 'rhino', 'nashorn', 'jjs', 'phantomjs', 'mongosh-js', 'esno', 'jiti', 'swc-node', 'babel-node'], flag: /^(-e|--eval|-p|--print)$/ }];

const SHOWS = /^(--?(version|help|v|h|V)|-version)$/;

function codeIn(argv: readonly string[], flag: RegExp): string {
  const parts: string[] = [];
  for (let k = 1; k < argv.length; k++) {
    const a = argv[k] ?? '';
    if (flag.test(a)) {
      if (argv[k + 1] !== undefined) parts.push(argv[++k] ?? '');
      continue;
    }
    const glued = /^(?:--(?:eval|print|rpc-eval)|-e)[:=]([^]+)$/.exec(a);
    if (glued?.[1]) parts.push(glued[1]);
  }
  return parts.join('\n');
}

function unread(tool: string, target?: string): Effect[] {
  const e: Effect = { kind: 'run', harm: 'none', rule: 'code.program.file', tool, sure: false };
  if (target) e.target = target;
  return [e];
}

/** The program comes in on standard input and its text did not reach this reader. */
function unseen(tool: string): Effect[] {
  return [{ kind: 'exec_opaque', harm: 'gray', rule: 'code.program.stdin', tool, sure: false }];
}

/** The readers of this module, each falling back to what the name meant before. */
export function languageReaders(): Array<[string[], CliReader]> {
  const out: Array<[string[], CliReader]> = [];
  const wrap = (names: string[], flag: RegExp, read: (code: string, tool: string) => Effect[]): void => {
    for (const n of names) {
      const before = registry[n];
      out.push([[n], (argv, raw) => {
        const tool = toolName(argv[0]);
        const code = codeIn(argv, flag);
        if (code.trim() !== '') return read(code, tool);
        const words = argv.slice(1);
        const files = words.filter((w) => !w.startsWith('-'));
        if (files.length === 0 || files.every((w) => w === '/dev/stdin') || words.includes('-')) {
          const body = rawContext(raw, [...argv]).stdin;
          if (body !== undefined && body.trim() !== '') return read(body, tool);
          if (words.includes('-') || files.length > 0) return unseen(tool);
        }
        if (before) return before(argv, raw);
        if (words.length > 0 && words.every((w) => SHOWS.test(w))) return [{ kind: 'read', harm: 'none', rule: 'code.program.info', tool, sure: true }];
        return unread(tool, files[0]);
      }]);
    }
  };
  for (const l of LANGS) wrap(l.names, l.flag, (code) => readShape(l.as === 'other' ? 'program' : l.as, code));
  for (const l of NODE_LIKE) wrap(l.names, l.flag, (code) => readCode('node', code));
  return out;
}

/** `mix run -e CODE`, `go run - <<EOF`: null when there is no code to see. */
export function codeOfRunner(argv: readonly string[], raw: string): Effect[] | null {
  const tool = toolName(argv[0]);
  if (tool === 'mix' && /^(run|eval)$/.test(argv[1] ?? '')) {
    const code = argv[1] === 'eval' ? argv.slice(2).filter((w) => !w.startsWith('-')).join('\n') : codeIn(argv, /^(-e|--eval)$/);
    return code.trim() ? readShape('elixir', code) : null;
  }
  if (tool === 'go' && argv[1] === 'run' && argv.slice(2).some((w) => w === '-' || w === '/dev/stdin')) {
    const body = rawContext(raw, [...argv]).stdin;
    return body !== undefined && body.trim() !== '' ? readShape('go', body) : unseen(tool);
  }
  return null;
}

/**
 * The program a language without a full reader is given on standard input, for
 * a caller that holds that text. Null when the command does not read one.
 */
export function programOnStdin(argv: readonly string[], stdin: string): Effect[] | null {
  const tool = toolName(argv[0]);
  if (stdin.trim() === '') return null;
  const fed = argv.slice(1).filter((w) => !w.startsWith('-')).every((w) => w === '/dev/stdin');
  if (tool === 'go') return argv[1] === 'run' && argv.slice(2).some((w) => w === '-' || w === '/dev/stdin') ? readShape('go', stdin) : null;
  const lang = LANGS.find((l) => l.names.includes(tool));
  if (!lang || !fed || codeIn(argv, lang.flag).trim() !== '') return null;
  return readShape(lang.as === 'other' ? 'program' : lang.as, stdin);
}

/** The shape reader for programs given to this tool: `Rscript` reads R. Null when the tool runs no such language. */
export function shapeLangOf(tool: string): string | null {
  const lang = LANGS.find((l) => l.names.includes(tool));
  if (lang) return lang.as === 'other' ? 'program' : lang.as;
  return NODE_LIKE.some((l) => l.names.includes(tool)) ? 'node' : null;
}

/** True when the program stands on the command line itself (`lua -e CODE`). */
export function hasInlineCode(argv: readonly string[]): boolean {
  const tool = toolName(argv[0]);
  const lang = LANGS.find((l) => l.names.includes(tool)) ?? NODE_LIKE.find((l) => l.names.includes(tool));
  return lang !== undefined && codeIn(argv, lang.flag).trim() !== '';
}
