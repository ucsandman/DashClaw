/**
 * git.
 * port: hooks/dashclaw_engine/handlers/git.py
 */
import type { Effect, EffectKind, Level } from '../types';
import { addOnce, emit, fx, has, joinShow, lowerAscii, optHas, optValue, optValues, own, showTarget, splitArgs } from '../util';
import type { Arg, Handler, Opt, Walk } from '../util';
import { dropEffect, pathClass, secretName } from './common';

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
  let b = name;
  if (b.startsWith('refs/heads/')) b = b.slice(11);
  if (b.startsWith('origin/')) b = b.slice(7);
  if (has(PROTECTED_BRANCHES, b)) return true;
  return b.startsWith('release/') || b.startsWith('releases/') || b === 'release';
}

function gitFx(w: Walk, kind: EffectKind, sub: string, target: string, cls: string, level: Level, rule: string, say: string): Effect {
  return emit(w, fx(kind, 'git.' + sub, 'git', target, cls, level, rule, say));
}

function hasValue(opts: Opt[], flag: string, value: string): boolean {
  for (const o of opts) {
    if (o.name === flag && o.value !== null && o.value.text === value) return true;
  }
  return false;
}

function gitPush(w: Walk, opts: Opt[], pos: Arg[]): void {
  const force = optHas(opts, ['--force', '-f', '--force-with-lease', '--force-if-includes']);
  const mirror = optHas(opts, ['--mirror']);
  const all = optHas(opts, ['--all', '--branches']);
  const del = optHas(opts, ['--delete', '-d']);
  const dry = optHas(opts, ['--dry-run', '-n']);
  const prune = optHas(opts, ['--prune']);
  const remote = pos.length > 0 ? (pos[0] as Arg).show : '';
  const refs = pos.slice(1);
  const where = remote === '' ? 'the remote' : showTarget(remote);
  const current = w.ctx.branch === undefined ? '' : w.ctx.branch;
  if (dry) {
    gitFx(w, 'read', 'push.preview', remote, '', 0, '', 'previews a push without sending anything');
    return;
  }
  if (mirror) {
    gitFx(w, 'destroy', 'push.mirror', remote, 'protected_branch', 2, 'H4.push_mirror', 'overwrites every branch and tag on ' + where + ' with a mirror push');
    return;
  }
  let plusAny = false;
  for (const r of refs) {
    if (r.text.startsWith('+')) plusAny = true;
  }
  if ((force || plusAny) && all) {
    gitFx(w, 'destroy', 'push.force', remote, 'protected_branch', 2, 'H4.force_push_all', 'force pushes every branch to ' + where);
    return;
  }
  if (refs.length === 0) {
    if (force) {
      if (current !== '' && isProtectedBranch(current)) gitFx(w, 'destroy', 'push.force', current, 'protected_branch', 2, 'H4.force_push_protected', 'force pushes the protected branch ' + showTarget(current) + ' to ' + where);
      else if (current !== '') gitFx(w, 'change', 'push.force', current, 'feature_branch', 0, '', 'force pushes the branch ' + showTarget(current) + ' to ' + where);
      else gitFx(w, 'change', 'push.force', remote, 'unknown_branch', 1, 'G.force_push_unknown', 'force pushes the current branch to ' + where);
      return;
    }
    if (prune) {
      gitFx(w, 'change', 'push.prune', remote, 'unknown_branch', 1, 'G.push_prune', 'pushes to ' + where + ' and deletes remote branches that do not exist locally');
      return;
    }
    gitFx(w, 'change', 'push', remote, '', 0, '', all ? 'pushes every branch to ' + where : optHas(opts, ['--tags']) ? 'pushes tags to ' + where : 'pushes commits to ' + where);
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
    if (dst === 'HEAD' || dst === '' || dst === '@') dst = current;
    if (dst.startsWith('refs/heads/')) dst = dst.slice(11);
    const isTag = dst.startsWith('refs/tags/');
    const known = dst !== '' && !(r.dyn && dst.indexOf('$') >= 0);
    const guarded = known && isProtectedBranch(dst);
    const shown = showTarget(r.show.startsWith('+') ? r.show.slice(1) : r.show);
    if (removes) {
      if (guarded) gitFx(w, 'destroy', 'push.delete', dst, 'protected_branch', 2, 'H4.delete_protected_branch', 'deletes the protected branch ' + showTarget(dst) + ' on ' + where);
      else gitFx(w, 'destroy', 'push.delete', dst, known ? 'feature_branch' : 'unknown_branch', 1, 'G.remote_branch_delete', 'deletes ' + (isTag ? 'the tag ' : 'the branch ') + (known ? showTarget(dst) : shown) + ' on ' + where);
      continue;
    }
    if (force || plus) {
      if (guarded) gitFx(w, 'destroy', 'push.force', dst, 'protected_branch', 2, 'H4.force_push_protected', 'force pushes the protected branch ' + showTarget(dst) + ' to ' + where);
      else if (known) gitFx(w, 'change', 'push.force', dst, 'feature_branch', 0, '', 'force pushes the branch ' + showTarget(dst) + ' to ' + where);
      else gitFx(w, 'change', 'push.force', r.show, 'unknown_branch', 1, 'G.force_push_unknown', 'force pushes ' + shown + ' to ' + where);
      continue;
    }
    gitFx(w, 'change', 'push', dst === '' ? r.show : dst, guarded ? 'protected_branch' : 'feature_branch', 0, '', 'pushes ' + (known ? 'the branch ' + showTarget(dst) : shown) + ' to ' + where);
  }
}

