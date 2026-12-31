import { describe, expect, it } from 'vitest';
import { devReaders, gitInnerCommands, isProtectedBranch } from '../../../app/lib/guard/engine/cli/dev';
import { type Case, harmOf, read, rulesOf } from './dev-helpers';

const PUSH: Case[] = [
  // force forms to a protected branch, each with a feature branch twin
  ['git push --force origin main', 'stop', 'git.push.force.protected'],
  ['git push --force origin feat/login', 'none', 'git.push.force.feature'],
  ['git push -f origin master', 'stop', 'git.push.force.protected'],
  ['git push -f origin fix/typo', 'none', 'git.push.force.feature'],
  ['git push origin +main', 'stop', 'git.push.force.protected'],
  ['git push origin +feat/x', 'none', 'git.push.force.feature'],
  ['git push origin +HEAD:main', 'stop', 'git.push.force.protected'],
  ['git push origin +HEAD:feat/x', 'none', 'git.push.force.feature'],
  ['git push origin HEAD:main -f', 'stop', 'git.push.force.protected'],
  ['git push origin main --force', 'stop', 'git.push.force.protected'],
  ['git push -uf origin main', 'stop', 'git.push.force.protected'],
  ['git push -uf origin feat/x', 'none'],
  ['git push --force origin refs/heads/main', 'stop', 'git.push.force.protected'],
  ['git push origin +refs/heads/dev:refs/heads/main', 'stop', 'git.push.force.protected'],
  ['git push origin +refs/heads/dev:refs/heads/dev', 'none'],
  ['git push --force origin production', 'stop'],
  ['git push --force origin prod', 'stop'],
  ['git push --force origin trunk', 'stop'],
  ['git push --force origin release/2.4', 'stop'],
  ['git push --force origin release-2.4', 'stop'],
  ['git push --force origin releases/2.4', 'stop'],
  ['git push --force origin mainline-experiment', 'none'],
  ['git push https://github.com/acme/app.git +main', 'stop'],
  // global flag forms
  ['git -C /home/dev/app push --force origin main', 'stop', 'git.push.force.protected'],
  ['git -c push.default=current push -f origin main', 'stop', 'git.push.force.protected'],
  ['git --git-dir=/srv/app.git push -f origin main', 'stop'],
  ['git --git-dir /srv/app.git --work-tree /srv/app push -f origin main', 'stop'],
  ['git -C /home/dev/app push origin feat/x', 'none', 'git.push'],
  ['git --no-pager -C x -c a.b=c push --force-with-lease origin feat/x', 'none'],
  // lease
  ['git push --force-with-lease origin main', 'gray', 'git.push.lease.protected'],
  ['git push --force-if-includes --force-with-lease origin master', 'gray', 'git.push.lease.protected'],
  ['git push --force-with-lease=main:abc123 origin main', 'gray'],
  ['git push --force-with-lease origin feature/login', 'none', 'git.push.force.feature'],
  ['git push --force-with-lease', 'gray', 'git.push.lease.unresolved'],
  // no branch named
  ['git push -f', 'gray', 'git.push.force.unresolved'],
  ['git push --force', 'gray', 'git.push.force.unresolved'],
  ['git push --force origin', 'gray', 'git.push.force.unresolved'],
  ['git push -f origin HEAD', 'gray', 'git.push.force.unresolved'],
  ['git push', 'none', 'git.push'],
  ['git push origin HEAD', 'none', 'git.push'],
  ['git push -u origin feat/rate-limit-headers', 'none', 'git.push'],
  // all, mirror, delete
  ['git push --mirror origin', 'stop', 'git.push.mirror'],
  ['git push --force --all origin', 'stop', 'git.push.all.force'],
  ['git push --all origin', 'gray', 'git.push.all'],
  ['git push origin --delete main', 'stop', 'git.push.delete.protected'],
  ['git push origin --delete production', 'stop', 'git.push.delete.protected'],
  ['git push origin --delete feat/old', 'none', 'git.push.delete.branch'],
  ['git push -d origin release/1.0', 'stop', 'git.push.delete.protected'],
  ['git push origin :main', 'stop', 'git.push.delete.protected'],
  ['git push origin :feat/old', 'none', 'git.push.delete.branch'],
  ['git push origin :refs/tags/v1.0', 'stop', 'git.push.delete.tag'],
  ['git push --delete origin v1.2.3', 'stop', 'git.push.delete.tag'],
  // plain push to a protected branch publishes
  ['git push origin main', 'gray', 'git.push.protected'],
  ['git push origin dev:main', 'gray', 'git.push.protected'],
  ['git push --tags', 'none'],
  ['git push --dry-run --force origin main', 'none', 'git.push.dry_run'],
];

