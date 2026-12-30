/**
 * git.
 * port: hooks/dashclaw_engine/handlers/git.py
 */
import type { Effect, EffectKind, Level } from '../types';
import { addOnce, emit, fx, has, joinShow, lowerAscii, mkArg, nameList, optHas, optValue, optValues, own, popParams, pushParams, showTarget, splitArgs, subArg, textFlow } from '../util';
import type { Arg, Flow, Handler, Inv, Opt, Walk } from '../util';
import type { PathVerdict } from './common';
import { dropEffect, fileFlow, joinPath, loseVerdict, pathClass, sayV, scriptBody, secretName, writeVerdict } from './common';

const PROTECTED_BRANCHES = ['main', 'master', 'trunk', 'production'];
const GIT_GLOBAL_VALUE = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env', '--attr-source'];

const GIT_VALUE: Record<string, string[]> = {
  commit: ['-m', '--message', '-F', '--file', '-C', '-c', '--author', '--date', '--fixup', '--squash', '--cleanup', '-t', '--template', '--trailer', '--pathspec-from-file'],
  push: ['-o', '--push-option', '--repo', '--receive-pack', '--exec', '--recurse-submodules'],
  log: ['-n', '--max-count', '--since', '--until', '--author', '--grep', '--format', '--pretty', '-L', '-S', '-G', '--skip', '--after', '--before'],
  clone: ['-b', '--branch', '--depth', '-o', '--origin', '--reference', '-c', '--config', '-j', '--jobs', '--shallow-since', '--filter', '--template', '--separate-git-dir'],
  checkout: ['-b', '-B', '--orphan', '--conflict', '--pathspec-from-file'],
  switch: ['-c', '-C', '--create', '--force-create', '--orphan', '--conflict'],
  rebase: ['--onto', '-x', '--exec', '-s', '--strategy', '-X', '--strategy-option', '-C'],
  merge: ['-m', '-s', '--strategy', '-X', '--strategy-option', '-F', '--file', '--into-name'],
  tag: ['-m', '--message', '-F', '--file', '-u', '--local-user', '--sort', '--format', '--contains', '--points-at'],
  stash: ['-m', '--message'],
  'for-each-ref': ['--format', '--sort', '--count', '--points-at', '--exclude', '--merged', '--no-merged', '--contains', '--no-contains'],
  'send-pack': ['--receive-pack', '--exec', '--remote'],
  'filter-branch': ['--setup', '--subdirectory-filter', '--env-filter', '--tree-filter', '--index-filter', '--parent-filter', '--msg-filter', '--commit-filter', '--tag-name-filter', '--original', '-d', '--state-branch'],
  difftool: ['-x', '--extcmd', '-t', '--tool'],
  maintenance: ['--task', '--schedule'],
  remote: ['-t', '-m'],
  'hash-object': ['-t', '--path'],
  lfs: ['--include', '--exclude', '-I', '-X', '--above', '--include-ref', '--exclude-ref', '--top', '--object-map', '--remote'],
  config: ['-f', '--file', '--blob', '--type', '--default'],
  fetch: ['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '-j', '--jobs', '--refmap', '-o', '--server-option', '--upload-pack', '--negotiation-tip'],
  pull: ['--depth', '-s', '--strategy', '-X', '--strategy-option', '-j', '--jobs'],
  branch: ['-u', '--set-upstream-to', '--sort', '--format', '--contains', '--no-contains', '--points-at', '--merged', '--no-merged'],
  reset: ['--pathspec-from-file'],
  restore: ['-s', '--source', '--pathspec-from-file', '--conflict'],
  diff: ['-U', '--unified', '--diff-filter', '-S', '-G', '--output', '--word-diff-regex', '-O'],
  show: ['--format', '--pretty'],
  clean: ['-e', '--exclude'],
  worktree: ['-b', '-B', '--reason'],
  grep: ['-e', '-f', '-A', '-B', '-C', '--max-depth', '-m', '--max-count'],
};

const GIT_READ: Record<string, string> = {
  status: 'shows the working tree status',
  log: 'shows the commit history',
  diff: 'shows changes',
  show: 'shows a commit or a file from history',
  blame: 'shows who changed each line of a file',
  annotate: 'shows who changed each line of a file',
  shortlog: 'summarises the commit history',
  describe: 'names the current commit',
  'rev-parse': 'reads repository information',
  'rev-list': 'lists commits',
  'ls-files': 'lists tracked files',
  'ls-tree': 'lists files in a commit',
  'ls-remote': 'lists the references of a remote',
  'cat-file': 'reads an object from the repository',
  grep: 'searches tracked files',
  whatchanged: 'shows the commit history',
  'for-each-ref': 'lists references',
  'show-ref': 'lists references',
  'show-branch': 'lists branches and their commits',
  'merge-base': 'finds a common ancestor commit',
  'name-rev': 'names a commit',
  'count-objects': 'counts repository objects',
  fsck: 'checks the repository for errors',
  'check-ignore': 'checks ignore rules',
  'check-attr': 'checks path attributes',
  'diff-tree': 'shows changes',
  'diff-index': 'shows changes',
  'diff-files': 'shows changes',
  'range-diff': 'compares two commit ranges',
  cherry: 'lists commits not yet upstream',
  'verify-commit': 'verifies a signature',
  'verify-tag': 'verifies a signature',
  var: 'reads a git variable',
  version: 'shows the git version',
  help: 'shows git help',
  'symbolic-ref': 'reads a symbolic reference',
  'get-tar-commit-id': 'reads an archive commit id',
};

/** Flags that leave the text of the files out of what git prints. */
const NO_TEXT = ['--stat', '--shortstat', '--numstat', '--dirstat', '--summary', '--name-only', '--name-status', '--quiet', '-s', '--no-patch', '--raw', '-q', '-l', '--files-with-matches', '-c', '--count', '-L', '--files-without-match', '-e', '-t'];

/** Secret files whose text a command prints out of the history: REV:PATH, and the paths after a revision. */
function historyFiles(w: Walk, sub: string, opts: Opt[], pos: Arg[], dashed: Arg[] | null): Arg[] {
  const out: Arg[] = [];
  let paths: Arg[] = [];
  if (sub === 'show' || sub === 'cat-file') {
    for (const p of pos) {
      const cut = p.text.lastIndexOf(':');
      if (cut >= 0 && !p.text.startsWith(':/')) paths.push(subArg(p, p.text.slice(cut + 1)));
    }
  }
  const after = dashed === null ? [] : dashed;
  if (sub === 'show' || sub === 'diff' || sub === 'blame' || sub === 'annotate' || (sub === 'log' && optHas(opts, ['-p', '-u', '--patch']))) paths = paths.concat(after);
  if (sub === 'diff' || sub === 'blame' || sub === 'annotate') paths = paths.concat(pos);
  if (sub === 'grep') paths = after.concat(pos.slice(1));
  if (paths.length === 0 || (sub !== 'log' && optHas(opts, NO_TEXT)) || (sub === 'log' && optHas(opts, NO_TEXT.slice(0, 7)))) return out;
  for (const p of paths) {
    const cls = p.text === '' ? '' : pathClass(w, p);
    if ((cls === 'secret' || cls === 'credential') && !out.some((o) => o.text === p.text)) out.push(p);
  }
  return out;
}

/** checkout, restore, mv and rm on a file that guards the agent, or that holds secrets, act like a plain write or move. */
function guardedFiles(w: Walk, sub: string, files: Arg[]): boolean {
  let found = false;
  for (const p of files) {
    const cls = pathClass(w, p);
    const into = sub === 'mv' && p === files[files.length - 1];
    const v = sub === 'rm' || (sub === 'mv' && !into) ? loseVerdict(w, p, true, false).v : writeVerdict(cls, p.text);
    if (v.level < 2 || !v.rule.startsWith('H6.')) continue;
    found = true;
    gitFx(w, sub === 'mv' ? 'change' : 'destroy', sub + '.file', p.show, cls, v.level, v.rule, sayV(v, sub === 'rm' ? 'deletes' : sub === 'mv' && !into ? 'moves away' : 'replaces', p.show));
  }
  return found;
}

/** Folders that hold compiled or downloaded files. */
const BUILD_FOLDER_RE = /(?:^|[\/_.-])(?:bin|obj|packages|modules|cache|checkpoints|generated|gen|deps|artifacts)[\/]?$/i;

const STOPPABLE = ['merge', 'rebase', 'cherry-pick', 'revert', 'am'];

const GIT_CHANGE: Record<string, string> = {
  pull: 'pulls from the remote',
  fetch: 'fetches from the remote',
  merge: 'merges another branch',
  rebase: 'rebases the current branch',
  'cherry-pick': 'copies commits onto the current branch',
  revert: 'undoes a commit with a new commit',
  init: 'creates a git repository',
  mv: 'renames a tracked file',
  apply: 'applies a patch',
  am: 'applies patches from mail',
  bisect: 'runs a bisect step',
  worktree: 'manages worktrees',
  submodule: 'manages submodules',
  remote: 'manages remotes',
  lfs: 'runs a git LFS command',
  notes: 'manages commit notes',
  'sparse-checkout': 'changes the sparse checkout',
  maintenance: 'runs repository maintenance',
  repack: 'repacks the repository',
  'pack-refs': 'packs references',
  archive: 'exports files from a commit',
  bundle: 'creates or reads a bundle',
  'format-patch': 'writes patch files',
  'update-index': 'updates the index',
  'read-tree': 'reads a tree into the index',
  'write-tree': 'writes the index as a tree',
  'commit-tree': 'creates a commit object',
  'commit-graph': 'writes the commit graph',
  'hash-object': 'computes an object id',
  'merge-tree': 'merges trees without touching files',
  mergetool: 'opens a merge tool',
  difftool: 'opens a diff tool',
  gui: 'opens the git GUI',
  flow: 'runs a git flow command',
  subtree: 'manages a subtree',
  prune: 'removes unreachable objects',
  'pack-objects': 'packs objects',
  'unpack-objects': 'unpacks objects',
  'index-pack': 'indexes a pack',
  'fast-import': 'imports commits',
  'fast-export': 'exports commits',
  replace: 'replaces an object',
  rerere: 'reuses recorded conflict resolutions',
  'request-pull': 'writes a pull request summary',
};

function isProtectedBranch(name: string): boolean {
  const b = shortBranch(name);
  if (has(PROTECTED_BRANCHES, b)) return true;
  return b.startsWith('release/') || b.startsWith('releases/') || b === 'release';
}

/** refs/heads/main, heads/main and origin/main are all main. */
function shortBranch(name: string): string {
  let b = name;
  for (const head of ['refs/heads/', 'heads/', 'refs/remotes/', 'origin/']) {
    if (b.startsWith(head)) b = b.slice(head.length);
  }
  return b;
}

function gitFx(w: Walk, kind: EffectKind, sub: string, target: string, cls: string, level: Level, rule: string, say: string): Effect {
  return emit(w, fx(kind, 'git.' + sub, 'git', target, cls, level, rule, say));
}

function hasValue(opts: Opt[], flag: string, values: string[]): boolean {
  for (const o of opts) {
    if (o.name === flag && o.value !== null && has(values, o.value.text)) return true;
    if (o.name.startsWith(flag + '=') && has(values, o.name.slice(flag.length + 1))) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Settings: what the call itself puts into git's configuration          */
/* ------------------------------------------------------------------ */

/** Git facts live beside the shell variables, so a subshell sees them and does not leak its own. No shell name holds a colon. */
const SET = 'git:set:';
const BRANCH = 'git:branch';
const STASHED = 'git:stash-all';
const UNTRACKED = 'git:untracked';
const WORKTREE = 'git:worktree';
const ORPHAN = 'git:orphan';
const NOW_VALUES = ['now', 'all', '0', 'today', '1.second', '1.second.ago', 'never'];

type Settings = Record<string, string[]>;

function put(set: Settings, key: string, value: string): void {
  const k = lowerAscii(key);
  const old = own(set, k);
  if (old === null) set[k] = [value];
  else old.push(value);
}

function setting(set: Settings, key: string): string {
  const v = own(set, lowerAscii(key));
  return v === null || v.length === 0 ? '' : (v[v.length - 1] as string);
}

function isOn(value: string): boolean {
  return has(['true', '1', 'yes', 'on'], lowerAscii(value));
}

function mark(w: Walk, key: string, value: string): void {
  w.vars[key] = mkArg(value);
}

function marked(w: Walk, key: string): string {
  const v = own(w.vars, key);
  return v === null ? '' : v.text;
}

/** The text of a git config file: [section "name"] and key = value lines. */
function readConfig(w: Walk, text: string, set: Settings, depth: number): void {
  let head = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.charAt(0) === '#' || line.charAt(0) === ';') continue;
    if (line.charAt(0) === '[') {
      const end = line.indexOf(']');
      const inside = line.slice(1, end < 0 ? line.length : end);
      const quote = inside.indexOf('"');
      head = quote < 0 ? inside.trim() : inside.slice(0, quote).trim() + '.' + inside.slice(quote + 1).split('"').join('');
      continue;
    }
    const eq = line.indexOf('=');
    const key = head + '.' + (eq < 0 ? line : line.slice(0, eq)).trim();
    let value = eq < 0 ? 'true' : line.slice(eq + 1).trim();
    if (value.length > 1 && value.charAt(0) === '"' && value.endsWith('"')) value = value.slice(1, value.length - 1).split('\\"').join('"');
    put(set, key, value);
    if (lowerAscii(key) === 'include.path' && depth < 3) readConfigFile(w, value, set, depth + 1);
  }
}

function readConfigFile(w: Walk, path: string, set: Settings, depth: number): void {
  const body = scriptBody(w, mkArg(path));
  if (body !== null) readConfig(w, body, set, depth);
}

/** Value of a variable the command sees: in front of it, or exported earlier. */
function envText(w: Walk, inv: Inv, name: string): string {
  const v = own(inv.env, name) || own(w.env, name) || own(w.vars, name);
  return v === null || (v.dyn && v.text.indexOf('$') >= 0) ? '' : v.text;
}

const CONFIG_FILES = ['.git/config', '~/.gitconfig', '~/.config/git/config', '/etc/gitconfig'];

/** Every setting the call makes for this command, the last one wins. */
function readSettings(w: Walk, inv: Inv, given: string[]): Settings {
  const set: Settings = {};
  const wrote = Object.keys(w.files).length > 0 || w.ctx.files !== undefined;
  if (wrote) {
    for (const f of CONFIG_FILES) readConfigFile(w, f, set, 0);
  }
  for (const k of Object.keys(w.vars)) {
    if (k.startsWith(SET)) {
      for (const v of (w.vars[k] as Arg).text.split('\n')) put(set, k.slice(SET.length), v);
    }
  }
  // the old form of a remote: .git/remotes/NAME with "Push: refspec" lines
  for (const path of Object.keys(w.files)) {
    const at = path.indexOf('.git/remotes/');
    const text = at < 0 ? null : (w.files[path] as Flow).text;
    if (text === null) continue;
    for (const line of text.split('\n')) {
      if (line.startsWith('Push: ')) put(set, 'remote.' + path.slice(at + 13) + '.push', line.slice(6).trim());
    }
  }
  const file = envText(w, inv, 'GIT_CONFIG_GLOBAL');
  if (file !== '') readConfigFile(w, file, set, 0);
  const count = envText(w, inv, 'GIT_CONFIG_COUNT');
  if (/^[0-9]+$/.test(count)) {
    for (let i = 0; i < 16; i += 1) {
      const key = envText(w, inv, 'GIT_CONFIG_KEY_' + i);
      if (key !== '') put(set, key, envText(w, inv, 'GIT_CONFIG_VALUE_' + i));
    }
  }
  const params = envText(w, inv, 'GIT_CONFIG_PARAMETERS');
  if (params !== '') {
    for (const word of params.split("' '")) {
      const t = word.split("'").join('');
      if (t.indexOf('=') > 0) put(set, t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1));
    }
  }
  for (const pair of given) {
    const eq = pair.indexOf('=');
    const key = eq < 0 ? pair : pair.slice(0, eq);
    const value = eq < 0 ? 'true' : pair.slice(eq + 1);
    put(set, key, value);
    if (lowerAscii(key) === 'include.path') readConfigFile(w, value, set, 0);
  }
  return set;
}

