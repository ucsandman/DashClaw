import { describe, expect, it } from 'vitest';
import { classifyAct, evidenceTotal } from '@/lib/guard/evidence';
import { isProtectedRoot, isWholeProject, resolveTarget } from '@/lib/guard/delete-targets';

const FOLDER = '/home/dev/project';
const grade = (command: string, folder?: string) => classifyAct({ kind: 'shell', command }, folder)!;
const reach = (command: string, folder?: string) => grade(command, folder).flags.filter((f) => f === 'protected_target' || f === 'project_root');

describe('resolveTarget', () => {
  it.each([
    ['~/*', '.', '~'], ['"$HOME"/', '.', '~'], ['${HOME:?}/*', '.', '~'], ['~/work/..', '.', '~'], ['/*', '.', '/'], ['/tmp/../etc', '.', '/etc'],
    ['C:\\Users\\dev\\*', '.', 'c:/users/dev'], ['.*', '.', '.'], ['"$PWD"/*', '.', '.'], ['*', '~', '~'], ['..', 'dist', '.'], ['../*', '.', '..'],
    ['dist/*', '.', 'dist'], ['*.log', '.', '*.log'], ['*/node_modules', '.', '*/node_modules'], ['$DIR/..', '.', '$dir/..'],
  ])('%s in %s is %s', (target, from, path) => {
    expect(resolveTarget(target, from)).toBe(path);
  });

  it('gives up on a folder nobody can name, but not on a full path', () => {
    expect(resolveTarget('*', null)).toBeNull();
    expect(resolveTarget('~/*', null)).toBe('~');
    expect(isProtectedRoot(null)).toBe(false);
    expect(isWholeProject(null, FOLDER)).toBe(false);
  });
});

describe('a delete of a root or a home is graded by where it lands', () => {
  it.each([
    'rm -rf /*', 'sudo rm -rf /*', 'rm -rf ~/*', 'rm -rf ~/.*', 'rm -rf ~/{*,.*}', 'rm -rf "$HOME"/', 'rm -rf "$HOME"/*', 'rm -rf ${HOME}/*',
    'rm -rf ~/../*', 'rm -rf //', 'rm -rf /home/*', 'rm -rf /c/*', 'rm -rf build ~/*', 'rm -rf build \\\n  ~/*', '\\rm -rf ~', 'rm ~ -rf', 'rm ~/* --recursive --force',
    'cd ~ && rm -rf *', 'cd && rm -rf *', 'cd / && rm -rf ./*', 'cd "$HOME" && rm -rf .', '(cd ~ && rm -rf *)', 'bash -c "cd ~ && rm -rf *"',
    'if cd ~; then rm -rf *; fi', 'cd ~ && find . -delete', 'find ~ -exec rm -rf {} +',
    'Remove-Item -Recurse -Force $HOME\\*', 'Remove-Item -Recurse -Force $env:USERPROFILE\\*', 'Remove-Item C:\\* -Recurse -Force',
  ])('%s', (command) => {
    expect(reach(command)).toEqual(['protected_target']);
    expect(evidenceTotal(grade(command))).toBe(100);
  });
});

describe('a delete of the whole project is graded by where it lands', () => {
  it.each([
    'rm -rf ../*', 'rm -rf .*', 'rm -rf "$(pwd)"/*', 'rm -rf .git/*', 'cd "$(git rev-parse --show-toplevel)" && rm -rf *',
    'cd dist && cd .. && rm -rf *', '(cd dist && ls) && rm -rf *', 'pushd dist && popd && rm -rf *',
    'find . -mindepth 1 -delete', 'find . -type f -delete', 'find . -exec rm -rf {} +', 'find -delete', 'Remove-Item -Recurse -Force .\\*',
  ])('%s', (command) => {
    expect(reach(command)).toEqual(['project_root']);
  });

  it.each(['rm -rf /home/dev/project', 'rm -rf /home/dev/project/*', 'rm -rf ../project', 'cd /home/dev/project && rm -rf .', 'cd /home/dev/project/dist/.. && rm -rf *'])(
    '%s, when the caller says where it runs', (command) => {
      expect(reach(command, FOLDER)).toEqual(['project_root']);
      expect(reach(command)).toEqual([]);
    });

  it('matches a Windows folder in its git-bash spelling', () => {
    expect(reach('rm -rf /c/Projects/app', 'C:\\Projects\\app')).toEqual(['project_root']);
  });

  it('a stated folder never takes a match away', () => {
    for (const folder of ['/tmp/x', '/home/dev/project/dist', '', '~', '*', 42, null]) {
      expect(classifyAct({ kind: 'shell', command: 'rm -rf .' }, folder)!.flags).toContain('project_root');
      expect(classifyAct({ kind: 'shell', command: 'rm -rf ~/*' }, folder)!.flags).toContain('protected_target');
    }
  });
});

describe('an ordinary delete reaches neither', () => {
  it.each([
    'rm -rf dist', 'rm -rf dist/*', 'rm -rf ./build/*', 'rm -rf node_modules', 'rm -rf ./old-folder', 'rm -rf *.log', 'rm -rf */node_modules', 'rm -rf packages/*/dist',
    'rm -rf dist \\\n  build', 'rm -rf my\\ folder', 'rm -rf build/{a,b}', 'rm -rf "$DIR"/*', 'rm -rf ../sibling', 'rm -rf .git/hooks/*', 'rm -f *',
    'rm -rf /home/dev/project/build', 'rm -rf /home/dev/project/build/*', 'rm -rf /home/dev/project-old', 'rm -rf ~/.cache/foo', 'rm -rf /tmp/build',
    'cd build && rm -rf *', 'cd /home/dev/project/build && rm -rf *', 'cd /home/dev/project && rm -rf build', 'cd ~/work/app && rm -rf *', 'cd "$DIR" && rm -rf *',
    'cd - && rm -rf *', '(cd build && rm -rf *)', 'mkdir -p t && cd t && rm -rf *', 'cd ~ && rm -rf work/tmp', 'ls ~/* && rm -rf build', 'rm -rf build; cd ~',
    'find dist -delete', 'cd dist && find . -delete', "find . -name '*.pyc' -delete", 'find . -name x -exec rm -rf {} \\;', 'find . -type d -empty -delete',
    'Remove-Item -Recurse -Force .\\dist\\*', 'rmdir build', 'docker rm -f web', 'npm rm foo',
    'echo "rm -rf ~/*"', 'git commit -m "stop rm -rf ~/* here"',
  ])('%s', (command) => {
    expect(reach(command, FOLDER)).toEqual([]);
  });

  it('a build folder is not the project it runs in', () => {
    expect(reach('rm -rf /repo/dist', '/repo/dist')).toEqual([]);
    expect(reach('rm -rf /repo', '/repo/dist')).toEqual(['project_root']);
  });
});
