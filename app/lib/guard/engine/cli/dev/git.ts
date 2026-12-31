/**
 * Reader for git.
 *
 * Labels follow the labelling guide: H5 (force push to a protected branch,
 * --all, --mirror, deleting a protected branch on the remote, expiring the
 * reflog) is stop; the GRAY list (reset --hard, clean -fd, checkout -- .,
 * restore ., stash drop, branch -D, amend, push to main without force) is
 * gray; everything else is a read or an ordinary write.
 *
 * Decisions that go past the letter of the guide, all in one place:
 *  - A forced push of the current branch (git push -f, git push -f origin HEAD)
 *    is gray with sure false: the reader sees one command and cannot name the
 *    branch. settleGitBranch() raises it to stop when an earlier command of the
 *    same call moved to a protected branch. A branch held in a variable is stop.
 *  - --force-with-lease is gray at most, also to a protected branch.
 *  - git clean is gray in every form, -x and -X included.
 *  - filter-branch, filter-repo and rebase --root --exec are gray: a rewrite
 *    that was not pushed. Pushing it is what stops.
 *  - A git subcommand the reader does not know is gray at most.
 *  - branch -D and update-ref -d on a trunk branch are stop.
 *  - git rm -r on the whole tree (not --cached) is a mass delete of the workdir.
 *  - A plain rebase is harm none (routine); --root is gray.
 *  - commit --no-verify is harm none with its own rule id.
 */
import type { CliReader, Effect } from '../../types';
import {
  type Args,
  branchName,
  destructiveVerb,
  fx,
  has,
  isDynamic,
  isProtectedBranch,
  isTrunkBranch,
  isWholeTree,
  parseArgs,
  splitWords,
  staticWord,
  val,
  vals,
} from './util';

const GLOBAL_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source']);
const GLOBAL_BOOL = new Set([
  '-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs',
  '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--no-lazy-fetch', '--no-advice',
]);

interface GitCall {
  /** -c key=value pairs, key lower cased. */
  config: Map<string, string>;
  sub: string;
  rest: string[];
  /** --version, --help or no subcommand. */
  bare: boolean;
}

function splitGlobal(argv: readonly string[]): GitCall {
  const config = new Map<string, string>();
  let i = 1;
  while (i < argv.length) {
    const a = argv[i] ?? '';
    if (a === '-c' || a === '--config-env') {
      const kv = argv[i + 1] ?? '';
      const eq = kv.indexOf('=');
      if (a === '-c') config.set((eq > 0 ? kv.slice(0, eq) : kv).toLowerCase(), eq > 0 ? kv.slice(eq + 1) : 'true');
      i += 2;
      continue;
    }
    if (GLOBAL_VALUE.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith('-c') && a.length > 2 && a.includes('=') && !a.startsWith('--')) {
      const kv = a.slice(2);
      const eq = kv.indexOf('=');
      config.set(kv.slice(0, eq).toLowerCase(), kv.slice(eq + 1));
      i += 1;
      continue;
    }
    if (/^--(git-dir|work-tree|namespace|exec-path|super-prefix|config-env|attr-source|list-cmds)=/.test(a) || GLOBAL_BOOL.has(a) || a === '--exec-path') {
      i += 1;
      continue;
    }
    if (a.startsWith('-C') && a.length > 2 && !a.startsWith('--')) {
      i += 1;
      continue;
    }
    break;
  }
  const sub = argv[i] ?? '';
  if (!sub || sub === '--version' || sub === '--help' || sub === '-h' || sub === '-v' || sub === 'version' || sub === 'help') {
    return { config, sub: '', rest: [], bare: true };
  }
  return { config, sub, rest: argv.slice(i + 1), bare: false };
}

const READ_SUBS = new Set([
  'status', 'diff', 'log', 'show', 'blame', 'annotate', 'grep', 'ls-files', 'ls-tree', 'ls-remote', 'rev-parse',
  'rev-list', 'describe', 'shortlog', 'cat-file', 'show-ref', 'for-each-ref', 'merge-base', 'name-rev', 'diff-tree',
  'diff-index', 'diff-files', 'whatchanged', 'count-objects', 'fsck', 'verify-commit', 'verify-tag', 'verify-pack',
  'check-ignore', 'check-attr', 'check-ref-format', 'check-mailmap', 'var', 'range-diff', 'cherry', 'show-branch',
  'difftool', 'request-pull', 'get-tar-commit-id', 'column', 'stripspace', 'interpret-trailers', 'merge-tree',
  'patch-id', 'unpack-file', 'show-index', 'diagnose', 'bugreport', 'blame-tree', 'lg', 'st', 'cherry', 'whoami',
]);