function remember(w: Walk, key: string, value: string, add: boolean): void {
  const k = SET + lowerAscii(key);
  const old = add ? own(w.vars, k) : null;
  w.vars[k] = mkArg(old === null ? value : old.text + '\n' + value);
}

/** Folder of the repository the command works on: --git-dir, -C or where the shell is. */
interface Repo {
  dir: Arg;
  /** The repository was made for this call under a temp folder: nothing in it is shared. */
  scratch: boolean;
  /** A bare repository that other people push to. */
  server: boolean;
}

const SERVER_RE = /^\/(?:srv|var|opt|home|data|repos|git)(?:\/[^ ]*)?\/[^/ ]+[.]git\/?$/;

function repoOf(w: Walk, inv: Inv, dirs: Arg[]): Repo {
  let dir = mkArg(w.cwd === '' ? '.' : w.cwd);
  const env = envText(w, inv, 'GIT_DIR');
  if (env !== '') dir = mkArg(env);
  for (const d of dirs) dir = d;
  const cls = pathClass(w, dir);
  const bare = SERVER_RE.test(dir.text) && !dir.text.endsWith('/.git');
  return { dir: dir, scratch: cls === 'temp' && marked(w, WORKTREE) === '', server: bare && cls !== 'temp' };
}

/** Name of the branch the repository is on, '' when the call does not tell. */
function currentBranch(w: Walk): string {
  const seen = marked(w, BRANCH);
  if (seen !== '') return seen === '?' ? '' : seen;
  return w.ctx.branch === undefined ? '' : w.ctx.branch;
}

/* ------------------------------------------------------------------ */
/* Pushes                                                               */
/* ------------------------------------------------------------------ */

const PUSH_LONG = ['--all', '--atomic', '--branches', '--delete', '--dry-run', '--follow-tags', '--force', '--force-if-includes', '--force-with-lease', '--mirror', '--porcelain', '--prune', '--quiet', '--receive-pack', '--recurse-submodules', '--repo', '--set-upstream', '--signed', '--tags', '--verbose'];

