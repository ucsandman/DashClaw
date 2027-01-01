/**
 * Where a delete lands. One folder has many spellings (`~`, `~/*`, `"$HOME"/`,
 * `cd ~ && rm -rf *`), so a target is resolved to one plain path before anything
 * compares it. Pure text: nothing here reads the disk.
 */

const HOME_RE = /^(?:~|\$home|\$\{home(?::[?-][^}]*)?\}|\$env:(?:home|userprofile)|\$\{env:(?:home|userprofile)\}|%userprofile%)(?=\/|$)/;
const HERE_RE = /^(?:\$pwd|\$\{pwd\}|\$\(pwd\)|`pwd`|%cd%|\$\(git rev-parse --show-toplevel\))(?=\/|$)/;
/** A last path part that matches everything in its folder: `*`, `.*`, `*.*`, `.[!.]*`, `{*,.*}`. */
const EVERYTHING_RE = /^[*?.[\]!^{},]+$/;

/**
 * The plain path a target names when the command runs in `from`: `/…`, `c:/…`,
 * `~/…`, or relative to the folder the whole command started in (`.`). Null when
 * it is relative to a folder nobody can name. `/home/me/*` is `/home/me`: losing
 * all of a folder's contents is losing the folder.
 */
export function resolveTarget(target: string, from: string | null = '.'): string | null {
  const t = target.replace(/["']/g, '').replaceAll('\\', '/').toLowerCase().replace(HOME_RE, '~').replace(HERE_RE, '.');
  const absolute = /^(?:[a-z]:|~(?=\/|$)|(?=\/))/.exec(t);
  if (!absolute && from !== '.') return from === null ? null : resolveTarget(`${from}/${t}`);
  const root = absolute ? absolute[0] : '.';
  const names = t.slice(absolute ? root.length : 0).split('/').filter((name) => name && name !== '.');
  for (let last = names.at(-1); last?.includes('*') && EVERYTHING_RE.test(last); last = names.at(-1)) names.pop();
  const path: string[] = [];
  for (const name of names) {
    const last = path.at(-1);
    if (name !== '..') path.push(name);
    // `$DIR/..` stays as it is: the folder above an unknown one is unknown too.
    else if (last && last !== '..' && !last.includes('$')) path.pop();
    else if (last || root === '~' || root === '.') path.push('..');
  }
  if (root === '.') return path.join('/') || '.';
  return path.length > 0 || root === '' ? `${root}/${path.join('/')}` : root;
}

/**
 * The catastrophic-root class: filesystem and drive roots, home and user-profile
 * roots, and core system trees. Roots only: a deeper path keeps the ordinary
 * destructive grade (80), so routine cleanup under a profile does not escalate.
 */
export function isProtectedRoot(path: string | null): boolean {
  if (path === null) return false;
  if (/^~(?:\/\.\.)*$/.test(path)) return true;
  if (/^(?:\/mnt)?\/[a-z]$/.test(path)) return true; // git-bash and WSL drive roots, /c and /mnt/c
  const p = path.replace(/^[a-z]:|^(?:\/mnt)?\/c(?=\/)/, '');
  if (p === '' || p === '/' || p === '/root') return true;
  if (/^\/(?:users|home)(?:\/[^/]+)?$/.test(p)) return true;
  return /^\/(?:windows|winnt|etc|usr|bin|sbin|boot|system32|program files(?: \(x86\))?)(?:$|\/)/.test(p);
}

const drivePath = (path: string): string => path.replace(/^(?:\/mnt)?\/([a-z])(?=\/|$)/, '$1:');

/**
 * The whole project: the folder the command started in, one above it, or the
 * repository's own history. `folder` is the absolute path of that first folder
 * when the caller sent it. It is a caller's word, so it can only add a match.
 */
export function isWholeProject(path: string | null, folder?: string): boolean {
  if (path === null) return false;
  if (path === '.' || path === '.git' || /^\.\.(?:\/\.\.)*$/.test(path)) return true;
  const here = folder ? resolveTarget(folder) : null;
  const there = here && resolveTarget(path, here);
  if (!here || !there || !/^(?:\/|[a-z]:)/.test(here)) return false;
  const [a, b] = /^[a-z]:/.test(here) ? [here, drivePath(there)] : [here, there];
  return a === b || a.startsWith(`${b}/`) || b === `${a}/.git`;
}

const CHANGE_FOLDER_RE = /(?:^|[\s({"'])(cd|chdir|pushd|popd|set-location)(?=[\s"';)&]|$)/i;
const FOLDER_ARGUMENT_RE = /^(?:\s+(?:-[a-z@]+|--|\/d))*(?:\s+("[^"]*"?|'[^']*'?|[^\s&;)"']+))?/i;

/**
 * Follows `cd` through the parts of a command, so that `cd dist && rm -rf *` is
 * the folder `dist` and `cd ~ && rm -rf *` is home. A subshell gives its folder back.
 */
export class FolderTracker {
  folder: string | null = '.';
  private readonly outer: Array<string | null> = [];
  private readonly pushed: Array<string | null> = [];

  /** Runs `grade` in the folder this part starts in, then moves. `code` is `part` with its data blanked, same length. */
  step<T>(part: string, code: string, grade: (folder: string | null) => T): T {
    for (const ch of code) if (ch === '(') this.outer.push(this.folder);
    const result = grade(this.folder);
    const change = CHANGE_FOLDER_RE.exec(code);
    if (change) this.move((change[1] as string).toLowerCase(), part.slice(change.index + change[0].length));
    for (const ch of code) if (ch === ')' && this.outer.length > 0) this.folder = this.outer.pop() as string | null;
    return result;
  }

  private move(verb: string, rest: string): void {
    if (verb === 'popd') {
      this.folder = this.pushed.pop() ?? null;
      return;
    }
    const argument = FOLDER_ARGUMENT_RE.exec(rest)?.[1];
    if (verb === 'pushd') this.pushed.push(this.folder);
    if (!argument) this.folder = verb === 'cd' ? '~' : null;
    else this.folder = argument === '-' ? null : resolveTarget(argument, this.folder);
  }
}
