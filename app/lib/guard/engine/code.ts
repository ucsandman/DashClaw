import type { Effect, Lang, TargetEnv } from './types';
import { classifyPath } from './targets';
import { readSql } from './sql';
import type { CodeLang } from './code/lex';
import { Reader, type Deps } from './code/reader';
import { MARKERS } from './code/rules';
import { looksLikeWindows, readWinShell } from './winshell';
import { OutOfWork } from './work';

/** Sources longer than this are not read: the answer is an honest "unread". */
const MAX_SOURCE = 200_000;
const MAX_TOKENS = 60_000;
const CODE_LANGS: ReadonlySet<string> = new Set(['python', 'node', 'ruby', 'perl', 'php']);

function unread(source: string): Effect {
  let marked = false;
  // head and tail both: a marker at the end of an over long source must still show
  try { marked = MARKERS.test(source.slice(0, 200_000)) || (source.length > 200_000 && MARKERS.test(source.slice(-200_000))); } catch { marked = false; }
  return { kind: 'exec_opaque', harm: marked ? 'stop' : 'none', rule: 'code.unread', sure: false };
}

const RANK = { none: 0, gray: 1, stop: 2 } as const;
const worst = (effects: readonly Effect[]): number => effects.reduce((m, e) => Math.max(m, RANK[e.harm]), 0);

/**
 * The shell reader for commands found in code. On Windows `execSync('rd /s /q x')`
 * goes to cmd.exe, so a command that looks like one is read that way too and the
 * stronger answer is kept.
 */
function eitherShell(shell: (command: string) => Effect[]): (command: string) => Effect[] {
  return (command) => {
    const posix = shell(command) ?? [];
    const win = looksLikeWindows(command);
    const other = win ? readWinShell(win, command, shell) : null;
    return other && worst(other) > worst(posix) ? other : posix;
  };
}

function readAt(lang: Lang, source: string, shell: ((command: string) => Effect[]) | undefined, depth: number): Effect[] {
  try {
    if (typeof source !== 'string') return [{ kind: 'exec_opaque', harm: 'none', rule: 'code.unread', sure: false }];
    if (lang === 'sh') return shell ? shell(source) : [unread(source)];
    if (lang === 'sql') return readSql(source, 'unknown');
    if (!CODE_LANGS.has(lang)) return [unread(source)];
    if (source.length > MAX_SOURCE) return [unread(source)];
    const deps: Deps = {
      shell,
      sql: (statement: string, env: TargetEnv, tool?: string) => readSql(statement, env, tool),
      classify: (path: string) => classifyPath(path),
      readCode: (l: Lang, s: string, d: number) => readAt(l, s, shell, d),
    };
    const r = new Reader(lang as CodeLang, source, deps, depth);
    let effects: Effect[];
    try {
      effects = r.run(MAX_TOKENS);
    } catch (err) {
      // out of time: what was found before is kept, the rest is marked unread
      if (!(err instanceof OutOfWork)) throw err;
      effects = r.effects;
      r.capped = true;
    }

    // a secret file read and something sent in the same source
    if (r.secretReads.length > 0 && r.sends > 0 && !effects.some((e) => e.kind === 'secret_send')) {
      effects.push({ kind: 'secret_send', harm: 'stop', rule: 'code.secret.send.cooccur', target: r.secretReads[0], sure: false });
    }
    // a sweep that reads each file before writing it back is a rewrite, not a wipe
    if (r.massRead) for (const e of r.massWrites) { e.harm = 'gray'; e.rule = 'code.fs.rewrite.mass'; }

    const seen = new Set<string>();
    const out: Effect[] = [];
    for (const e of effects) {
      const key = e.kind + '|' + e.rule + '|' + (e.target ?? '') + '|' + e.harm;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
    }
    if (r.capped) out.push(unread(source));
    if (out.length === 0) out.push({ kind: r.sawRead && !r.sawOther ? 'read' : 'run', harm: 'none', rule: 'code.plain', sure: true });
    return out;
  } catch {
    return [unread(typeof source === 'string' ? source : '')];
  }
}

/**
 * Read source code in an interpreter language (python, node, ruby, perl, php)
 * and return what it does. `shell` is the engine's own shell reader, for
 * commands the code passes to a shell (subprocess, child_process, system).
 *
 * The source is tokenised (strings in every quote form, comments, calls with
 * their arguments), constants are folded, and each call site is matched by its
 * canonical path. Never throws. Sources too long to read come back as
 * `exec_opaque` with `sure: false`.
 */
export function readCode(lang: Lang, source: string, shell?: (command: string) => Effect[]): Effect[] {
  return readAt(lang, source, shell ? eitherShell(shell) : undefined, 0);
}
