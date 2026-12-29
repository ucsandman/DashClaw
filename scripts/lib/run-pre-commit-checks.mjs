import { execFileSync } from 'node:child_process';

// The hook checks what you are committing. It does not build or stage anything:
// derived files are ignored by git and built by `npm run derive`.
const STEPS = [
  {
    // Lint staged JS/TS (and typecheck when a staged file is .ts/.tsx). Exits
    // immediately when no lintable files are staged.
    id: 'lint-typecheck',
    label: 'Lint staged files + typecheck',
    command: [process.execPath, 'scripts/precommit-lint-typecheck.mjs'],
    failHook: true,
  },
  {
    // Block a commit that adds a derived file, or that lets the .gitignore
    // block fall out of step with the `derived` list in release.json.
    id: 'derived-files',
    label: 'Check derived files are ignored and untracked',
    command: [process.execPath, 'scripts/release/gitignore.mjs'],
    failHook: true,
  },
  {
    // Block commits that introduce hardcoded version literals in user-facing
    // code. See scripts/check-version-hardcodes.mjs for the allowlist.
    id: 'version-hardcodes',
    label: 'Check for hardcoded version literals',
    command: [process.execPath, 'scripts/check-version-hardcodes.mjs'],
    failHook: true,
  },
  {
    id: 'contracts-check',
    label: 'Run contracts check (warn-only)',
    command: [process.execPath, 'scripts/check-contracts.mjs', '--mode=warn'],
    failHook: false,
  },
];

/**
 * Run all pre-commit checks in sequence.
 *
 * @param {{ execImpl?: Function }} options
 * @returns {{ success: boolean, steps: Array<{ id: string, label: string, success: boolean, error?: string }> }}
 */
export function runPreCommitChecks({ execImpl = execFileSync } = {}) {
  const steps = [];
  let success = true;

  for (const step of STEPS) {
    const [cmd, ...args] = step.command;
    try {
      execImpl(cmd, args, { stdio: 'inherit' });
      steps.push({ id: step.id, label: step.label, success: true });
    } catch (err) {
      const error = err.message || String(err);
      steps.push({ id: step.id, label: step.label, success: false, error });

      if (step.failHook) {
        success = false;
        break;
      }
      // warn-only steps don't set success = false
    }
  }

  return { success, steps };
}