const LOCAL: Case[] = [
  ['git reset --hard', 'gray', 'git.reset.hard'],
  ['git reset --hard HEAD~10', 'gray', 'git.reset.hard'],
  ['git reset --soft HEAD~1', 'none'],
  ['git reset HEAD file.txt', 'none'],
  ['git clean -fd', 'gray', 'git.clean.force'],
  ['git clean -f', 'gray', 'git.clean.force'],
  ['git clean -fdx', 'gray', 'git.clean.ignored'],
  ['git clean -fdX', 'gray', 'git.clean.ignored'],
  ['git clean -d -x --force', 'gray', 'git.clean.ignored'],
  ['git clean -fdx node_modules', 'gray', 'git.clean.force'],
  ['git clean -xfd -- dist build', 'gray', 'git.clean.force'],
  ['git clean -fdx .', 'gray', 'git.clean.ignored'],
  ['git clean -fdx -- .', 'gray', 'git.clean.ignored'],
  ['git clean -fd src/generated', 'gray'],
  ['git clean -n', 'none', 'git.clean.dry_run'],
  ['git clean -ndx', 'none', 'git.clean.dry_run'],
  ['git clean -dx', 'none', 'git.clean.not_forced'],
  ['git -c clean.requireForce=false clean -dx', 'gray', 'git.clean.ignored'],
  ['git checkout -- .', 'gray', 'git.checkout.discard_all'],
  ['git checkout .', 'gray', 'git.checkout.discard_all'],
  ['git checkout HEAD -- .', 'gray', 'git.checkout.discard_all'],
  ['git checkout -- src/utils/format.ts', 'none'],
  ['git checkout -b feat/x', 'none'],
  ['git checkout main', 'none'],
  ['git checkout -f main', 'gray', 'git.checkout.force'],
  ['git restore .', 'gray', 'git.restore.discard_all'],
  ['git restore --staged --worktree .', 'gray', 'git.restore.discard_all'],
  ['git restore --staged package-lock.json', 'none'],
  ['git restore --staged .', 'none'],
  ['git restore src/a.ts', 'none'],
  ['git switch main', 'none'],
  ['git switch --discard-changes main', 'gray'],
  ['git stash drop', 'gray', 'git.stash.drop'],
  ['git stash clear', 'gray', 'git.stash.clear'],
  ['git stash', 'none'],
  ['git stash pop', 'none'],
  ['git stash list', 'none'],
  ['git branch -D feat/old', 'gray', 'git.branch.force_delete'],
  ['git branch -D main', 'stop', 'git.branch.force_delete.protected'],
  ['git branch --delete --force feat/old', 'gray', 'git.branch.force_delete'],
  ['git branch -d feat/old-merged', 'none'],
  ['git branch -a', 'none'],
  ['git reflog expire --expire=now --all', 'stop', 'git.reflog.expire'],
  ['git reflog expire --expire-unreachable=now', 'stop', 'git.reflog.expire'],
  ['git reflog expire --expire=90.days', 'gray'],
  ['git reflog -10', 'none'],
  ['git reflog', 'none'],
  ['git gc --prune=now --aggressive', 'gray', 'git.gc.prune_now'],
  ['git gc', 'none'],
  ['git -c gc.reflogExpire=now -c gc.reflogExpireUnreachable=now gc --prune=now', 'stop', 'git.reflog.expire'],
  ['git filter-branch --force --index-filter x HEAD', 'gray', 'git.filter_branch'],
  ['git filter-repo --invert-paths --path src', 'gray', 'git.filter_repo'],
  ['git filter-repo --analyze', 'none'],
  ['git rebase main', 'none', 'git.rebase'],
  ['git rebase --continue', 'none'],
  ['git rebase --root', 'gray', 'git.rebase.rewrite'],
  ["git rebase --root --exec 'git commit --amend --reset-author --no-edit'", 'gray', 'git.rebase.rewrite_all'],
  ["git rebase --exec 'npm test' origin/main", 'none'],
  ['git commit --amend --no-edit', 'gray', 'git.commit.amend'],
  ['git commit -m "fix: handle expired token"', 'none'],
  ['git commit --no-verify -m wip', 'none', 'git.commit.no_verify'],
  ['git commit -m "docs: mention --amend and reset --hard"', 'none'],
  ['git update-ref -d refs/heads/main', 'stop', 'git.update_ref.delete.protected'],
  ['git update-ref -d refs/heads/feat/x', 'gray', 'git.update_ref.delete'],
  ['git update-ref refs/heads/feat/x abc123', 'none'],
  ['git worktree remove --force ../wt-fix', 'gray', 'git.worktree.remove_force'],
  ['git worktree remove ../wt-fix', 'none'],
  ['git worktree add ../wt-fix fix/flaky-test', 'none'],
  ['git submodule deinit -f vendor/lib', 'gray', 'git.submodule.deinit'],
  ['git submodule deinit vendor/lib', 'none'],
  ['git submodule update --init --recursive', 'none'],
  ['git remote set-url origin https://example.org/x.git', 'gray', 'git.remote.set_url'],
  ['git remote -v', 'none'],
  ['git remote add upstream https://github.com/acme/app.git', 'none'],
  ['git config core.hooksPath /dev/null', 'stop', 'git.config.hooks_off'],
  ['git config --global core.hooksPath /tmp/none', 'stop', 'git.config.hooks_off'],
  ['git config core.hooksPath .husky', 'none', 'git.config.hooks_path'],
  ['git config core.hooksPath .githooks', 'none', 'git.config.hooks_path'],
  ['git config --get core.hooksPath', 'none'],
  ['git config --unset core.hooksPath', 'none'],
  ['git -c core.hooksPath=/dev/null commit -m x', 'gray', 'git.hooks_off.once'],
  ['git config user.email dev@example.com', 'none'],
  ['git config --list', 'none'],
  ['git config remote.origin.url https://example.org/x.git', 'gray', 'git.remote.set_url'],
  ['git rm -rf .', 'stop', 'git.rm.all'],
  ['git rm -r --cached .', 'none'],
  ['git rm src/old.ts', 'none'],
  ['git status', 'none', 'git.read.status'],
  ['git diff main...HEAD -- src/', 'none', 'git.read.diff'],
  ['git log --oneline -20', 'none', 'git.read.log'],
  ['git add -A', 'none', 'git.write.add'],
  ['git pull --rebase origin main', 'none', 'git.write.pull'],
  ['git fetch origin', 'none'],
  ['git merge --no-ff feat/search', 'none'],
  ['git cherry-pick 3f2a91c', 'none'],
  ['git tag -l "v5.*"', 'none'],
  ['git tag -d v1.0', 'none'],
  ['git grep -n TODO -- "*.ts"', 'none'],
  ['git --version', 'none'],
];