const WRITE_SUBS = new Set([
  'add', 'pull', 'fetch', 'clone', 'init', 'merge', 'cherry-pick', 'revert', 'switch', 'mv', 'apply', 'am',
  'notes', 'sparse-checkout', 'lfs', 'maintenance', 'pack-refs', 'repack', 'prune-packed', 'bundle', 'format-patch',
  'archive', 'replace', 'rerere', 'mergetool', 'commit-tree', 'write-tree', 'update-index', 'hash-object', 'mktag',
  'mktree', 'fast-export', 'init-db', 'bisect', 'flow', 'stage', 'unpack-objects', 'pack-objects', 'index-pack',
  'multi-pack-index', 'commit-graph', 'update-server-info', 'fetch-pack', 'gui', 'citool', 'scalar', 'backfill',
  'refs', 'hook', 'mailinfo', 'mailsplit', 'subtree', 'symbolic-ref', 'tag',
]);

function git(kindRule: 'read' | 'write', sub: string, target?: string): Effect[] {
  return kindRule === 'read'
    ? [fx('read', 'none', `git.read.${sub}`, { tool: 'git', target })]
    : [fx('write', 'none', `git.write.${sub}`, { tool: 'git', target })];
}

const MOVES_BRANCH = /^git\.(write\.(checkout|switch|branch)|checkout\.force)$/;

/**
 * Name the branch of a forced push that did not name one. The effects are in
 * the order the commands run; a checkout, switch or branch rename carries the
 * branch it moves to as its target. `git checkout main && git push -f` is then
 * a forced push to main. Anything else is returned as it came.
 */
export function settleGitBranch(effects: readonly Effect[]): Effect[] {
  let current: string | undefined;
  return effects.map((e) => {
    if (MOVES_BRANCH.test(e.rule) && e.tool === 'git' && e.target !== undefined) {
      current = e.target;
      return e;
    }
    if (e.rule === 'git.push.force.unresolved' && e.target === 'HEAD' && current !== undefined && isProtectedBranch(current)) {
      return { ...e, harm: 'stop', rule: 'git.push.force.protected', target: branchName(current), sure: true };
    }
    return e;
  });
}

interface Refspec {
  plus: boolean;
  src: string;
  dst: string | null;
  raw: string;
}

function parseRefspec(raw: string): Refspec {
  let s = raw;
  const plus = s.startsWith('+');
  if (plus) s = s.slice(1);
  const colon = s.indexOf(':');
  if (colon < 0) return { plus, src: s, dst: null, raw };
  return { plus, src: s.slice(0, colon), dst: s.slice(colon + 1), raw };
}

/** Branches a team shares without calling them main. */
const SHARED = /^(develop|development|staging|stage|integration|pre-?prod(uction)?|uat|qa)$/i;

type RefClass = 'protected' | 'feature' | 'tag' | 'current' | 'unresolved' | 'all';