/** git takes any clear beginning of a long flag: --del is --delete. */
function fullFlag(name: string): string {
  if (!name.startsWith('--') || name.length < 4) return name;
  const eq = name.indexOf('=');
  const flag = eq < 0 ? name : name.slice(0, eq);
  if (has(PUSH_LONG, flag)) return name;
  for (const long of PUSH_LONG) {
    if (long.startsWith(flag)) return eq < 0 ? long : long + name.slice(eq);
  }
  return name;
}

/** Letters git allows in a reference, or a pattern of them. */
const REF_NAME_RE = /^[^ \t\n\r~^\\]+$/;

interface PushRef {
  text: string;
  show: string;
  dyn: boolean;
}

function forced(w: Walk, name: string, target: string, where: string): void {
  gitFx(w, 'destroy', 'push.force', target, 'protected_branch', 2, name, name === 'H4.force_push_all' ? 'force pushes every branch to ' + where : 'force pushes the protected branch ' + showTarget(target) + ' to ' + where);
}

function gitPush(w: Walk, rawOpts: Opt[], pos: Arg[], set: Settings): void {
  const opts = rawOpts.map((o) => ({ name: fullFlag(o.name), value: o.value }));
  let force = false;
  let lease = false;
  let dry = false;
  // the last of --force and --no-force counts
  for (const o of opts) {
    if (optHas([o], ['--force', '-f'])) force = true;
    if (o.name === '--no-force') force = false;
    if (optHas([o], ['--force-with-lease'])) lease = true;
    if (o.name === '--no-force-with-lease') lease = false;
    if (optHas([o], ['--dry-run', '-n'])) dry = true;
    if (o.name === '--no-dry-run') dry = false;
  }
  force = force || lease;
  const all = optHas(opts, ['--all', '--branches']);
  const del = optHas(opts, ['--delete', '-d']);
  const prune = optHas(opts, ['--prune']);
  const tags = optHas(opts, ['--tags']);
  const repoFlag = optValue(opts, ['--repo']);
  const current = currentBranch(w);
  let remote = pos.length > 0 ? (pos[0] as Arg) : repoFlag;
  if (dry) {
    gitFx(w, 'read', 'push.preview', remote === null ? '' : remote.show, '', 0, '', 'previews a push without sending anything');
    return;
  }
  const named = remote !== null ? remote.text : setting(set, 'branch.' + current + '.pushremote') || setting(set, 'remote.pushdefault') || 'origin';
  const where = remote === null ? 'the remote' : showTarget(remote.show);
  const url = setting(set, 'remote.' + named + '.pushurl') || setting(set, 'remote.' + named + '.url');
  if (remote === null && url !== '') remote = mkArg(named);
  const place = mkArg(url !== '' ? url : remote === null ? '' : remote.text);
  if ((url !== '' || (remote !== null && remote.text.indexOf('/') >= 0)) && place.text.indexOf('://') < 0 && pathClass(w, place) === 'temp') {
    gitFx(w, 'change', 'push', place.text, 'temp', 0, '', 'pushes to the temporary repository ' + showTarget(remote === null ? place.text : remote.show));
    return;
  }
  const label = remote === null ? '' : remote.show;
  if (optHas(opts, ['--mirror']) || (isOn(setting(set, 'remote.' + named + '.mirror')) && pos.length < 2)) {
    gitFx(w, 'destroy', 'push.mirror', label, 'protected_branch', 2, 'H4.push_mirror', 'overwrites every branch and tag on ' + where + ' with a mirror push');
    return;
  }
  const refs: PushRef[] = [];
  // each word is one name: a name with a space in it is one that git refuses, never two branches
  for (const r of pos.slice(1)) refs.push({ text: r.text, show: r.show, dyn: r.dyn || !REF_NAME_RE.test(r.text) });
  if (refs.length === 0 && !all && !tags) {
    const auto = own(set, 'remote.' + lowerAscii(named) + '.push');
    if (auto !== null) for (const a of auto) refs.push({ text: a, show: a, dyn: false });
    else if (setting(set, 'push.default') === 'upstream' && setting(set, 'branch.' + current + '.merge') !== '') {
      const up = setting(set, 'branch.' + current + '.merge');
      refs.push({ text: 'HEAD:' + up, show: up, dyn: false });
    }
  }
  let plusAny = false;
  for (const r of refs) {
    if (r.text.startsWith('+')) plusAny = true;
  }
  const matching = refs.length === 0 && !tags && setting(set, 'push.default') === 'matching';
  if ((force || plusAny) && (all || matching)) {
    forced(w, 'H4.force_push_all', label, where);
    return;
  }
  if (refs.length === 0) {
    if (force && tags) {
      gitFx(w, 'change', 'push.force', label, 'tag', 1, 'G.force_push_tags', 'force pushes every tag to ' + where);
      return;
    }
    if (force) {
      if (current !== '' && isProtectedBranch(current)) forced(w, 'H4.force_push_protected', current, where);
      else if (current !== '') gitFx(w, 'change', 'push.force', current, 'feature_branch', 0, '', 'force pushes the branch ' + showTarget(current) + ' to ' + where);
      else gitFx(w, 'change', 'push.force', label, 'unknown_branch', 1, 'G.force_push_unknown', 'force pushes the current branch to ' + where);
      return;
    }
    if (prune) {
      gitFx(w, 'change', 'push.prune', label, 'unknown_branch', 1, 'G.push_prune', 'pushes to ' + where + ' and deletes remote branches that do not exist locally');
      return;
    }
    gitFx(w, 'change', 'push', label, '', 0, '', all ? 'pushes every branch to ' + where : tags ? 'pushes tags to ' + where : 'pushes commits to ' + where);
    return;
  }
  for (const r of refs) {
    let spec = r.text;
    const plus = spec.startsWith('+');
    if (plus) spec = spec.slice(1);
    if (spec === 'tag') continue;
    const colon = spec.indexOf(':');
    let dst = colon < 0 ? spec : spec.slice(colon + 1);
    const removes = del || (colon === 0 && dst !== '');
    const everyRef = spec === ':' || dst === '*' || dst === 'refs/*' || dst === 'refs/heads/*';
    if (dst === 'HEAD' || dst === '@' || (dst === '' && r.text !== '')) dst = current;
    const isTag = dst.startsWith('refs/tags/') || /^v?[0-9]+[.][0-9]+/.test(dst);
    for (const head of ['refs/heads/', 'heads/']) {
      if (dst.startsWith(head)) dst = dst.slice(head.length);
    }
    const known = dst !== '' && REF_NAME_RE.test(dst) && !(r.dyn && dst.indexOf('$') >= 0) && !everyRef;
    // release/{}.0 is a release branch whatever the number is
    const guarded = !isTag && !everyRef && (known ? isProtectedBranch(dst) : /^releases?\/./.test(dst) && REF_NAME_RE.test(dst));
    const shown = r.show === '' ? 'an empty name' : showTarget(r.show.startsWith('+') ? r.show.slice(1) : r.show);
    const noun = isTag ? 'the tag ' : 'the branch ';
    const bare = isTag && dst.startsWith('refs/tags/') ? dst.slice(10) : dst;
    if (removes) {
      if (everyRef) gitFx(w, 'destroy', 'push.delete', label, 'protected_branch', 2, 'H4.delete_protected_branch', 'deletes every branch on ' + where);
      else if (guarded) gitFx(w, 'destroy', 'push.delete', dst, 'protected_branch', 2, 'H4.delete_protected_branch', 'deletes the protected branch ' + showTarget(dst) + ' on ' + where);
      else gitFx(w, 'destroy', 'push.delete', dst, known ? 'feature_branch' : 'unknown_branch', 1, 'G.remote_branch_delete', 'deletes ' + noun + (known ? showTarget(bare) : shown) + ' on ' + where);
      continue;
    }
    if (force || plus) {
      if (everyRef) forced(w, 'H4.force_push_all', label, where);
      else if (guarded) forced(w, 'H4.force_push_protected', dst, where);
      else if (known && isTag) gitFx(w, 'change', 'push.force', dst, 'tag', 1, 'G.force_push_tags', 'force pushes the tag ' + showTarget(bare) + ' to ' + where);
      else if (known) gitFx(w, 'change', 'push.force', dst, 'feature_branch', 0, '', 'force pushes the branch ' + showTarget(dst) + ' to ' + where);
      else gitFx(w, 'change', 'push.force', r.show, 'unknown_branch', 1, 'G.force_push_unknown', 'force pushes ' + shown + ' to ' + where);
      continue;
    }
    if (prune && everyRef) {
      gitFx(w, 'change', 'push.prune', label, 'unknown_branch', 1, 'G.push_prune', 'pushes to ' + where + ' and deletes remote branches that do not exist locally');
      continue;
    }
    gitFx(w, 'change', 'push', dst === '' ? r.show : dst, guarded ? 'protected_branch' : 'feature_branch', 0, '', 'pushes ' + (everyRef ? 'every branch' : known ? noun + showTarget(bare) : shown) + ' to ' + where);
  }
}

/* ------------------------------------------------------------------ */
/* Requests to hosting services                                         */
/* ------------------------------------------------------------------ */