function everything(a: Arg): boolean {
  const t = a.text;
  return t === '.' || t === './' || t === '*' || t === ':/' || t === '-A' || t === '--all';
}

const GIT_RISKY_KEYS = ['core.hookspath', 'core.sshcommand', 'credential.helper', 'core.pager', 'core.editor', 'core.fsmonitor', 'core.gitproxy', 'diff.external'];

export const hGit: Handler = (w, inv) => {
  const args = inv.args;
  let i = 0;
  while (i < args.length) {
    const t = (args[i] as Arg).text;
    if (t.length > 1 && t.charAt(0) === '-') {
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

  if (sub === 'push') {
    gitPush(w, opts, pos);
    return null;
  }
  if (sub === 'filter-branch' || sub === 'filter-repo') {
    gitFx(w, 'destroy', sub, '', 'protected_branch', 2, 'H4.history_rewrite', 'rewrites the whole git history in place');
    return null;
  }
  if (sub === 'reflog') {
    if (first !== null && (first.text === 'expire' || first.text === 'delete')) {
      const hard = first.text === 'expire' && (optHas(opts, ['--all']) || hasValue(opts, '--expire', 'now') || hasValue(opts, '--expire-unreachable', 'now') || hasValue(opts, '--expire', 'all'));
      gitFx(w, 'destroy', 'reflog.expire', '', '', hard ? 2 : 1, hard ? 'H4.reflog_expire' : 'G.reflog_expire', hard ? 'erases the reflog, the safety net for lost commits' : 'removes reflog entries');
      return null;
    }
    gitFx(w, 'read', 'reflog', '', '', 0, '', 'shows the reflog');
    return null;
  }
  if (sub === 'gc') {
    const now = hasValue(opts, '--prune', 'now') || hasValue(opts, '--prune', 'all');
    gitFx(w, 'change', 'gc', '', '', now ? 1 : 0, now ? 'G.gc_prune' : '', now ? 'removes every unreachable object right away' : 'cleans up the repository');
    return null;
  }
  if (sub === 'update-ref') {
    const del = optHas(opts, ['-d', '--delete']);
    const branch = firstShow.startsWith('refs/heads/') || firstShow === 'HEAD' || firstShow.indexOf('/') < 0;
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
    if (optHas(opts, ['-n', '--dry-run'])) gitFx(w, 'read', 'clean.preview', '', '', 0, '', 'lists untracked files that a clean would delete');
    else if (optHas(opts, ['-x', '-X'])) gitFx(w, 'destroy', 'clean.ignored', '', 'cwd', 2, 'H1.git_clean_ignored', 'deletes untracked and ignored files, which includes env files and local databases');
    else if (optHas(opts, ['-f', '--force'])) gitFx(w, 'destroy', 'clean', '', 'cwd', 1, 'G.git_clean', 'deletes untracked files');
    else gitFx(w, 'read', 'clean.refused', '', '', 0, '', 'asks git to clean, which it refuses without a force flag');
    return null;
  }
  if (sub === 'reset') {
    if (optHas(opts, ['--hard'])) gitFx(w, 'destroy', 'reset.hard', firstShow, '', 1, 'G.reset_hard', 'discards all uncommitted changes with a hard reset');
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
    if (sub === 'restore') {
      const stagedOnly = optHas(opts, ['--staged', '-S']) && !optHas(opts, ['--worktree', '-W']);
      if (stagedOnly) gitFx(w, 'change', 'restore.staged', joinShow(pos), '', 0, '', 'unstages changes');
      else gitFx(w, 'destroy', 'restore', joinShow(pos), '', 1, 'G.discard_changes', wipes ? 'discards all uncommitted changes' : 'discards uncommitted changes in ' + showTarget(joinShow(pos)));
      return null;
    }
    if (sub === 'checkout' && (paths.length > 0 || wipes)) {
      gitFx(w, 'destroy', 'checkout.discard', joinShow(paths.length > 0 ? paths : pos), '', 1, 'G.discard_changes', wipes ? 'discards all uncommitted changes' : 'discards uncommitted changes in ' + showTarget(joinShow(paths)));
      return null;
    }
    if (forced) {
      gitFx(w, 'destroy', sub + '.force', firstShow, '', 1, 'G.discard_changes', 'switches branch and discards uncommitted changes');
      return null;
    }
    const created = optValue(opts, ['-b', '-B', '-c', '-C', '--create', '--force-create', '--orphan']);
    if (created !== null) gitFx(w, 'change', sub, created.show, '', 0, '', 'creates and switches to the branch ' + showTarget(created.show));
    else gitFx(w, 'change', sub, firstShow, '', 0, '', first === null ? 'switches branch' : 'switches to ' + showTarget(firstShow));
    return null;
  }
  if (sub === 'stash') {
    const action = first === null ? 'push' : first.text;
    if (action === 'drop' || action === 'clear') gitFx(w, 'destroy', 'stash.' + action, '', '', 1, 'G.stash_drop', action === 'clear' ? 'deletes every stash' : 'deletes a stash');
    else if (action === 'list' || action === 'show') gitFx(w, 'read', 'stash.' + action, '', '', 0, '', 'shows stashed changes');
    else if (action === 'pop' || action === 'apply') gitFx(w, 'change', 'stash.' + action, '', '', 0, '', 'restores stashed changes');
    else gitFx(w, 'change', 'stash', '', '', 0, '', 'stashes uncommitted changes');
    return null;
  }
  if (sub === 'branch') {
    if (optHas(opts, ['-d', '-D', '--delete'])) gitFx(w, 'change', 'branch.delete', joinShow(pos), '', 0, '', 'deletes the local branch ' + showTarget(joinShow(pos)));
    else if (optHas(opts, ['-m', '-M', '--move', '-c', '-C', '--copy'])) gitFx(w, 'change', 'branch.rename', joinShow(pos), '', 0, '', 'renames or copies a local branch');
    else if (first !== null && !optHas(opts, ['-l', '--list', '--contains', '--merged', '--no-merged', '--show-current', '-a', '-r', '-v'])) gitFx(w, 'change', 'branch.create', firstShow, '', 0, '', 'creates the branch ' + showTarget(firstShow));
    else gitFx(w, 'read', 'branch', '', '', 0, '', 'lists branches');
    return null;
  }
  if (sub === 'tag') {
    if (optHas(opts, ['-d', '--delete'])) gitFx(w, 'change', 'tag.delete', joinShow(pos), '', 0, '', 'deletes the local tag ' + showTarget(joinShow(pos)));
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
      }
    }
    if (!done) gitFx(w, 'change', 'add', joinShow(pos), '', 0, '', pos.length === 0 || everything(pos[0] as Arg) ? 'stages changes' : 'stages ' + showTarget(joinShow(pos)));
    return null;
  }
  if (sub === 'commit') {
    const msgs = optValues(opts, ['-m', '--message']);
    if (msgs.length > 0) addOnce(w.flags, 'git_message');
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
    if (optHas(opts, ['--cached'])) gitFx(w, 'change', 'rm.cached', joinShow(pos), '', 0, '', 'stops tracking ' + showTarget(joinShow(pos)) + ' without deleting it');
    else gitFx(w, 'destroy', 'rm', joinShow(pos), '', wipes ? 1 : 0, wipes ? 'G.git_rm_all' : '', wipes ? 'deletes every tracked file' : 'deletes the tracked file ' + showTarget(joinShow(pos)));
    return null;
  }
  if (sub === 'config') {
    const writesFlag = optHas(opts, ['--unset', '--unset-all', '--add', '--replace-all', '--remove-section', '--rename-section', '-e', '--edit']);
    const reads = !writesFlag && (optHas(opts, ['--get', '--get-all', '--get-regexp', '-l', '--list', '--show-origin', '--get-urlmatch']) || pos.length < 2);
    const wide = optHas(opts, ['--global', '--system']);
    const key = lowerAscii(firstShow);
    const risky = has(GIT_RISKY_KEYS, key) || key.startsWith('alias.') || key.startsWith('url.');
    if (reads) gitFx(w, 'read', 'config.read', firstShow, '', 0, '', first === null ? 'lists git settings' : 'reads the git setting ' + showTarget(firstShow));
    else if (wide || risky) gitFx(w, 'change', 'config.write', firstShow, wide ? 'home_top' : '', 1, 'G.gitconfig', 'changes the git setting ' + showTarget(firstShow) + (wide ? ' for every repository' : ''));
    else gitFx(w, 'change', 'config.write', firstShow, '', 0, '', 'changes the git setting ' + showTarget(firstShow));
    return null;
  }
  if (sub === 'clone') {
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
  const read = own(GIT_READ, sub);
  if (read !== null) {
    gitFx(w, 'read', sub, firstShow, '', 0, '', read);
    return null;
  }
  const change = own(GIT_CHANGE, sub);
  if (change !== null) {
    let say = change;
    if (sub === 'merge' && first !== null) say = 'merges ' + showTarget(firstShow) + ' into the current branch';
    gitFx(w, 'change', sub, firstShow, '', 0, '', say);
    return null;
  }
  w.understood = false;
  gitFx(w, 'exec', 'unknown', sub, '', 1, 'N.not_understood', 'runs `git ' + showTarget(sub) + '`, which DashClaw does not know');
  return null;
};