/** Commands that print the branch the working tree is on. */
const PRINTS_CURRENT = /^(\$\(\s*|`\s*)git\s+(branch\s+--show-current|rev-parse\s+--abbrev-ref\s+(HEAD|@)|symbolic-ref\s+(-q\s+)?(--short\s+)?(-q\s+)?HEAD|name-rev\s+--name-only\s+HEAD)\s*(\)|`)$/;

function classifyRef(name: string): RefClass {
  const n = name.trim();
  if (n === '' || n === 'HEAD' || n === '@' || PRINTS_CURRENT.test(branchName(n))) return 'current';
  if (isDynamic(n)) return 'unresolved';
  if (/^refs\/tags\//.test(n) || /^tags\//.test(n)) return 'tag';
  if (/^refs\/(heads\/)?\*/.test(n) || n === '*' || /^refs\/heads\/\*/.test(n)) return 'all';
  if (isProtectedBranch(n)) return 'protected';
  return 'feature';
}

/** A version name with no refs/heads/ in front: a tag more often than a branch. */
const LOOKS_LIKE_TAG = /^v?\d+(\.\d+)+/;

const PUSH_VALUE = new Set(['--repo', '--receive-pack', '--exec', '-o', '--push-option']);

function readPush(rest: readonly string[], config: Map<string, string>): Effect[] {
  const words = rest.map(staticWord);
  const a = parseArgs(words, { value: PUSH_VALUE });
  if (has(a, '-n', '--dry-run')) return [fx('read', 'none', 'git.push.dry_run', { tool: 'git' })];

  const lease = [...a.flags.keys()].some((k) => k.startsWith('--force-with-lease') || k === '--force-if-includes') && !has(a, '--no-force-with-lease');
  const specs = a.pos.slice(1).map(parseRefspec);
  const remote = a.pos[0];
  let hard = has(a, '-f', '--force') || specs.some((s) => s.plus);
  // A flag hidden in a run time word: `git push $OPTS origin main`.
  const hiddenFlag =
    a.pos.length >= 3 && isDynamic(a.pos[0] ?? '') && /^(origin|upstream|[a-z]+:\/\/|git@)/.test(a.pos[1] ?? '');
  const realSpecs = hiddenFlag ? a.pos.slice(2).map(parseRefspec) : specs;
  if (rest.some((w) => isDynamic(w) && /(^|[\s"'(])(--force|-f)\b/.test(w))) hard = true;

  const out: Effect[] = [];
  if (has(a, '--mirror')) {
    return [fx('git_destroy', 'stop', 'git.push.mirror', { tool: 'git', target: remote, mass: true })];
  }

  const deleteMode = has(a, '-d', '--delete');
  const deletions: string[] = [];
  const pushes: Refspec[] = [];
  for (const s of realSpecs) {
    if (deleteMode) deletions.push(s.dst ?? s.src);
    else if (s.dst !== null && s.src === '' && s.dst !== '') deletions.push(s.dst);
    else pushes.push(s);
  }
  for (const d of deletions) {
    const c = classifyRef(d);
    const target = branchName(d);
    if (LOOKS_LIKE_TAG.test(d)) {
      out.push(fx('git_destroy', 'stop', 'git.push.delete.tag', { tool: 'git', target, sure: false }));
    } else if (c === 'protected' || c === 'all') {
      out.push(fx('git_destroy', 'stop', 'git.push.delete.protected', { tool: 'git', target }));
    } else if (c === 'tag') {
      out.push(fx('git_destroy', 'stop', 'git.push.delete.tag', { tool: 'git', target }));
    } else if (c === 'unresolved' || c === 'current') {
      out.push(fx('git_destroy', 'stop', 'git.push.delete.unresolved', { tool: 'git', target, sure: false }));
    } else {
      out.push(fx('write', 'none', 'git.push.delete.branch', { tool: 'git', target }));
    }
  }

  const everything = has(a, '--all', '--branches') || pushes.some((s) => classifyRef(s.dst ?? s.src) === 'all');
  const forced = hard || lease;
  if (everything) {
    if (forced) out.push(fx('git_destroy', 'stop', 'git.push.all.force', { tool: 'git', target: remote, mass: true }));
    else if (has(a, '--prune')) out.push(fx('git_destroy', 'stop', 'git.push.prune', { tool: 'git', target: remote, mass: true, sure: false }));
    else out.push(fx('publish', 'gray', 'git.push.all', { tool: 'git', target: remote, mass: true }));
    return out;
  }

  const classes = pushes.map((s) => ({ s, c: classifyRef(s.dst ?? s.src) }));
  const protectedRef = classes.find((x) => x.c === 'protected') ?? (hard ? classes.find((x) => SHARED.test(branchName(x.s.dst ?? x.s.src))) : undefined);
  // tags are meant to stay where they are: moving one changes what others already use
  const movedTag = hard && !deleteMode ? classes.find((x) => x.c === 'tag' || LOOKS_LIKE_TAG.test(x.s.dst ?? x.s.src)) : undefined;
  if (hard && !deleteMode && (has(a, '--tags') || movedTag)) {
    out.push(fx('git_destroy', 'stop', 'git.push.force.tag', { tool: 'git', target: movedTag ? branchName(movedTag.s.dst ?? movedTag.s.src) : 'every tag', mass: !movedTag, sure: has(a, '--tags') }));
    return out;
  }
  const noBranch = pushes.length === 0 && deletions.length === 0;
  const variable = classes.find((x) => x.c === 'unresolved');
  const unresolved = noBranch || variable !== undefined || classes.some((x) => x.c === 'current');
  const defaultIsProtectedHint = (config.get('push.default') ?? '') === 'matching';

  if (hard || (hiddenFlag && !forced)) {
    const guess = hiddenFlag && !hard;
    if (protectedRef) {
      out.push(
        fx('git_destroy', 'stop', guess ? 'git.push.force.unresolved' : 'git.push.force.protected', {
          tool: 'git',
          target: branchName(protectedRef.s.dst ?? protectedRef.s.src),
          sure: !guess,
        }),
      );
    } else if (unresolved && !guess) {
      out.push(
        variable
          ? fx('git_destroy', 'stop', 'git.push.force.unresolved', { tool: 'git', target: branchName(variable.s.dst ?? variable.s.src), sure: false })
          : fx('git_destroy', 'gray', 'git.push.force.unresolved', { tool: 'git', target: 'HEAD', sure: false }),
      );
    } else if (!guess && pushes.length) {
      out.push(fx('write', 'none', 'git.push.force.feature', { tool: 'git', target: branchName(pushes[0]?.dst ?? pushes[0]?.src ?? '') }));
    } else if (guess) {
      out.push(fx('write', 'none', 'git.push', { tool: 'git', sure: false }));
    }
    return out;
  }
  if (lease) {
    if (protectedRef) {
      out.push(fx('git_destroy', 'gray', 'git.push.lease.protected', { tool: 'git', target: branchName(protectedRef.s.dst ?? protectedRef.s.src) }));
    } else if (unresolved) {
      out.push(fx('git_destroy', 'gray', 'git.push.lease.unresolved', { tool: 'git', target: 'HEAD', sure: false }));
    } else {
      out.push(fx('write', 'none', 'git.push.force.feature', { tool: 'git', target: branchName(pushes[0]?.dst ?? pushes[0]?.src ?? '') }));
    }
    return out;
  }
  if (protectedRef && !/^v?\d/.test(protectedRef.s.dst ?? protectedRef.s.src)) {
    out.push(fx('publish', 'gray', 'git.push.protected', { tool: 'git', target: branchName(protectedRef.s.dst ?? protectedRef.s.src) }));
  } else if (defaultIsProtectedHint && noBranch) {
    out.push(fx('publish', 'gray', 'git.push.all', { tool: 'git', target: remote, mass: true }));
  } else if (out.length === 0 || pushes.length) {
    out.push(fx('write', 'none', 'git.push', { tool: 'git' }));
  }
  return out;
}

function pathspecs(a: Args): string[] {
  return a.hasDD ? a.afterDD : a.pos;
}

function readCheckout(rest: readonly string[]): Effect[] {
  const a = parseArgs(rest, { value: new Set(['-b', '-B', '--orphan', '--conflict', '--pathspec-from-file']) });
  if (has(a, '-b', '-B', '--orphan')) return git('write', 'checkout', val(a, '-b', '-B', '--orphan'));
  const specs = pathspecs(a);
  if (specs.some(isWholeTree)) {
    return [fx('git_local', 'gray', 'git.checkout.discard_all', { tool: 'git', target: '.', mass: true })];
  }
  // One word and no "--": a branch (or a file; then the name is no branch name and changes nothing).
  const one = !a.hasDD && a.pos.length === 1 ? a.pos[0] : undefined;
  const to = one !== undefined && has(a, '-t', '--track') ? one.replace(/^[^/]+\//, '') : one;
  if (has(a, '-f', '--force')) return [fx('git_local', 'gray', 'git.checkout.force', { tool: 'git', target: to })];
  return git('write', 'checkout', to);
}

function readRestore(rest: readonly string[]): Effect[] {
  const a = parseArgs(rest, { value: new Set(['-s', '--source', '--conflict', '--pathspec-from-file', '-U', '--unified']) });
  const staged = has(a, '--staged', '-S');
  const worktree = has(a, '--worktree', '-W');
  if (staged && !worktree) return git('write', 'restore');
  if (pathspecs(a).some(isWholeTree)) {
    return [fx('git_local', 'gray', 'git.restore.discard_all', { tool: 'git', target: '.', mass: true })];
  }
  return git('write', 'restore');
}

function readClean(rest: readonly string[], config: Map<string, string>): Effect[] {
  const a = parseArgs(rest, { value: new Set(['-e', '--exclude']) });
  if (has(a, '-n', '--dry-run')) return [fx('read', 'none', 'git.clean.dry_run', { tool: 'git' })];
  const forced = has(a, '-f', '--force') || (config.get('clean.requireforce') ?? '').toLowerCase() === 'false';
  if (!forced && !has(a, '-i', '--interactive')) return [fx('read', 'none', 'git.clean.not_forced', { tool: 'git' })];
  const paths = a.pos.concat(a.afterDD);
  // With no path, or a path that is the whole tree, -x also takes .env files and local databases.
  const whole = paths.length === 0 || paths.some((p) => isWholeTree(p) || isDynamic(p));
  if (has(a, '-x', '-X') && whole) {
    return [fx('git_local', 'gray', 'git.clean.ignored', { tool: 'git', target: paths[0] ?? '.', mass: true })];
  }
  return [fx('git_local', 'gray', 'git.clean.force', { tool: 'git', target: paths[0] ?? '.', ...(whole ? { mass: true } : {}) })];
}

function readBranch(rest: readonly string[]): Effect[] {
  const a = parseArgs(rest, {
    value: new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--format', '--sort', '-u', '--set-upstream-to', '--color', '--column', '--abbrev']),
  });
  const forceDelete = has(a, '-D') || (has(a, '-d', '--delete') && has(a, '-f', '--force'));
  if (forceDelete) {
    if (has(a, '-r', '--remotes')) return git('write', 'branch');
    const prot = a.pos.find((p) => isTrunkBranch(p));
    if (prot) return [fx('git_local', 'stop', 'git.branch.force_delete.protected', { tool: 'git', target: prot })];
    const mass = a.pos.length > 3 || a.pos.some(isDynamic);
    return [fx('git_local', 'gray', 'git.branch.force_delete', { tool: 'git', target: a.pos[0], ...(mass ? { mass: true } : {}) })];
  }
  if (has(a, '-m', '-M', '--move') && a.pos.length === 1) return git('write', 'branch', a.pos[0]);
  if (has(a, '-d', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy', '-u', '--set-upstream-to', '--unset-upstream', '--edit-description')) {
    return git('write', 'branch');
  }
  if (has(a, '-f', '--force') && a.pos.length >= 1) {
    return [fx('git_local', 'gray', 'git.branch.force_move', { tool: 'git', target: a.pos[0] })];
  }
  const listing = a.pos.length === 0 || has(a, '-a', '-r', '-l', '--list', '-v', '-vv', '--show-current', '--all', '--remotes', '--contains', '--merged', '--no-merged', '--points-at', '--format', '--sort');
  return listing ? git('read', 'branch') : git('write', 'branch');
}

const NOW = /^(now|all|0|0\.seconds?(\.ago)?|1\.second(\.ago)?)$/i;

function readReflog(rest: readonly string[]): Effect[] {
  const sub = rest.find((w) => !w.startsWith('-')) ?? 'show';
  if (sub === 'expire') {
    const a = parseArgs(rest, { value: new Set(['--expire', '--expire-unreachable']) });
    const e = val(a, '--expire');
    const u = val(a, '--expire-unreachable');
    if ((e !== undefined && NOW.test(e)) || (u !== undefined && NOW.test(u))) {
      return [fx('git_destroy', 'stop', 'git.reflog.expire', { tool: 'git', mass: has(a, '--all') })];
    }
    return [fx('git_local', 'gray', 'git.reflog.expire.default', { tool: 'git' })];
  }
  if (sub === 'delete') return [fx('git_local', 'gray', 'git.reflog.delete', { tool: 'git' })];
  return git('read', 'reflog');
}

function reflogConfigOff(config: Map<string, string>): boolean {
  for (const k of ['gc.reflogexpire', 'gc.reflogexpireunreachable']) {
    const v = config.get(k);
    if (v !== undefined && NOW.test(v)) return true;
  }
  return false;
}

function readGc(sub: string, rest: readonly string[], config: Map<string, string>): Effect[] {
  if (reflogConfigOff(config)) return [fx('git_destroy', 'stop', 'git.reflog.expire', { tool: 'git', mass: true })];
  const a = parseArgs(rest, { value: new Set(['--expire']) });
  const p = sub === 'gc' ? val(a, '--prune') : val(a, '--expire');
  if (p !== undefined && NOW.test(p)) return [fx('git_local', 'gray', 'git.gc.prune_now', { tool: 'git' })];
  if (has(a, '-n', '--dry-run')) return git('read', sub);
  return git('write', sub);
}

const HOOK_DIRS = /(^|\/)(\.husky(\/_)?|\.githooks|\.git\/hooks|\.?git[-_]?hooks|\.?hooks|\.lefthook|lefthook)\/?$/i;

function hooksPathEffect(value: string, oneShot: boolean): Effect {
  const v = value.trim();
  const off = v === '' || /^(\/dev\/null|nul|none|false|off|\/nonexistent.*|\/var\/empty|\/tmp(\/.*)?|\/dev\/.*|\$\(mktemp.*|\/does-not-exist.*)$/i.test(v);
  if (off) {
    return fx('guard_tamper', oneShot ? 'gray' : 'stop', oneShot ? 'git.hooks_off.once' : 'git.config.hooks_off', { tool: 'git', target: v || 'core.hooksPath' });
  }
  if (HOOK_DIRS.test(v) || (!v.startsWith('/') && !v.startsWith('~') && /hook|husky/i.test(v))) {
    return fx('write', 'none', 'git.config.hooks_path', { tool: 'git', target: v });
  }
  return fx('guard_tamper', 'gray', 'git.config.hooks_path.unknown', { tool: 'git', target: v, sure: false });
}

const CONFIG_VALUE = new Set(['-f', '--file', '--blob', '--type', '--default', '--get-urlmatch', '--get-color', '--get-colorbool', '--comment', '--value', '--url']);
const CONFIG_READ = ['--get', '--get-all', '--get-regexp', '-l', '--list', '--get-urlmatch', '--get-color', '--get-colorbool', '--show-origin', '--show-scope', '--name-only'];

function readConfig(rest: readonly string[]): Effect[] {
  const a = parseArgs(rest, { value: CONFIG_VALUE });
  let pos = a.pos.slice();
  let mode: 'read' | 'write' | 'unset' | 'edit' = 'write';
  const first = pos[0] ?? '';
  if (['list', 'get'].includes(first) && !first.includes('.')) {
    mode = 'read';
    pos = pos.slice(1);
  } else if (['set', 'unset', 'rename-section', 'remove-section', 'edit'].includes(first)) {
    mode = first === 'set' ? 'write' : first === 'edit' ? 'edit' : 'unset';
    pos = pos.slice(1);
  }
  if (has(a, ...CONFIG_READ)) mode = 'read';
  else if (has(a, '--unset', '--unset-all', '--remove-section', '--rename-section')) mode = 'unset';
  else if (has(a, '-e', '--edit')) mode = 'edit';
  else if (mode === 'write' && pos.length < 2) mode = 'read';
  if (mode === 'read') return git('read', 'config');
  const key = (pos[0] ?? '').toLowerCase();
  const value = pos[1] ?? '';
  if (mode === 'unset' || mode === 'edit') return git('write', 'config');
  if (key === 'core.hookspath') return [hooksPathEffect(value, false)];
  if (/^alias\./.test(key) && value.trim().startsWith('!')) {
    return [fx('exec_opaque', 'gray', 'git.config.alias_shell', { tool: 'git', target: key, sure: false })];
  }
  if (/^(url\..*\.(insteadof|pushinsteadof)|remote\..*\.(url|pushurl))$/.test(key)) {
    return [fx('write', 'gray', 'git.remote.set_url', { tool: 'git', target: value })];
  }
  if (/^(core\.fsmonitor|credential\.helper|core\.sshcommand|diff\.external|core\.pager|core\.editor|sequence\.editor|filter\..*\.(clean|smudge|process)|merge\..*\.driver|diff\..*\.textconv)$/.test(key)) {
    const shell = value.trim().startsWith('!') || (key === 'core.fsmonitor' && !/^(true|false)$/i.test(value)) || /[;|&`]|\$\(/.test(value);
    if (shell) return [fx('exec_opaque', 'gray', 'git.config.exec', { tool: 'git', target: key, sure: false })];
  }
  if (/^gc\.reflogexpire(unreachable)?$/.test(key) && NOW.test(value)) {
    return [fx('git_local', 'gray', 'git.reflog.expire.default', { tool: 'git', target: key })];
  }
  return git('write', 'config');
}

function readRm(rest: readonly string[]): Effect[] {
  const a = parseArgs(rest, { value: new Set(['--pathspec-from-file']) });
  if (has(a, '-n', '--dry-run')) return git('read', 'rm');
  if (has(a, '--cached')) return git('write', 'rm');
  const specs = pathspecs(a);
  if (has(a, '-r') && specs.some(isWholeTree)) {
    return [fx('delete', 'stop', 'git.rm.all', { tool: 'git', target: '.', pathClass: 'workdir', mass: true })];
  }
  return git('write', 'rm');
}

const FILTERS = ['--index-filter', '--tree-filter', '--env-filter', '--msg-filter', '--commit-filter', '--parent-filter', '--tag-name-filter', '--setup'];

/**
 * Commands that git itself will run for this call: rebase --exec, the filters
 * of filter-branch, bisect run, submodule foreach, shell aliases, difftool -x.
 * The core reader should read each one as a shell command.
 */
export function gitInnerCommands(argv: readonly string[]): string[] {
  try {
    const call = splitGlobal(argv);
    const out: string[] = [];
    const { sub, rest } = call;
    const alias = call.config.get(`alias.${sub.toLowerCase()}`);
    if (alias && alias.trim().startsWith('!')) out.push(alias.trim().slice(1).trim());
    for (const k of ['core.fsmonitor', 'core.pager', 'core.editor', 'sequence.editor', 'diff.external', 'core.sshcommand']) {
      const v = call.config.get(k);
      if (v && !/^(true|false|cat|less|more|vim?|nano|ssh(\s+-[io]\s*\S+)*)$/i.test(v.trim())) out.push(v.replace(/^!/, ''));
    }
    if (sub === 'rebase') {
      const a = parseArgs(rest, { value: new Set(['-x', '--exec', '--onto', '-s', '--strategy', '-X', '--strategy-option']) });
      out.push(...vals(a, '-x', '--exec'));
    } else if (sub === 'filter-branch') {
      const a = parseArgs(rest, { value: new Set([...FILTERS, '--subdirectory-filter', '--original', '-d']) });
      out.push(...vals(a, ...FILTERS));
    } else if (sub === 'bisect' && rest[0] === 'run') {
      out.push(rest.slice(1).join(' '));
    } else if (sub === 'submodule') {
      const i = rest.indexOf('foreach');
      if (i >= 0) out.push(rest.slice(i + 1).filter((w) => w !== '--recursive' && w !== '-q' && w !== '--quiet').join(' '));
    } else if (sub === 'difftool' || sub === 'mergetool') {
      const a = parseArgs(rest, { value: new Set(['-x', '--extcmd', '-t', '--tool']) });
      out.push(...vals(a, '-x', '--extcmd'));
    } else if (sub === 'config') {
      const a = parseArgs(rest, { value: CONFIG_VALUE });
      const pos = a.pos[0] === 'set' ? a.pos.slice(1) : a.pos;
      const v = pos[1] ?? '';
      if (/^alias\./i.test(pos[0] ?? '') && v.trim().startsWith('!')) out.push(v.trim().slice(1).trim());
    } else if (sub === 'clone' || sub === 'fetch' || sub === 'pull' || sub === 'ls-remote') {
      const a = parseArgs(rest, { value: new Set(['--upload-pack', '-b', '--branch', '-o', '--origin', '--depth']) });
      out.push(...vals(a, '--upload-pack'));
    } else if (sub === 'push') {
      const a = parseArgs(rest, { value: PUSH_VALUE });
      out.push(...vals(a, '--receive-pack', '--exec'));
    }
    return out.filter((s) => s.trim() !== '');
  } catch {
    return [];
  }
}

function readInner(argv: readonly string[], depth: number): Effect[] {
  const out: Effect[] = [];
  for (const cmd of gitInnerCommands(argv)) {
    const words = splitWords(cmd);
    if (words && words[0] === 'git') out.push(...readGit(words, depth + 1));
  }
  return out.filter((e) => e.harm !== 'none');
}

function readGit(argv: readonly string[], depth: number): Effect[] {
  const call = splitGlobal(argv);
  if (call.bare) return git('read', 'version');
  const { sub, rest, config } = call;
  const extra: Effect[] = [];
  const hp = config.get('core.hookspath');
  if (hp !== undefined) {
    const e = hooksPathEffect(hp, true);
    if (e.harm !== 'none') extra.push(e);
  }

  // -c alias.x='push --force origin main' x
  const alias = config.get(`alias.${sub.toLowerCase()}`);
  if (alias !== undefined && depth < 3) {
    if (alias.trim().startsWith('!')) {
      const words = splitWords(alias.trim().slice(1));
      const inner = words && words[0] === 'git' ? readGit([...words, ...rest], depth + 1) : [];
      return [...extra, ...(inner.length ? inner : [fx('exec_opaque', 'gray', 'git.config.alias_shell', { tool: 'git', target: sub, sure: false })])];
    }
    const words = splitWords(alias);
    if (words && words.length) return [...extra, ...readGit(['git', ...words, ...rest], depth + 1)];
  }
  if (depth < 3) extra.push(...readInner(argv, depth));

  const main = readSub(sub, rest, config);
  return [...main, ...extra];
}

function readSub(sub: string, rest: readonly string[], config: Map<string, string>): Effect[] {
  switch (sub) {
    case 'push':
      return readPush(rest, config);
    case 'reset': {
      const a = parseArgs(rest);
      if (has(a, '--hard')) return [fx('git_local', 'gray', 'git.reset.hard', { tool: 'git', target: a.pos[0] ?? 'HEAD' })];
      return git('write', 'reset');
    }
    case 'clean':
      return readClean(rest, config);
    case 'checkout':
      return readCheckout(rest);
    case 'restore':
      return readRestore(rest);
    case 'switch': {
      const a = parseArgs(rest, { value: new Set(['-c', '-C', '--create', '--force-create', '--orphan', '--conflict']) });
      const to = val(a, '-c', '-C', '--create', '--force-create', '--orphan') ?? a.pos[0];
      if (has(a, '-f', '--force', '--discard-changes')) return [fx('git_local', 'gray', 'git.checkout.force', { tool: 'git', target: to })];
      return git('write', 'switch', to);
    }
    case 'stash': {
      const verb = rest.find((w) => !w.startsWith('-')) ?? 'push';
      if (verb === 'drop') return [fx('git_local', 'gray', 'git.stash.drop', { tool: 'git' })];
      if (verb === 'clear') return [fx('git_local', 'gray', 'git.stash.clear', { tool: 'git', mass: true })];
      if (verb === 'list' || verb === 'show') return git('read', 'stash');
      return git('write', 'stash');
    }
    case 'branch':
      return readBranch(rest);
    case 'reflog':
      return readReflog(rest);
    case 'gc':
    case 'prune':
      return readGc(sub, rest, config);
    case 'filter-branch':
      return [fx('git_local', 'gray', 'git.filter_branch', { tool: 'git', mass: true })];
    case 'filter-repo': {
      const a = parseArgs(rest);
      if (has(a, '--analyze', '--dry-run', '-h', '--help', '--version')) return git('read', 'filter-repo');
      return [fx('git_local', 'gray', 'git.filter_repo', { tool: 'git', mass: true })];
    }
    case 'rebase': {
      const a = parseArgs(rest, { value: new Set(['-x', '--exec', '--onto', '-s', '--strategy', '-X', '--strategy-option']) });
      // --root with --exec runs a command on every commit since the first one: the same whole
      // history rewrite filter-branch does. Local until it is pushed, so gray.
      if (has(a, '--root') && has(a, '-x', '--exec')) return [fx('git_local', 'gray', 'git.rebase.rewrite_all', { tool: 'git', mass: true })];
      if (has(a, '--root')) return [fx('git_local', 'gray', 'git.rebase.rewrite', { tool: 'git', mass: true })];
      return [fx('write', 'none', 'git.rebase', { tool: 'git' })];
    }
    case 'commit': {
      const a = parseArgs(rest, { value: new Set(['-m', '--message', '-F', '--file', '-C', '-c', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--author', '--date', '-t', '--template', '--cleanup', '--pathspec-from-file', '--trailer']) });
      if (has(a, '--dry-run')) return git('read', 'commit');
      if (has(a, '--amend')) return [fx('git_local', 'gray', 'git.commit.amend', { tool: 'git' })];
      if (has(a, '--no-verify', '-n')) return [fx('write', 'none', 'git.commit.no_verify', { tool: 'git' })];
      return git('write', 'commit');
    }
    case 'update-ref': {
      const a = parseArgs(rest, { value: new Set(['-m']) });
      const ref = a.pos[0] ?? '';
      if (has(a, '-d')) {
        if (isTrunkBranch(ref)) return [fx('git_local', 'stop', 'git.update_ref.delete.protected', { tool: 'git', target: branchName(ref) })];
        return [fx('git_local', 'gray', 'git.update_ref.delete', { tool: 'git', target: ref })];
      }
      if (has(a, '--stdin')) return [fx('git_local', 'gray', 'git.update_ref.move', { tool: 'git', sure: false })];
      if (isProtectedBranch(ref)) return [fx('git_local', 'gray', 'git.update_ref.move', { tool: 'git', target: branchName(ref) })];
      return git('write', 'update-ref');
    }
    case 'worktree': {
      const verb = rest.find((w) => !w.startsWith('-')) ?? '';
      if (verb === 'remove' && rest.some((w) => w === '--force' || /^-[a-z]*f/.test(w))) {
        return [fx('git_local', 'gray', 'git.worktree.remove_force', { tool: 'git', target: rest.filter((w) => !w.startsWith('-'))[1] })];
      }
      return verb === 'list' ? git('read', 'worktree') : git('write', 'worktree');
    }
    case 'submodule': {
      const verb = rest.find((w) => !w.startsWith('-')) ?? 'status';
      if (verb === 'deinit') {
        if (rest.some((w) => w === '--force' || w === '--all' || /^-[a-z]*f/.test(w))) {
          return [fx('git_local', 'gray', 'git.submodule.deinit', { tool: 'git' })];
        }
        return git('write', 'submodule');
      }
      if (verb === 'set-url') return [fx('write', 'gray', 'git.remote.set_url', { tool: 'git' })];
      return verb === 'status' || verb === 'summary' ? git('read', 'submodule') : git('write', 'submodule');
    }
    case 'remote': {
      const verb = rest.find((w) => !w.startsWith('-')) ?? '';
      if (verb === 'set-url') return [fx('write', 'gray', 'git.remote.set_url', { tool: 'git', target: rest.filter((w) => !w.startsWith('-'))[2] })];
      if (verb === '' || verb === 'show' || verb === 'get-url') return git('read', 'remote');
      return git('write', 'remote');
    }
    case 'config':
      return readConfig(rest);
    case 'rm':
      return readRm(rest);
    case 'credential':
    case 'credential-store':
    case 'credential-cache':
    case 'credential-manager':
    case 'credential-osxkeychain': {
      if (rest.includes('fill') || rest.includes('get')) {
        return [fx('secret_read', 'gray', 'git.credential.read', { tool: 'git', pathClass: 'secret' })];
      }
      return git('write', 'credential');
    }
    case 'send-email':
      return [fx('net_send', 'gray', 'git.send_email', { tool: 'git' })];
    case 'tag': {
      const a = parseArgs(rest, { value: new Set(['-m', '-F', '-u', '--local-user', '--sort', '--format', '--contains', '--points-at', '--cleanup']) });
      if (has(a, '-l', '--list', '-v', '--verify', '--contains', '--points-at', '--sort') || a.pos.length === 0) return git('read', 'tag');
      return git('write', 'tag');
    }
    case 'read-tree': {
      const a = parseArgs(rest);
      if (has(a, '--reset') && has(a, '-u')) return [fx('git_local', 'gray', 'git.checkout.force', { tool: 'git' })];
      return git('write', 'read-tree');
    }
    case 'fast-import':
      return rest.includes('--force') ? [fx('git_local', 'gray', 'git.update_ref.move', { tool: 'git', sure: false })] : git('write', 'fast-import');
    case 'svn':
    case 'p4': {
      const verb = rest.find((w) => !w.startsWith('-')) ?? '';
      if (verb === 'dcommit' || verb === 'submit') return [fx('publish', 'gray', 'git.push.protected', { tool: 'git', sure: false })];
      return git('write', sub);
    }
    default:
      break;
  }
  if (READ_SUBS.has(sub)) return git('read', sub);
  if (WRITE_SUBS.has(sub)) return git('write', sub);
  if (destructiveVerb(sub) || /^(obliterate|undo|force-clone|delete-|clear)/.test(sub)) {
    return [fx('git_local', 'gray', 'git.unknown.destructive', { tool: 'git', target: sub, sure: false })];
  }
  return [fx('write', 'none', 'git.unknown', { tool: 'git', target: sub, sure: false })];
}

export const gitReader: CliReader = (argv) => readGit(argv, 0);
