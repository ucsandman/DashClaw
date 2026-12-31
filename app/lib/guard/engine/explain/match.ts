/**
 * Guard engine, explainer: "every file matching *.log anywhere under your home folder".
 *
 * A sweep that only takes part of a folder is named by its pattern and its
 * folder. Saying "deletes your whole home folder" for `find ~ -name "*.log"
 * -delete` would be wrong. When it is not clear that the whole sweep is
 * narrowed this returns null, and the wider sentence stands.
 *
 * Pure and synchronous. Never throws.
 */
import type { Effect, PathClass, SimpleCommand } from '../types';
import { cleanTarget } from './text';

export interface Sweep {
  /** What is taken and where, a fixed phrase with {t} (the pattern) and {in} (the folder). */
  m: string;
  t: string | null;
  in: string | null;
  /** The sweep covers the whole computer or a whole drive, but only files that match. */
  wide: boolean;
}

const CLASSES: ReadonlySet<PathClass> = new Set<PathClass>(['root', 'home', 'home_child', 'system', 'outside', 'parent', 'workdir', 'project_child', 'unknown']);
const HOME = /^(~|\$HOME|\$\{HOME\}|\$env:userprofile|%userprofile%|\/root|\/(home|users)\/[^/]+|[a-z]:[\\/]users[\\/][^\\/]+)$/i;
const DRIVE = /^[a-z]:$/i;
const CATCH_ALL = /^[*.\\/]*$/;
const GLOB = /[*?[]/;

const FINDERS: ReadonlySet<string> = new Set(['find', 'gfind']);
const LISTERS: ReadonlySet<string> = new Set(['get-childitem', 'gci', 'dir', 'ls']);
const WHERE: ReadonlySet<string> = new Set(['where-object', 'where', '?']);
const FIND_ACT = /^-(delete|exec|execdir|ok|okdir)$/;
const FIND_TEST = /^(!|-not|-(newer\w*|anewer|cnewer|mtime|atime|ctime|mmin|amin|cmin|size|user|nouser|group|nogroup|perm|uid|gid|links|empty|samefile|inum))$/;
const REMOVERS: ReadonlySet<string> = new Set(['rm', 'remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir', 'unlink', 'shred', 'mv', 'chmod', 'chown', 'truncate']);

function words(c: SimpleCommand): string[] {
  const out: string[] = [];
  for (const w of Array.isArray(c.argv) ? c.argv.slice(0, 200) : []) out.push(w && typeof w.text === 'string' ? w.text : '');
  return out;
}

/** The words after the program name, with sudo and the like taken off. */
function callOf(c: SimpleCommand): { name: string; args: string[] } {
  const all = words(c);
  const at = all.findIndex((w, k) => k < 6 && (FINDERS.has(w) || LISTERS.has(w.toLowerCase()) || REMOVERS.has(w.toLowerCase())));
  return at > 0 && /^(sudo|doas|nice|time|command|env|nohup|xargs)$/.test(all[0] ?? '') ? { name: (all[at] ?? '').toLowerCase(), args: all.slice(at + 1) } : { name: typeof c.name === 'string' ? c.name.toLowerCase() : '', args: all.slice(1) };
}

/**
 * True when every listing in the command carries a test besides the name (age,
 * size, owner, "not") that applies before the act, and no other command names
 * a path of its own.
 */
function narrowed(commands: SimpleCommand[]): boolean {
  let listings = 0;
  for (let k = 0; k < commands.length && k < 200; k++) {
    const c = commands[k];
    if (!c) continue;
    const { name, args } = callOf(c);
    if (FINDERS.has(name)) {
      const act = args.findIndex((a) => FIND_ACT.test(a));
      const tests = act < 0 ? args : args.slice(0, act);
      // with "or" a test may not cover everything that is taken
      if (args.some((a) => /^(-o|-or|,)$/.test(a)) || !tests.some((a) => FIND_TEST.test(a))) return false;
      listings++;
    } else if (LISTERS.has(name)) {
      const pipe = commands.slice(k + 1, k + Math.max(1, (c.pipeLength || 1) - (c.pipeIndex || 0)));
      if (!args.some((a) => /^-exclude/i.test(a)) && !pipe.some((p) => WHERE.has(callOf(p).name))) return false;
      listings++;
    } else if (REMOVERS.has(name)) {
      const own = args.some((a) => a !== '' && !a.startsWith('-') && a !== '{}');
      if (own && !args.some((a) => /^-exclude/i.test(a))) return false;
      if (own) listings++;
    }
  }
  return listings > 0;
}

/** A PowerShell listing that goes into folders inside folders. */
function listsDeep(commands: SimpleCommand[]): boolean {
  return commands.slice(0, 200).some((c) => {
    if (!c) return false;
    const { name, args } = callOf(c);
    if (LISTERS.has(name)) return args.some((a) => /^-r(ec\w*)?$/i.test(a) || /^\/s$/i.test(a));
    return /^(remove-item|ri|rm|del)$/.test(name) && args.some((a) => /^-r(ec\w*)?$/i.test(a)) && args.some((a) => /^-(include|filter)/i.test(a));
  });
}

/** `any` goes into every folder below, `top` stays in the one folder, `open` is when the text does not settle it. */
type Depth = 'any' | 'top' | 'open';

/** Whether a Windows act goes into the folders below. */
function windowsDepth(rule: string, commands: SimpleCommand[]): Depth {
  if (rule.endsWith('.tree') || listsDeep(commands)) return 'any';
  return rule.endsWith('.recurse') ? 'open' : 'top';
}

/** `-Include *.log,*.tmp`: the target names the first pattern only. */
function morePatterns(commands: SimpleCommand[]): boolean {
  return commands.slice(0, 200).some((c) => c && LISTERS.has(callOf(c).name) && callOf(c).args.some((a) => /[*?][^,]*,.*[*?]/.test(a) || /[*?].*,$/.test(a)));
}

function placeOf(base: string, cls: PathClass, depth: Depth): { m: string; in: string | null; wide: boolean } | null {
  const pick = (any: string, top: string, open: string): string => (depth === 'any' ? any : depth === 'top' ? top : open);
  if (base === '' || base === '/') return { m: pick('anywhere on this computer', 'at the top level of this computer', 'on this computer'), in: null, wide: true };
  if (DRIVE.test(base)) return { m: pick('anywhere on drive {in}', 'at the top level of drive {in}', 'on drive {in}'), in: base.charAt(0).toUpperCase(), wide: true };
  const lead = pick('anywhere under', 'in', 'under');
  if (HOME.test(base)) return { m: `${lead} your home folder`, in: null, wide: false };
  if (base === '.' || base === './' || base === '$PWD') return { m: pick('anywhere in this project', 'in the project folder', 'in this project'), in: null, wide: false };
  const shown = cleanTarget(base, 40);
  if (!shown) return null;
  return { m: cls === 'system' ? `${lead} the system folder "{in}"` : cls === 'outside' ? `${lead} "{in}", outside this project` : `${lead} "{in}"`, in: shown, wide: false };
}

/** The sentence part for a file effect that takes only what matches, or null when it takes the whole place. */
export function sweepOf(e: Effect, cls: PathClass, commandsIn: SimpleCommand[]): Sweep | null {
  if (!/^(delete|overwrite|move|perm)$/.test(e.kind) || e.mass !== true || typeof e.target !== 'string' || !CLASSES.has(cls)) return null;
  const target = e.target.trim().slice(0, 400);
  const commands = Array.isArray(commandsIn) ? commandsIn : [];
  const rule = typeof e.rule === 'string' ? e.rule : '';
  const windows = rule.startsWith('win.');
  let base = target;
  let pattern = '';
  let depth: Depth = 'top';
  const at = target.search(/(^|[\\/])\*\*([\\/]|$)/);
  if (at >= 0) {
    base = target.slice(0, at);
    if (base === '' && !/^[\\/]/.test(target)) base = '.';
    pattern = target.slice(at).replace(/^[\\/]?\*\*[\\/]?/, '');
    depth = 'any';
  } else {
    const cut = Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\'));
    const last = target.slice(cut + 1);
    if (GLOB.test(last)) {
      base = cut < 0 ? '.' : target.slice(0, cut);
      pattern = last;
      if (windows) depth = windowsDepth(rule, commands);
    } else if (!windows) return null;
    else depth = windowsDepth(rule, commands);
  }
  if (GLOB.test(base)) return null;
  const some = narrowed(commands);
  if (CATCH_ALL.test(pattern)) {
    // no name to go by: only a test such as age or size can narrow it
    if (!some) return null;
    const place = placeOf(base, cls, depth);
    return place && { ...place, m: `every file that fits a filter, such as age or size, ${place.m}`, t: null };
  }
  const place = placeOf(base, cls, depth);
  const shown = cleanTarget(pattern, 48);
  if (!place || !shown) return null;
  const file = /\.[A-Za-z0-9_*?-]+$/.test(pattern);
  const what = GLOB.test(pattern) ? (some ? 'files matching {t}' : file ? 'every file matching {t}' : 'everything matching {t}') : some ? 'files named {t}' : file ? 'every file named {t}' : 'everything named {t}';
  const more = windows && morePatterns(commands) ? ' (and other patterns)' : '';
  return { ...place, m: `${what}${more} ${place.m}`, t: shown };
}
