/**
 * Guard engine: Windows shells.
 *
 * Entry point for PowerShell and cmd.exe sources. The readers live in ./win:
 * ps.ts walks PowerShell, cmd.ts walks cmd lines, native.ts knows the programs
 * both can start, common.ts holds the path answers and the harm tables.
 *
 * Pure and synchronous. Never throws.
 */
import { dbObjectDrop, dbObjectSql } from './feeds';
import { readSql } from './sql';
import { miss } from './work';
import type { Effect } from './types';
import { readCmd } from './win/cmd';
import { eff, type Session } from './win/common';
import { detectWindows } from './win/detect';
import { readPs } from './win/ps';

/** Longest source read. The rest is reported as not read. */
const MAX_SOURCE = 200000;
/** Statements and commands read in one source. */
const MAX_STEPS = 6000;
/** Characters read in one source, nested text counted again at each level. */
const MAX_CHARS = 3000000;

function onlyComments(text: string): boolean {
  return text.replace(/<#[\s\S]*?(#>|$)/g, '').split('\n').every((l) => /^\s*(#.*|::.*|rem(\s.*)?)?$/i.test(l));
}

/**
 * Which Windows shell a command typed into a plain shell tool was written for
 * (`rd /s /q x`, `Remove-Item x -Recurse`, `$a = 5`), or null when it reads
 * like an ordinary POSIX command. Never throws.
 */
export function looksLikeWindows(source: string): 'powershell' | 'cmd' | null {
  try {
    return detectWindows(source);
  } catch {
    return null;
  }
}

/**
 * Read a PowerShell or cmd.exe command line and return what it does, or null
 * when it cannot be read at all. `shell` is the engine's POSIX shell reader,
 * for nested calls (bash -c, wsl) and for tools spelled the same on Windows.
 */
export function readWinShell(lang: 'powershell' | 'cmd', source: string, shell?: (command: string) => Effect[]): Effect[] | null {
  if (typeof source !== 'string') return null;
  // `-Command -` reads the script from a pipe this reader cannot see
  if (/^\s*-\s*$/.test(source)) return [eff('exec_opaque', 'stop', `win.${lang}.stdin`, lang, { sure: false })];
  try {
    const session: Session = {
      depth: 0, budget: { n: MAX_STEPS, c: MAX_CHARS }, decoded: new Set(), downloaded: new Map(), scripts: new Map(), calm: new Map(), tainted: new Map(), clip: {}, seen: { read: 0, missed: false }, cwd: { v: '' }, shell, ps: readPs, cmd: readCmd,
    };
    const cut = source.length > MAX_SOURCE;
    let text = (cut ? source.slice(0, MAX_SOURCE) : source).replace(/^\ufeff/, '');
    // `cmd //c ...` is how Git Bash spells `cmd /c ...`
    if (lang === 'cmd') text = text.replace(/^\s*(?:\/\/?[a-z](?::\w+)?\s+){0,6}\/\/?[ck]\s+/i, '');
    const out = lang === 'cmd' ? readCmd(text, session) : readPs(text, session);
    if (lang === 'powershell') {
      // statements held as text and handed to a database object
      for (const t of dbObjectSql(text)) for (const e of readSql(t, 'unknown', 'SqlCommand')) if (e.harm !== 'none') out.push(e);
      const whole = dbObjectDrop(text);
      if (whole !== null) out.push(eff('db_destroy', 'stop', 'win.ps.db_object_drop', lang, { target: whole, sure: false, mass: true }));
    }
    if (cut) out.push(eff('exec_opaque', 'stop', 'win.too_long', lang, { sure: false }));
    // Nothing found is only good news when the text was read on purpose or holds no command at all.
    const id = lang === 'cmd' ? 'cmd' : 'ps';
    if (session.seen.missed) miss();
    if (session.seen.missed || (out.length === 0 && session.seen.read === 0 && !onlyComments(text))) out.push(eff('run', 'none', `win.${id}.not_followed`, lang, { sure: false }));
    else if (out.length === 0) out.push(eff('run', 'none', `win.${id}.expression`, lang));
    return out;
  } catch {
    return null;
  }
}
