import { describe, expect, it, vi } from 'vitest';
import { runPreCommitChecks } from '../../scripts/lib/run-pre-commit-checks.mjs';

const failOn = (fragment, message) => vi.fn().mockImplementation((cmd, args) => {
  if (args?.some((a) => a.includes(fragment))) throw new Error(message);
});

describe('runPreCommitChecks', () => {
  it('runs the four checks in order and succeeds when all pass', () => {
    const execImpl = vi.fn();
    const result = runPreCommitChecks({ execImpl });

    expect(result.success).toBe(true);
    expect(result.steps.map((s) => s.id)).toEqual([
      'lint-typecheck',
      'derived-files',
      'version-hardcodes',
      'contracts-check',
    ]);
    expect(result.steps.every((s) => s.success)).toBe(true);
    expect(execImpl.mock.calls.map(([, args]) => args)).toEqual([
      ['scripts/precommit-lint-typecheck.mjs'],
      ['scripts/release/gitignore.mjs'],
      ['scripts/check-version-hardcodes.mjs'],
      ['scripts/check-contracts.mjs', '--mode=warn'],
    ]);
  });

  it('never builds or stages anything', () => {
    const execImpl = vi.fn();
    runPreCommitChecks({ execImpl });

    // Every step is a plain node check: a hook that runs `git add` can sweep
    // unrelated edits into a commit.
    expect(execImpl.mock.calls.every(([cmd]) => cmd === process.execPath)).toBe(true);
  });

  it('succeeds when contracts check warns but does not fail the hook', () => {
    const result = runPreCommitChecks({
      execImpl: failOn('--mode=warn', 'contracts warning: sdk-parity drift detected'),
    });

    expect(result.success).toBe(true);
    expect(result.steps).toHaveLength(4);
    const contractsStep = result.steps.find((s) => s.id === 'contracts-check');
    expect(contractsStep.success).toBe(false);
    expect(contractsStep.error).toContain('contracts warning');
  });

  it.each([
    ['lint-typecheck', 'precommit-lint-typecheck', 1],
    ['derived-files', 'release/gitignore', 2],
    ['version-hardcodes', 'check-version-hardcodes', 3],
  ])('fails the hook and stops when %s fails', (id, fragment, stepsRun) => {
    const execImpl = failOn(fragment, 'boom');
    const result = runPreCommitChecks({ execImpl });

    expect(result.success).toBe(false);
    expect(result.steps).toHaveLength(stepsRun);
    expect(execImpl).toHaveBeenCalledTimes(stepsRun);
    expect(result.steps.at(-1)).toMatchObject({ id, success: false, error: 'boom' });
  });
});