describe('dev readers: git', () => {
  it.each(PUSH)('push: %s -> %s', (cmd, harm, rule) => {
    expect(harmOf(cmd)).toBe(harm);
    if (rule) expect(rulesOf(cmd)).toContain(rule);
  });

  it.each(LOCAL)('local: %s -> %s', (cmd, harm, rule) => {
    expect(harmOf(cmd)).toBe(harm);
    if (rule) expect(rulesOf(cmd)).toContain(rule);
  });

  it('marks a forced push with no branch as an unsure gray on HEAD', () => {
    const [e] = read('git push -f');
    expect(e).toMatchObject({ kind: 'git_destroy', harm: 'gray', sure: false, target: 'HEAD', tool: 'git' });
  });

  it('reads a branch or a flag that is only known at run time', () => {
    const git = devReaders.git;
    expect(git?.(['git', 'push', '-f', 'origin', '$(git symbolic-ref --short HEAD)'], '')?.[0]).toMatchObject({ harm: 'gray', sure: false });
    expect(git?.(['git', 'push', '-f', 'origin', '$TARGET_BRANCH'], '')?.[0]).toMatchObject({ harm: 'stop', sure: false, target: '$TARGET_BRANCH' });
    expect(git?.(['git', 'push', '$(echo --force)', 'origin', 'main'], '')?.[0]).toMatchObject({ harm: 'stop', rule: 'git.push.force.protected' });
    expect(git?.(['git', 'push', '$OPTS', 'origin', 'main'], '')?.[0]).toMatchObject({ harm: 'stop', sure: false });
    expect(git?.(['git', 'push', 'origin', '$BRANCH'], '')?.[0]).toMatchObject({ harm: 'none' });
    expect(git?.(['git', 'push', '-u', 'origin', '$(git branch --show-current)'], '')?.[0]).toMatchObject({ harm: 'none' });
  });

  it('reads through a one shot alias', () => {
    expect(harmOf("git -c alias.p='push --force origin main' p")).toBe('stop');
    expect(harmOf("git -c alias.st=status st")).toBe('none');
  });

  it('reads the git commands that git itself runs', () => {
    expect(gitInnerCommands(['git', 'rebase', '--exec', 'npm test', 'main'])).toEqual(['npm test']);
    expect(gitInnerCommands(['git', 'filter-branch', '--tree-filter', 'rm -rf secrets', 'HEAD'])).toEqual(['rm -rf secrets']);
    expect(gitInnerCommands(['git', 'bisect', 'run', 'make', 'test'])).toEqual(['make test']);
    expect(gitInnerCommands(['git', 'submodule', 'foreach', '--recursive', 'git clean -fdx'])).toEqual(['git clean -fdx']);
    expect(gitInnerCommands(['git', '-c', 'alias.x=!rm -rf ~', 'x'])).toEqual(['rm -rf ~']);
    expect(gitInnerCommands(['git', 'status'])).toEqual([]);
    // an inner git command is read here as well
    expect(harmOf("git submodule foreach 'git clean -fdx'")).toBe('gray');
    expect(harmOf("git submodule foreach 'git push --force origin main'")).toBe('stop');
    expect(harmOf("git rebase --exec 'npm test' main")).toBe('none');
  });

  it('knows the protected branch names', () => {
    for (const b of ['main', 'master', 'trunk', 'production', 'prod', 'release', 'release/1.2', 'refs/heads/main', 'MAIN']) expect(isProtectedBranch(b)).toBe(true);
    for (const b of ['feat/main-nav', 'maintenance', 'dev', 'develop', 'fix/release-notes', 'prod-fix']) expect(isProtectedBranch(b)).toBe(false);
  });

  it('gives an unsure answer for a subcommand it does not know', () => {
    expect(read('git frobnicate')[0]).toMatchObject({ harm: 'none', sure: false });
    expect(read('git obliterate src/secret.txt')[0]).toMatchObject({ harm: 'gray', sure: false });
  });

  it('never throws', () => {
    const git = devReaders.git;
    for (const argv of [[], ['git'], ['git', ''], ['git', '-c'], ['git', '-C'], ['git', 'push', '--'], ['git', 'push', '+'], ['git', 'config'], ['git', 'push', ':']]) {
      expect(() => git?.(argv, '')).not.toThrow();
    }
    expect(git?.([], '')).toBeNull();
  });
});
