import { describe, it, expect } from 'vitest';
import { analyze } from '@/lib/engine';

/**
 * How a shell command is split before it is described. The regex parser these
 * cases were written for is gone. The effect engine splits the command now, so
 * each case asks what the engine saw.
 */
const steps = (command) => analyze({ tool: 'Bash', input: { command } }).effects.map((e) => [e.tool, e.target]);

describe('splitting a shell command', () => {
  it('splits a simple command into program and target', () => {
    expect(steps('rm -rf build/')).toEqual([['rm', 'build/']]);
  });

  it('reads the subcommand of git and its operands', () => {
    const [push] = analyze({ tool: 'Bash', input: { command: 'git push --force origin main' } }).effects;
    expect(push).toMatchObject({ op: 'git.push.force', target: 'main' });
  });

  it('splits on a pipe, && and ;', () => {
    expect(steps('cat a.txt | sort').map(([tool]) => tool)).toEqual(['cat', 'sort']);
    expect(steps('rm -rf dist && rm -rf build; rm -rf coverage').map(([, target]) => target)).toEqual(['dist', 'build', 'coverage']);
  });

  it('keeps a quoted argument in one piece', () => {
    const [drop] = analyze({ tool: 'Bash', input: { command: `psql -c 'DROP TABLE users'` } }).effects;
    expect(drop).toMatchObject({ op: 'sql.drop_table', target: 'users' });
  });

  it('does not split on a separator inside quotes', () => {
    expect(steps(`echo "a | b && rm -rf /"`)).toEqual([['echo', '']]);
  });

  it('does not split on a backslash-escaped separator', () => {
    expect(steps('echo foo\\; rm')).toEqual([['echo', '']]);
  });

  it('sees nothing in an empty command', () => {
    expect(steps('   ').filter(([, target]) => target !== '')).toEqual([]);
    expect(analyze({ tool: 'Bash', input: { command: '   ' } }).verdict).toBe('allow');
  });

  it('does not mistake a global flag value for the subcommand', () => {
    expect(analyze({ tool: 'Bash', input: { command: 'git -C /some/repo status' } }).effects[0].op).toBe('git.status');
    expect(analyze({ tool: 'Bash', input: { command: 'npm --prefix ./x install' } }).effects[0].op).toBe('npm.install');
    expect(analyze({ tool: 'Bash', input: { command: 'git -C /some/repo push --force origin main' } }).verdict).toBe('hold');
  });

  it('treats a newline as a separator, but not a tab', () => {
    expect(steps('ls -la\nrm -rf build')).toEqual([['ls', ''], ['rm', 'build']]);
    expect(steps('ls -la\r\npwd').map(([tool]) => tool)).toEqual(['ls', 'pwd']);
    // A tab separates words, never commands: splitting here would lose the target.
    expect(steps('rm -rf\tbuild/')).toEqual([['rm', 'build/']]);
  });
});