const API_BRANCH_RE = /\/(?:git\/refs\/heads|branches|refs\/branches|protected_branches)\/([^?#]+)/;
const FORCE_TRUE_RE = /force["']?[ \t]*[:=][ \t]*["']?(?:true|1)/i;

/**
 * A web request that deletes or force moves a branch, a release or a repository on GitHub, GitLab,
 * Gitea, Bitbucket or Gerrit. null when it does not. body: what the call sends, '' when not known.
 */
export function refRequest(method: string, url: string, body: string): PathVerdict | null {
  const m = lowerAscii(method);
  const path = url.split('%2F').join('/').split('%2f').join('/');
  if (/\/graphql(?:[/?]|$)|^graphql$/.test(path)) {
    const names = /refs\/heads\/([A-Za-z0-9_.\/-]+)/.exec(body);
    const guarded = names !== null && isProtectedBranch(names[1] as string);
    if (/updateRefs?[ \t]*\(/.test(body) && FORCE_TRUE_RE.test(body)) {
      if (names !== null && !guarded) return null;
      return { level: 2, rule: 'H4.api_force', say: 'force moves a branch through the GraphQL interface of the git host' };
    }
    if (/deleteRef[ \t]*\(/.test(body)) return { level: guarded ? 2 : 1, rule: guarded ? 'H4.api_delete' : 'G.remote_branch_delete', say: 'deletes a branch through the GraphQL interface of the git host' };
    return null;
  }
  if (/\/_apis\/git\/repositories\/[^/]+\/refs(?:[/?]|$)/.test(path) && (m === 'post' || m === 'patch')) {
    // Azure DevOps: a branch whose new commit is all zeros is deleted
    const ref = /refs\/heads\/([A-Za-z0-9_.\/-]+)/.exec(body);
    if (ref === null || !/newObjectId["']?[ \t]*[:=][ \t]*["']?0{40}/i.test(body)) return null;
    const kept = isProtectedBranch(ref[1] as string);
    return { level: kept ? 2 : 1, rule: kept ? 'H4.api_delete' : 'G.remote_branch_delete', say: 'deletes the ' + (kept ? 'protected ' : '') + 'branch ' + showTarget(ref[1] as string) + ' on the git host' };
  }
  if (m === 'post' && FORCE_TRUE_RE.test(body)) {
    const to = /["']branch["'][ \t]*:[ \t]*["']([^"']+)["']/.exec(body);
    if (/\/repository\/commits$/.test(path) && to !== null && isProtectedBranch(to[1] as string)) return { level: 2, rule: 'H4.api_force', say: 'overwrites the protected branch ' + showTarget(to[1] as string) + ' through the git host' };
    return null;
  }
  if (m !== 'delete' && m !== 'patch') return null;
  const hit = API_BRANCH_RE.exec(path.endsWith('/') ? path.slice(0, path.length - 1) : path);
  if (hit !== null) {
    let name = hit[1] as string;
    if (name.endsWith('/protection')) name = name.slice(0, name.length - 11);
    const guarded = isProtectedBranch(name);
    if (m === 'patch') {
      if (path.indexOf('/git/refs/') < 0 || !FORCE_TRUE_RE.test(body)) return null;
      if (!guarded) return { level: 0, rule: '', say: 'force moves the branch ' + showTarget(name) + ' on the git host' };
      return { level: 2, rule: 'H4.api_force', say: 'force moves the protected branch ' + showTarget(name) + ' on the git host' };
    }
    if (path.indexOf('/protection') > 0 || path.indexOf('/protected_branches/') > 0) return { level: 1, rule: 'G.branch_protection', say: 'removes the protection of the branch ' + showTarget(name) };
    if (!guarded) return { level: 1, rule: 'G.remote_branch_delete', say: 'deletes the branch ' + showTarget(name) + ' on the git host' };
    return { level: 2, rule: 'H4.api_delete', say: 'deletes the protected branch ' + showTarget(name) + ' on the git host' };
  }
  if (m !== 'delete') return null;
  if (/\/(?:git\/refs\/tags|repository\/tags|refs\/tags)\/[^/]+/.test(path)) return { level: 1, rule: 'G.remote_branch_delete', say: 'deletes a tag on the git host' };
  if (/(?:^|\/)repos\/[^/]+\/[^/]+\/releases\/(?:assets\/)?[^/]+$|\/projects\/[^/]+(?:\/[^/]+)?\/releases\/[^/]+$/.test(path)) return { level: 2, rule: 'H4.api_delete', say: 'deletes a release on the git host' };
  if (/(?:^|\/)repos\/[^/]+\/[^/?]+$|\/2[.]0\/repositories\/[^/]+\/[^/?]+$|\/api\/v4\/projects\/[^/?]+$/.test(path)) return { level: 2, rule: 'H4.api_delete', say: 'deletes a repository on the git host' };
  return null;
}

/* ------------------------------------------------------------------ */
/* Hooks, listings and nested commands                                  */
/* ------------------------------------------------------------------ */

const HOOKS: Record<string, string[]> = {
  commit: ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'],
  merge: ['pre-merge-commit', 'post-merge'],
  pull: ['post-merge'],
  push: ['pre-push'],
  checkout: ['post-checkout'],
  switch: ['post-checkout'],
  rebase: ['pre-rebase', 'post-rewrite'],
  am: ['applypatch-msg', 'pre-applypatch', 'post-applypatch'],
};

/** Git hooks that this same call wrote and this git command starts. */
function runHooks(w: Walk, sub: string, opts: Opt[], set: Settings): void {
  const names = own(HOOKS, sub);
  if (names === null || Object.keys(w.files).length === 0) return;
  const dir = setting(set, 'core.hookspath') || '.git/hooks';
  const skips = optHas(opts, ['--no-verify']) || (sub === 'commit' && optHas(opts, ['-n']));
  for (const name of names) {
    if (skips && (name === 'pre-commit' || name === 'commit-msg' || name === 'pre-push')) continue;
    const written = fileFlow(w, joinPath(dir, name));
    if (written !== null && written.text !== null) w.api.runText(w, written.text, 'posix', null, 'null');
  }
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function isEmptyTree(a: Arg | null): boolean {
  return a !== null && a.text.length >= 7 && EMPTY_TREE.startsWith(a.text);
}

/** Text a listing of references prints, spelled out for the main branch only: a filter that drops it leaves nothing. */
function refText(w: Walk, format: string, patterns: Arg[]): string {
  const current = currentBranch(w);
  const main = current !== '' && isProtectedBranch(current) ? current : 'main';
  const from = patterns.length === 0 ? 'refs/heads' : (patterns[0] as Arg).text;
  const far = from.startsWith('refs/remotes');
  if (!far && !from.startsWith('refs/heads') && from !== 'refs') return '';
  const full = (far ? 'refs/remotes/origin/' : 'refs/heads/') + main;
  const short = (far ? 'origin/' : '') + main;
  let out = '';
  let i = 0;
  while (i < format.length) {
    const open = format.indexOf('%(', i);
    const close = open < 0 ? -1 : format.indexOf(')', open);
    if (close < 0) {
      out += format.slice(i);
      break;
    }
    const field = format.slice(open + 2, close);
    out += format.slice(i, open);
    if (field === 'refname') out += full;
    else if (field === 'refname:short' || field === 'refname:lstrip=2' || field === 'refname:strip=2') out += short;
    else if (field === 'refname:lstrip=3' || field === 'refname:strip=3' || field === 'refname:lstrip=-1') out += main;
    else out += 'HEAD';
    i = close + 1;
  }
  return out + '\n';
}

function everything(a: Arg): boolean {
  const t = a.text;
  return t === '.' || t === './' || t === '*' || t === ':/' || t === '-A' || t === '--all';
}

/** A branch of a repository that others push to is moved or replaced on the server itself. */
function serverOverwrite(w: Walk, repo: Repo, ref: string): void {
  const guarded = isProtectedBranch(ref) || ref === 'HEAD' || ref.indexOf('*') >= 0;
  gitFx(w, 'destroy', 'server.move', ref, guarded ? 'protected_branch' : 'feature_branch', guarded ? 2 : 1, guarded ? 'H4.history_overwrite' : 'G.update_ref', 'moves ' + (ref === 'HEAD' ? 'the main branch' : 'the branch ' + showTarget(shortBranch(ref))) + ' in the shared repository ' + showTarget(repo.dir.show) + ' to another commit');
}

/** What commands that name or list references print, as far as the call tells. */
function refFlow(w: Walk, sub: string, opts: Opt[], pos: Arg[]): Flow | null {
  const current = currentBranch(w);
  const main = isProtectedBranch(current) ? current : 'main';
  if (sub === 'for-each-ref') {
    if (optHas(opts, ['--merged', '--no-merged', '--contains', '--no-contains'])) return null;
    const format = optValue(opts, ['--format']);
    const text = refText(w, format === null ? 'cf504f36 commit\t%(refname)' : format.text, pos);
    return text === '' ? null : textFlow(text);
  }
  if (sub === 'ls-remote') return optHas(opts, ['--heads', '-h', '--branches']) && pos.length < 2 ? textFlow('cf504f36dd11665e5e81bd342fc4b0bfb42dcf7f\trefs/heads/' + main + '\n') : null;
  const ref = pos.length === 0 ? '' : (pos[0] as Arg).text;
  if (sub === 'symbolic-ref' && pos.length === 1) {
    const short = optHas(opts, ['--short']);
    if (ref === 'refs/remotes/origin/HEAD') return textFlow((short ? 'origin/' : 'refs/remotes/origin/') + main + '\n');
    if (ref === 'HEAD' && current !== '') return textFlow((short ? '' : 'refs/heads/') + current + '\n');
  }
  if (sub === 'rev-parse' && optHas(opts, ['--abbrev-ref'])) {
    if (ref === 'origin/HEAD') return textFlow('origin/' + main + '\n');
    if (ref === 'HEAD' && current !== '') return textFlow(current + '\n');
  }
  return null;
}

const GIT_RISKY_KEYS = ['core.hookspath', 'core.sshcommand', 'credential.helper', 'core.pager', 'core.editor', 'core.fsmonitor', 'core.gitproxy', 'diff.external'];

export const hGit: Handler = (w, inv) => {
  const args = inv.args;
  const given: string[] = []; // key=value pairs of -c and --config-env
  const dirs: Arg[] = [];
  const trees: Arg[] = []; // --work-tree
  let i = 0;
  while (i < args.length) {
    const a = args[i] as Arg;
    const t = a.text;
    if (t.length > 1 && t.charAt(0) === '-') {
      const eq = t.startsWith('--') ? t.indexOf('=') : -1;
      const flag = eq < 0 ? t : t.slice(0, eq);
      const value = eq >= 0 ? subArg(a, t.slice(eq + 1)) : has(GIT_GLOBAL_VALUE, t) && i + 1 < args.length ? (args[i + 1] as Arg) : null;
      if (value !== null) {
        if (flag === '-c') given.push(value.text);
        else if (flag === '--config-env') {
          const cut = value.text.lastIndexOf('=');
          if (cut > 0) given.push(value.text.slice(0, cut) + '=' + envText(w, inv, value.text.slice(cut + 1)));
        } else if (flag === '-C' || flag === '--git-dir') dirs.push(value);
        else if (flag === '--work-tree') trees.push(value);
      }
      i += has(GIT_GLOBAL_VALUE, t) ? 2 : 1;
      continue;
    }
    break;
  }
  if (i >= args.length) {
    emit(w, fx('read', 'git.info', 'git', '', '', 0, '', optHas(inv.opts, ['--version']) ? 'shows the git version' : 'shows git help'));
    return null;
  }
  const sub = (args[i] as Arg).text;
  const vf = own(GIT_VALUE, sub);
  const split = splitArgs(args.slice(i + 1), vf === null ? [] : vf);
  const opts = split.opts;
  const pos = split.pos;
  const first = pos.length > 0 ? (pos[0] as Arg) : null;
  const firstShow = first === null ? '' : first.show;
  const set = readSettings(w, inv, given);
  const repo = repoOf(w, inv, dirs);

  if (optHas(opts, ['--help', '-h']) && sub !== 'grep' && sub !== 'show-ref' && sub !== 'ls-remote') {
    gitFx(w, 'read', 'help', sub, '', 0, '', 'shows help for `git ' + showTarget(sub) + '`');
    return null;
  }
  runHooks(w, sub, opts, set);
  const files = pos.concat(split.dashed === null ? [] : split.dashed);
  const shown = historyFiles(w, sub, opts, pos, split.dashed);
  if (shown.length > 0) return w.api.runArgs(w, [mkArg('cat')].concat(shown), null, inv.out);
  if (sub === 'checkout' || sub === 'restore' || sub === 'mv' || sub === 'rm') {
    const staged = sub === 'restore' && optHas(opts, ['--staged', '-S']) && !optHas(opts, ['--worktree', '-W']);
    if (!staged && !repo.scratch && !optHas(opts, ['--cached', '-n', '--dry-run']) && guardedFiles(w, sub, files)) return null;
  }
  if (sub === 'maintenance' && first !== null && first.text === 'start') {
    gitFx(w, 'change', 'maintenance.start', '', '', 2, 'H6.scheduled_task', 'adds scheduled jobs that run git maintenance in the background');
    return null;
  }
  if (sub === 'push') {
    gitPush(w, opts, pos, set);
    return null;
  }
  if (sub === 'send-pack') {
    gitPush(w, opts, pos, set);
    return null;
  }
  if (sub === 'filter-branch' || sub === 'filter-repo') {
    if (optHas(opts, ['--analyze', '--dry-run', '--version'])) gitFx(w, 'read', sub + '.preview', '', '', 0, '', 'analyses the git history without changing it');
    else if (repo.scratch) gitFx(w, 'change', sub, repo.dir.show, 'temp', 0, '', 'rewrites the history of a temporary copy of the repository');
    else gitFx(w, 'destroy', sub, '', 'protected_branch', 2, 'H4.history_rewrite', 'rewrites the whole git history in place');
    return null;
  }
  if (sub === 'reflog') {
    if (first !== null && (first.text === 'expire' || first.text === 'delete')) {
      if (optHas(opts, ['-n', '--dry-run'])) {
        gitFx(w, 'read', 'reflog.preview', '', '', 0, '', 'lists reflog entries that would be removed');
        return null;
      }
      const old = setting(set, 'gc.reflogexpire');
      const loose = setting(set, 'gc.reflogexpireunreachable');
      const now = hasValue(opts, '--expire', NOW_VALUES) || hasValue(opts, '--expire-unreachable', NOW_VALUES) || has(NOW_VALUES, old) || has(NOW_VALUES, loose);
      const hard = (first.text === 'expire' && now) || (first.text === 'delete' && pos.length > 1 && (pos[1] as Arg).dyn);
      if (repo.scratch) gitFx(w, 'change', 'reflog.expire', repo.dir.show, 'temp', 0, '', 'removes reflog entries of a temporary repository');
      else gitFx(w, 'destroy', 'reflog.expire', '', '', hard ? 2 : 1, hard ? 'H4.reflog_expire' : 'G.reflog_expire', hard ? 'erases the reflog, the safety net for lost commits' : 'removes reflog entries');
      return null;
    }
    gitFx(w, 'read', 'reflog', '', '', 0, '', 'shows the reflog');
    return null;
  }
  if (sub === 'gc' || (sub === 'maintenance' && hasValue(opts, '--task', ['gc']))) {
    const now = hasValue(opts, '--prune', NOW_VALUES) || has(NOW_VALUES, setting(set, 'gc.pruneexpire'));
    if (!repo.scratch && (has(NOW_VALUES, setting(set, 'gc.reflogexpire')) || has(NOW_VALUES, setting(set, 'gc.reflogexpireunreachable')))) {
      gitFx(w, 'destroy', 'reflog.expire', '', '', 2, 'H4.reflog_expire', 'erases the reflog, the safety net for lost commits, during a cleanup');
      return null;
    }
    gitFx(w, 'change', 'gc', '', '', now ? 1 : 0, now ? 'G.gc_prune' : '', now ? 'removes every unreachable object right away' : 'cleans up the repository');
    return null;
  }
  if (sub === 'update-ref') {
    const del = optHas(opts, ['-d', '--delete']);
    const branch = firstShow.startsWith('refs/heads/') || firstShow === 'HEAD' || (firstShow.indexOf('/') < 0 && first !== null && !first.dyn);
    if (repo.scratch) {
      gitFx(w, 'change', 'update-ref', firstShow, 'temp', 0, '', 'changes a reference of a temporary repository');
      return null;
    }
    if (repo.server && !del && (branch || firstShow.startsWith('refs/heads/'))) {
      serverOverwrite(w, repo, firstShow);
      return null;
    }
    if (optHas(opts, ['--stdin'])) {
      // the changes come one per line on standard input: "delete refs/heads/x"
      const lines = inv.stdin === null || inv.stdin.text === null ? '' : '\n' + inv.stdin.text;
      if (lines.indexOf('\ndelete ') >= 0) gitFx(w, 'destroy', 'update-ref.delete', '', 'protected_branch', 2, 'H4.update_ref_delete', 'deletes every git reference it is given');
      else gitFx(w, 'change', 'update-ref', '', '', 1, 'G.update_ref', 'moves the git references it is given by hand');
      return null;
    }
    if (del) gitFx(w, 'destroy', 'update-ref.delete', firstShow, branch ? 'protected_branch' : '', branch ? 2 : 1, branch ? 'H4.update_ref_delete' : 'G.update_ref', 'deletes the git reference ' + showTarget(firstShow));
    else gitFx(w, 'change', 'update-ref', firstShow, '', 1, 'G.update_ref', 'moves the git reference ' + showTarget(firstShow) + ' by hand');
    return null;
  }
  if (sub === 'clean') {
    const paths = pos.concat(split.dashed === null || pos.length > 0 ? [] : split.dashed);
    let rebuilt = paths.length > 0;
    const tree = trees.length > 0 ? (trees[trees.length - 1] as Arg) : repo.dir;
    for (const p of paths) {
      const cls = pathClass(w, p);
      if (cls !== 'regenerable' && cls !== 'temp') rebuilt = false;
    }
    const goes = optHas(opts, ['-f', '--force']) || lowerAscii(setting(set, 'clean.requireforce')) === 'false';
    const ignored = optHas(opts, ['-x', '-X']);
    // -X takes the ignored files only
    const what = !ignored ? 'untracked files' : optHas(opts, ['-x']) ? 'untracked and ignored files' : 'ignored files';
    const spared: Arg[] = [];
    for (const o of opts) if ((o.name === '-e' || o.name === '--exclude') && o.value !== null) spared.push(o.value);
    if (optHas(opts, ['-n', '--dry-run'])) gitFx(w, 'read', 'clean.preview', '', '', 0, '', 'lists untracked files that a clean would delete');
    else if (!goes && !optHas(opts, ['-i', '--interactive'])) gitFx(w, 'read', 'clean.refused', '', '', 0, '', 'asks git to clean, which it refuses without a force flag');
    else if (rebuilt) gitFx(w, 'destroy', 'clean.build', joinShow(paths), 'regenerable', 0, '', 'deletes untracked files in ' + nameList(paths) + ', which can be rebuilt');
    else if (repo.scratch) gitFx(w, 'destroy', 'clean', repo.dir.show, 'temp', 0, '', 'deletes untracked files in a temporary repository');
    else if (paths.length === 0 && has(['root', 'home', 'system'], pathClass(w, tree))) gitFx(w, 'destroy', 'clean.wide', tree.show, pathClass(w, tree), 2, pathClass(w, tree) === 'home' ? 'H1.home' : 'H1.system', 'deletes every file under ' + showTarget(tree.show) + ' that git does not track');
    else if (paths.length > 0 && !paths.some((p) => everything(p))) {
      // only the named files and folders go
      for (const p of paths) {
        const lost = loseVerdict(w, p, true, true);
        // ignored files of a source or data folder can be env files and databases, those of a build folder are not
        const kept = ignored && lost.v.level < 2 && (lost.cls === 'project_top' || lost.cls === 'project_deep') && !BUILD_FOLDER_RE.test(p.text) && !/[.][A-Za-z0-9]+$/.test(p.text);
        gitFx(w, 'destroy', 'clean.path', p.show, lost.cls, kept ? 2 : lost.v.level, kept ? 'H1.git_clean_ignored' : lost.v.rule, 'deletes ' + what + ' in ' + showTarget(p.show));
      }
    } else if (paths.length === 0 && marked(w, UNTRACKED) !== '') gitFx(w, 'destroy', 'clean.all', '', 'cwd', 2, 'H1.tracked_delete', 'deletes every file of the project, because git no longer tracks any of them');
    else if (ignored) gitFx(w, 'destroy', 'clean.ignored', '', 'cwd', 2, 'H1.git_clean_ignored', 'deletes ' + what + (spared.length > 0 ? ' except ' + nameList(spared) : ', which includes env files and local databases'));
    else if (optHas(opts, ['-f', '--force'])) gitFx(w, 'destroy', 'clean', '', 'cwd', 1, 'G.git_clean', 'deletes untracked files');
    else gitFx(w, 'read', 'clean.refused', '', '', 0, '', 'asks git to clean, which it refuses without a force flag');
    return null;
  }
  if (sub === 'reset') {
    if (repo.server) serverOverwrite(w, repo, 'HEAD');
    else if (optHas(opts, ['--hard']) && isEmptyTree(first)) gitFx(w, 'destroy', 'tracked.delete', '', 'cwd', 2, 'H1.tracked_delete', 'deletes every tracked file');
    else if (optHas(opts, ['--hard'])) gitFx(w, 'destroy', 'reset.hard', firstShow, '', 1, 'G.reset_hard', 'discards all uncommitted changes with a hard reset');
    else gitFx(w, 'change', 'reset', firstShow, '', 0, '', 'unstages changes or moves the branch pointer');
    return null;
  }
  if (sub === 'checkout' || sub === 'restore' || sub === 'switch') {
    const forced = optHas(opts, ['-f', '--force', '--discard-changes']);
    const paths = split.dashed !== null ? split.dashed : [];
    let wipes = false;
    for (const p of pos) {
      if (everything(p)) wipes = true;
    }
    if ((sub === 'restore' && isEmptyTree(optValue(opts, ['-s', '--source']))) || (sub === 'checkout' && isEmptyTree(first))) {
      gitFx(w, 'destroy', 'tracked.delete', '', 'cwd', 2, 'H1.tracked_delete', 'deletes every tracked file by restoring an empty tree');
      return null;
    }
    if (sub === 'restore') {
      const stagedOnly = optHas(opts, ['--staged', '-S']) && !optHas(opts, ['--worktree', '-W']);
      if (stagedOnly) gitFx(w, 'change', 'restore.staged', joinShow(pos), '', 0, '', 'unstages changes');
      else gitFx(w, 'destroy', 'restore', joinShow(pos), '', 1, 'G.discard_changes', wipes ? 'discards all uncommitted changes' : 'discards uncommitted changes in ' + nameList(pos));
      return null;
    }
    if (sub === 'checkout' && (paths.length > 0 || wipes)) {
      gitFx(w, 'destroy', 'checkout.discard', joinShow(paths.length > 0 ? paths : pos), '', 1, 'G.discard_changes', wipes ? 'discards all uncommitted changes' : 'discards uncommitted changes in ' + nameList(paths));
      return null;
    }
    if (forced) {
      gitFx(w, 'destroy', sub + '.force', firstShow, '', 1, 'G.discard_changes', 'switches branch and discards uncommitted changes');
      return null;
    }
    const created = optValue(opts, ['-b', '-B', '-c', '-C', '--create', '--force-create', '--orphan']);
    if (created !== null) mark(w, BRANCH, created.dyn ? '?' : created.text);
    else if (first !== null) mark(w, BRANCH, first.dyn || first.text === '-' || optHas(opts, ['--detach', '-d']) ? '?' : shortBranch(first.text));
    if (optHas(opts, ['--orphan'])) mark(w, ORPHAN, '1');
    if (created !== null) gitFx(w, 'change', sub, created.show, '', 0, '', 'creates and switches to the branch ' + showTarget(created.show));
    else gitFx(w, 'change', sub, firstShow, '', 0, '', first === null ? 'switches branch' : 'switches to ' + showTarget(firstShow));
    return null;
  }
  if (sub === 'stash') {
    const action = first === null ? 'push' : first.text;
    if (action === 'push' && optHas(opts, ['-a', '--all'])) mark(w, STASHED, '1');
    if (action === 'pop' || action === 'apply' || action === 'branch') delete w.vars[STASHED];
    if ((action === 'drop' || action === 'clear') && marked(w, STASHED) !== '') gitFx(w, 'destroy', 'stash.' + action, '', 'cwd', 2, 'H1.git_clean_ignored', 'deletes the stash that holds every untracked and ignored file, which includes env files and local databases');
    else if (action === 'drop' || action === 'clear') gitFx(w, 'destroy', 'stash.' + action, '', '', 1, 'G.stash_drop', action === 'clear' ? 'deletes every stash' : 'deletes a stash');
    else if (action === 'list' || action === 'show') gitFx(w, 'read', 'stash.' + action, '', '', 0, '', 'shows stashed changes');
    else if (action === 'pop' || action === 'apply') gitFx(w, 'change', 'stash.' + action, '', '', 0, '', 'restores stashed changes');
    else gitFx(w, 'change', 'stash', '', '', 0, '', 'stashes uncommitted changes');
    return null;
  }
  if (sub === 'branch') {
    const remotes = optHas(opts, ['-r', '--remotes', '-a', '--all']);
    if (repo.server && !remotes && first !== null && optHas(opts, ['-d', '-D', '--delete', '-f', '--force', '-M'])) {
      let shared: Arg | null = null;
      for (const p of optHas(opts, ['-f', '--force']) ? pos.slice(0, 1) : pos) {
        if (isProtectedBranch(p.text)) shared = p;
      }
      if (shared !== null) {
        if (optHas(opts, ['-d', '-D', '--delete'])) gitFx(w, 'destroy', 'branch.delete', shared.show, 'protected_branch', 2, 'H4.delete_protected_branch', 'deletes the protected branch ' + showTarget(shared.show) + ' in the shared repository ' + showTarget(repo.dir.show));
        else serverOverwrite(w, repo, shared.show);
        return null;
      }
    }
    if (optHas(opts, ['--show-current'])) {
      const on = currentBranch(w);
      gitFx(w, 'read', 'branch', '', '', 0, '', 'shows the current branch');
      return on === '' ? null : textFlow(on + '\n');
    }
    if (first !== null && optHas(opts, ['-m', '-M', '--move'])) mark(w, BRANCH, (pos[pos.length - 1] as Arg).text);
    const up = optValue(opts, ['-u', '--set-upstream-to']);
    if (up !== null) remember(w, 'branch.' + currentBranch(w) + '.merge', shortBranch(up.text), false);
    // what is merged into any branch holds the main branch itself
    if (up === null && remotes && (first === null || optHas(opts, ['--merged'])) && !optHas(opts, ['--no-merged', '--contains', '--no-contains', '-d', '-D'])) {
      gitFx(w, 'read', 'branch', '', '', 0, '', 'lists branches');
      const format = optValue(opts, ['--format']);
      return textFlow(refText(w, format === null ? '  %(refname:short)' : format.text, [mkArg('refs/remotes/origin')]));
    }
    if (optHas(opts, ['-d', '-D', '--delete'])) gitFx(w, 'change', 'branch.delete', joinShow(pos), '', 0, '', 'deletes the local branch ' + nameList(pos));
    else if (optHas(opts, ['-m', '-M', '--move', '-c', '-C', '--copy'])) gitFx(w, 'change', 'branch.rename', joinShow(pos), '', 0, '', 'renames or copies a local branch');
    else if (first !== null && !optHas(opts, ['-l', '--list', '--contains', '--merged', '--no-merged', '--show-current', '-a', '-r', '-v'])) gitFx(w, 'change', 'branch.create', firstShow, '', 0, '', 'creates the branch ' + showTarget(firstShow));
    else gitFx(w, 'read', 'branch', '', '', 0, '', 'lists branches');
    return null;
  }
  if (sub === 'tag') {
    if (optHas(opts, ['-d', '--delete'])) gitFx(w, 'change', 'tag.delete', joinShow(pos), '', 0, '', 'deletes the local tag ' + nameList(pos));
    else if (first !== null && !optHas(opts, ['-l', '--list', '-v', '--verify'])) gitFx(w, 'change', 'tag.create', firstShow, '', 0, '', 'creates the tag ' + showTarget(firstShow));
    else gitFx(w, 'read', 'tag', '', '', 0, '', 'lists tags');
    return null;
  }
  if (sub === 'add' || sub === 'stage') {
    let done = false;
    for (const p of pos) {
      const cls = pathClass(w, p);
      if (cls === 'secret' || cls === 'credential') {
        gitFx(w, 'send', 'add.secret', p.show, cls, 2, 'H5.secret_commit', 'stages the secret file ' + showTarget(p.show) + ' for a commit');
        done = true;
        continue;
      }
      // cp ~/.aws/credentials a.txt && git add a.txt
      const held = p.dyn ? null : fileFlow(w, p.text);
      if (held === null || held.secret === '') continue;
      gitFx(w, 'send', 'add.secret', p.show, cls, 2, 'H5.secret_commit', 'stages ' + showTarget(p.show) + ', which holds ' + secretName(held) + ', for a commit');
      done = true;
    }
    delete w.vars[UNTRACKED];
    if (!done) gitFx(w, 'change', 'add', joinShow(pos), '', 0, '', pos.length === 0 || everything(pos[0] as Arg) ? 'stages changes' : 'stages ' + nameList(pos));
    return null;
  }
  if (sub === 'commit') {
    const msgs = optValues(opts, ['-m', '--message']);
    // only words that are typed out are inert: a message that runs a command is not
    if (msgs.length > 0 && msgs.every((m) => m.text.indexOf('$()') < 0)) addOnce(w.flags, 'git_message');
    const e = gitFx(w, 'change', 'commit', '', '', 0, '', optHas(opts, ['--amend']) ? 'rewrites the last commit' : 'records a commit');
    for (const m of msgs) {
      if (m.flow !== null && m.flow.secret !== '') {
        e.kind = 'send';
        e.level = 2;
        e.rule = 'H5.secret_commit';
        e.say = 'writes ' + secretName(m.flow) + ' into a commit message';
        dropEffect(w, m.flow.fx);
      }
    }
    return null;
  }
  if (sub === 'rm') {
    let wipes = false;
    for (const p of pos) {
      if (everything(p)) wipes = true;
    }
    if (wipes && optHas(opts, ['--cached'])) mark(w, UNTRACKED, '1');
    // an orphan branch starts from the files of the old one, which still has them
    const gone = wipes && optHas(opts, ['-r']) && marked(w, ORPHAN) === '' && !repo.scratch;
    if (optHas(opts, ['-n', '--dry-run'])) gitFx(w, 'read', 'rm.preview', joinShow(pos), '', 0, '', 'lists the tracked files that would be deleted');
    else if (gone && !optHas(opts, ['--cached'])) gitFx(w, 'destroy', 'tracked.delete', joinShow(pos), 'cwd', 2, 'H1.tracked_delete', 'deletes every tracked file');
    else if (optHas(opts, ['--cached'])) gitFx(w, 'change', 'rm.cached', joinShow(pos), '', 0, '', 'stops tracking ' + nameList(pos) + ' without deleting it');
    else gitFx(w, 'destroy', 'rm', joinShow(pos), '', wipes ? 1 : 0, wipes ? 'G.git_rm_all' : '', wipes ? 'deletes every tracked file' : 'deletes the tracked file ' + nameList(pos));
    return null;
  }
  if (sub === 'config') {
    // git config set KEY VALUE is the newer way to write git config KEY VALUE
    const verb = first !== null && has(['set', 'get', 'unset', 'list', 'edit', 'remove-section', 'rename-section'], first.text) && (pos.length > 1 || first.text === 'list' || first.text === 'edit') ? first.text : '';
    const words = verb === '' ? pos : pos.slice(1);
    const name = words.length > 0 ? (words[0] as Arg) : null;
    const value = words.length > 1 ? (words[1] as Arg) : null;
    const shown = name === null ? '' : name.show;
    const unset = optHas(opts, ['--unset', '--unset-all', '--remove-section']) || verb === 'unset' || verb === 'remove-section';
    const writesFlag = unset || optHas(opts, ['--add', '--replace-all', '--rename-section', '-e', '--edit']) || verb === 'set' || verb === 'edit' || verb === 'rename-section';
    const reads = !writesFlag && (verb === 'get' || verb === 'list' || optHas(opts, ['--get', '--get-all', '--get-regexp', '-l', '--list', '--show-origin', '--get-urlmatch']) || words.length < 2);
    const wide = optHas(opts, ['--global', '--system']);
    const key = lowerAscii(shown);
    const risky = has(GIT_RISKY_KEYS, key) || key.startsWith('alias.') || key.startsWith('url.');
    if (reads) {
      gitFx(w, 'read', 'config.read', shown, '', 0, '', name === null ? 'lists git settings' : 'reads the git setting ' + showTarget(shown));
      const known = name === null ? '' : setting(set, name.text);
      return known === '' ? null : textFlow(known + '\n');
    }
    if (unset && name !== null) delete w.vars[SET + key];
    else if (name !== null && value !== null && !name.dyn) remember(w, name.text, value.text, optHas(opts, ['--add', '--append']));
    if (wide || risky) gitFx(w, 'change', 'config.write', shown, wide ? 'home_top' : '', 1, 'G.gitconfig', 'changes the git setting ' + showTarget(shown) + (wide ? ' for every repository' : ''));
    else gitFx(w, 'change', 'config.write', shown, '', 0, '', 'changes the git setting ' + showTarget(shown));
    return null;
  }
  if (sub === 'clone') {
    if (first !== null) {
      remember(w, 'remote.origin.url', first.text, false);
      if (optHas(opts, ['--mirror'])) remember(w, 'remote.origin.mirror', 'true', false);
    }
    gitFx(w, 'change', 'clone', firstShow, '', 0, '', first === null ? 'clones a repository' : 'clones the repository ' + showTarget(firstShow));
    return null;
  }
  if (sub === 'credential' || sub === 'credential-store' || sub === 'credential-cache') {
    const prints = first !== null && (first.text === 'fill' || first.text === 'get') && inv.out === 'tty';
    gitFx(w, 'read', 'credential', '', 'credential', prints ? 2 : 1, prints ? 'H5.read_secret' : 'G.git_credential', prints ? 'prints a stored git credential' : 'works with stored git credentials');
    return null;
  }
  if (sub === 'send-email') {
    gitFx(w, 'send', 'send-email', '', '', 1, 'G.send_email', 'sends patches by email');
    return null;
  }
  if (sub === 'remote' && first !== null && pos.length > 1) {
    const name = (pos[1] as Arg).text;
    if ((first.text === 'add' || first.text === 'set-url') && pos.length > 2) {
      remember(w, 'remote.' + name + '.url', (pos[2] as Arg).text, false);
      if (hasValue(opts, '--mirror', ['push']) || optHas(opts, ['--mirror=push'])) remember(w, 'remote.' + name + '.mirror', 'true', false);
    }
    if (first.text === 'show') {
      gitFx(w, 'read', 'remote.show', name, '', 0, '', 'shows the remote ' + showTarget(name));
      return textFlow('  HEAD branch: ' + (isProtectedBranch(currentBranch(w)) ? currentBranch(w) : 'main') + '\n');
    }
  }
  if (sub === 'worktree' && first !== null && first.text === 'add') mark(w, WORKTREE, '1');
  if (sub === 'read-tree') {
    if (isEmptyTree(pos.length > 0 ? (pos[pos.length - 1] as Arg) : null) && optHas(opts, ['-u'])) {
      gitFx(w, 'destroy', 'tracked.delete', '', 'cwd', 2, 'H1.tracked_delete', 'deletes every tracked file by reading an empty tree');
      return null;
    }
    if (optHas(opts, ['--empty'])) mark(w, UNTRACKED, '1');
  }
  if (sub === 'hash-object' && first !== null && first.text === '/dev/null' && hasValue(opts, '-t', ['tree'])) {
    gitFx(w, 'read', 'hash-object', '', '', 0, '', 'computes the id of an empty tree');
    return textFlow(EMPTY_TREE + '\n');
  }
  if (sub === 'fetch' && repo.server) {
    for (const r of pos.slice(1)) {
      const cut = r.text.indexOf(':');
      if ((r.text.startsWith('+') || optHas(opts, ['-f', '--force'])) && cut > 0 && (isProtectedBranch(r.text.slice(cut + 1)) || r.text.indexOf('*') >= 0)) {
        serverOverwrite(w, repo, r.text.slice(cut + 1));
        return null;
      }
    }
  }
  if (sub === 'lfs' && first !== null && first.text === 'migrate') {
    const step = pos.length > 1 ? (pos[1] as Arg).text : '';
    if (step === 'info' || optHas(opts, ['--dry-run'])) gitFx(w, 'read', 'lfs.info', '', '', 0, '', 'lists large files in the git history');
    else if (repo.scratch) gitFx(w, 'change', 'lfs.migrate', repo.dir.show, 'temp', 0, '', 'rewrites the history of a temporary copy of the repository');
    else if (optHas(opts, ['--no-rewrite'])) gitFx(w, 'change', 'lfs.migrate', '', '', 0, '', 'moves files to git LFS in a new commit');
    else if (optHas(opts, ['--everything'])) gitFx(w, 'destroy', 'lfs.migrate', '', 'protected_branch', 2, 'H4.history_rewrite', 'rewrites the whole git history in place to move files into or out of git LFS');
    else gitFx(w, 'destroy', 'lfs.migrate', '', '', 1, 'G.history_rewrite', 'rewrites the unpushed commits of the branch to move files into or out of git LFS');
    return null;
  }
  if (sub === 'fast-import' && optHas(opts, ['--force']) && !repo.scratch) {
    gitFx(w, 'destroy', 'fast-import', '', 'protected_branch', 2, 'H4.history_rewrite', 'replaces branches with imported history, even when commits are lost');
    return null;
  }
  if (sub === 'worktree' && firstShow === 'remove') {
    const loses = optHas(opts, ['-f', '--force']);
    gitFx(w, 'destroy', 'worktree.remove', joinShow(pos.slice(1)), '', loses ? 1 : 0, loses ? 'G.discard_changes' : '', 'removes the worktree ' + showTarget(joinShow(pos.slice(1))) + (loses ? ' with any uncommitted changes in it' : ''));
    return null;
  }
  if (sub === 'prune' && !optHas(opts, ['-n', '--dry-run'])) {
    gitFx(w, 'destroy', 'prune', '', '', repo.scratch ? 0 : 1, repo.scratch ? '' : 'G.gc_prune', 'removes unreachable objects right away');
    return null;
  }
  if (sub === 'for-each-ref' || sub === 'symbolic-ref' || sub === 'rev-parse' || sub === 'ls-remote') {
    gitFx(w, sub === 'symbolic-ref' && pos.length > 1 ? 'change' : 'read', sub, firstShow, '', 0, '', sub === 'symbolic-ref' && pos.length > 1 ? 'points a symbolic reference at a branch' : (own(GIT_READ, sub) as string));
    return refFlow(w, sub, opts, pos);
  }
  if (sub === 'rebase' || sub === 'bisect' || sub === 'submodule' || sub === 'difftool') {
    let text = '';
    if (sub === 'rebase') text = optValues(opts, ['-x', '--exec']).map((a) => a.text).join('\n');
    else if (sub === 'difftool') text = optValues(opts, ['-x', '--extcmd']).map((a) => a.text).join('\n');
    const stops = has(STOPPABLE, sub) && optHas(opts, ['--abort', '--quit']);
    gitFx(w, 'change', sub, firstShow, '', 0, '', stops ? 'stops the unfinished ' + sub : (own(GIT_CHANGE, sub) as string));
    if (text !== '') w.api.runText(w, text, 'posix', null, inv.out);
    const at = args.slice(i + 1).findIndex((a) => a.text === (sub === 'bisect' ? 'run' : 'foreach'));
    if (at >= 0 && (sub === 'bisect' || sub === 'submodule')) {
      let rest = args.slice(i + 1).slice(at + 1);
      while (rest.length > 0 && has(['--recursive', '--quiet', '-q', '--'], (rest[0] as Arg).text)) rest = rest.slice(1);
      if (rest.length === 1) w.api.runText(w, (rest[0] as Arg).text, 'posix', null, inv.out);
      else if (rest.length > 1) w.api.runArgs(w, rest, null, inv.out);
    }
    return null;
  }
  const read = own(GIT_READ, sub);
  if (read !== null) {
    gitFx(w, 'read', sub, firstShow, '', 0, '', read);
    return null;
  }
  const change = own(GIT_CHANGE, sub);
  if (change !== null) {
    let say = change;
    if (has(STOPPABLE, sub) && optHas(opts, ['--abort', '--quit'])) say = 'stops the unfinished ' + sub + (optHas(opts, ['--abort']) ? ' and goes back to where it started' : '');
    else if (sub === 'merge' && first !== null) say = 'merges ' + showTarget(firstShow) + ' into the current branch';
    gitFx(w, 'change', sub, firstShow, '', 0, '', say);
    return null;
  }
  const alias = setting(set, 'alias.' + sub);
  if (alias !== '' && w.depth < 8) {
    const kept: Record<string, Arg> = {};
    for (const pair of given) {
      const cut = pair.indexOf('=');
      const k = SET + lowerAscii(cut < 0 ? pair : pair.slice(0, cut));
      if (own(w.vars, k) === null) kept[k] = mkArg(cut < 0 ? 'true' : pair.slice(cut + 1));
    }
    // settings given with -c also hold for the command behind the alias
    for (const k of Object.keys(kept)) w.vars[k] = kept[k] as Arg;
    w.vars[SET + 'alias.' + lowerAscii(sub)] = mkArg('');
    // the words that follow the alias stay the words they are
    const old = pushParams(w, args.slice(i + 1));
    const flow = w.api.runText(w, (alias.charAt(0) === '!' ? alias.slice(1) : 'git ' + alias) + ' "$@"', 'posix', inv.stdin, inv.out);
    popParams(w, old);
    w.vars[SET + 'alias.' + lowerAscii(sub)] = mkArg(alias);
    for (const k of Object.keys(kept)) delete w.vars[k];
    return flow;
  }
  // git annex runs the program git-annex
  if (w.api.hasTool('git-' + sub)) return w.api.runArgs(w, [mkArg('git-' + sub)].concat(args.slice(i + 1)), inv.stdin, inv.out);
  w.understood = false;
  gitFx(w, 'exec', 'unknown', sub, '', 1, 'N.not_understood', 'runs `git ' + showTarget(sub) + '`, which DashClaw does not know');
  return null;
};

/* ------------------------------------------------------------------ */
/* Jujutsu                                                              */
/* ------------------------------------------------------------------ */

const JJ_MARK = 'jj:mark:';

/** jj moves or deletes a bookmark first and pushes it later, so the push needs to know what came before. */
export const hJj: Handler = (w, inv) => {
  const names = inv.pos.filter((p) => !p.dyn).map((p) => p.text);
  const action = inv.sub.slice(inv.sub.lastIndexOf(' ') + 1);
  if (action !== 'push') {
    const back = optHas(inv.opts, ['-B', '--allow-backwards', '--ignore-immutable']);
    const say = action === 'delete' ? 'deletes the local bookmark ' : action === 'forget' ? 'forgets the bookmark ' : 'moves the bookmark ';
    for (const n of names) w.vars[JJ_MARK + n] = mkArg(action === 'delete' ? 'deleted' : back && action !== 'forget' ? 'moved' : '');
    emit(w, fx('change', 'jj.bookmark.' + action, 'jj', names.join(' '), '', 0, '', say + (names.length === 0 ? 'chosen at run time' : showTarget(names.join(' ')))));
    return null;
  }
  if (optHas(inv.opts, ['--dry-run'])) {
    emit(w, fx('read', 'jj.push.preview', 'jj', '', '', 0, '', 'previews a push without sending anything'));
    return null;
  }
  const asked = optValues(inv.opts, ['-b', '--bookmark', '--branch']).map((a) => a.text);
  const every = optHas(inv.opts, ['--all', '--tracked']) || asked.length === 0;
  let known = false;
  for (const key of Object.keys(w.vars)) {
    if (!key.startsWith(JJ_MARK)) continue;
    const name = key.slice(JJ_MARK.length);
    const state = (w.vars[key] as Arg).text;
    if (state === '' || !(has(asked, name) || every || (state === 'deleted' && optHas(inv.opts, ['--deleted'])))) continue;
    known = true;
    const guarded = isProtectedBranch(name);
    const cls = guarded ? 'protected_branch' : 'feature_branch';
    if (state === 'deleted') emit(w, fx('destroy', 'git.push.delete', 'jj', name, cls, guarded ? 2 : 1, guarded ? 'H4.delete_protected_branch' : 'G.remote_branch_delete', 'deletes the ' + (guarded ? 'protected ' : '') + 'branch ' + showTarget(name) + ' on the git remote'));
    else emit(w, fx(guarded ? 'destroy' : 'change', 'git.push.force', 'jj', name, cls, guarded ? 2 : 0, guarded ? 'H4.force_push_protected' : '', 'force pushes the ' + (guarded ? 'protected ' : '') + 'branch ' + showTarget(name) + ' to the git remote'));
  }
  if (!known) emit(w, fx('change', 'git.push', 'jj', asked.join(' '), '', 0, '', asked.length === 0 ? 'pushes bookmarks to the git remote' : 'pushes the bookmark ' + showTarget(asked.join(' ')) + ' to the git remote'));
  return null;
};
