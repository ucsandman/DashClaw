// Types for the shell command analyzer (command-analysis.ts).
//
// The analyzer answers one question per command segment: what program runs,
// against what, and is it a read or not. It reports what the TEXT names and
// never guesses a target. Consumers: the `repo_boundary` policy evaluator
// (repo-boundary.ts) and the repository pack generator (app/lib/repo-pack/),
// so the understanding that WRITES a rule is the understanding that ENFORCES it.

/**
 * What a segment does.
 * - read:    cannot change anything beyond the terminal (get, list, describe,
 *            logs, select, plan, diff, status, a GET request).
 * - change:  creates or modifies state somewhere (apply, set, scale, insert,
 *            update, push, upload, migrate, a POST/PUT/PATCH request).
 * - destroy: deletes, drops, truncates, resets or destroys.
 * - deploy:  ships code or a release (deploy, release, publish, rollout, promote).
 * - run:     runs a local script, task or package script whose body the text
 *            does not show (./scripts/x.sh, npm run x, make x, python tasks.py).
 * - unknown: the program or subcommand is not recognized.
 */
export type CommandEffect = 'read' | 'change' | 'destroy' | 'deploy' | 'run' | 'unknown';

/**
 * Where the effect lands.
 * - local:   this machine only (coreutils, editors, local git verbs, builds,
 *            tests, package installs, docker build / compose up / down).
 * - remote:  another system (kubectl, cloud CLIs, PaaS CLIs, ssh, scp, git
 *            push, registry publish, curl to a non-local host, a database
 *            client given a non-local host).
 * - env:     whatever the environment points at: ORMs, migration tools and
 *            database clients given no host.
 * - unknown: cannot tell (an unrecognized program, a local script).
 */
export type CommandScope = 'local' | 'remote' | 'env' | 'unknown';

export interface CommandSegment {
  /** The segment text as written (wrappers and env assignments included). */
  raw: string;
  /** Basename of the program, lower case, `.exe` stripped; '' when there is none. */
  program: string;
  /** Tool-specific verb path, lower case: ['apply'], ['s3', 'rm'], ['db', 'push'], ['run', 'deploy']. */
  subcommand: string[];
  effect: CommandEffect;
  scope: CommandScope;
  /** Unquoted words from the program on (wrappers, env assignments and runner noise removed). */
  words: string[];
  /**
   * Option values by flag as written, plus the long/short twin when the
   * analyzer knows it: `-n live` gives {'-n': ['live'], '--namespace': ['live']}.
   * `--flag=value` and `--flag value` are the same. Flags with no value map to [].
   */
  options: Record<string, string[]>;
  /** Non-option words after the subcommand. */
  positionals: string[];
  /** Environment assignments in front of the program (`A=b cmd`, `env A=b cmd`). */
  env: Record<string, string>;
  /** Directory in effect from an earlier `cd` / `pushd` / `-C` / `-chdir` in the same command, as written; null when none. */
  cwd: string | null;
  /** Hostnames the segment names: URL and DSN hosts, ssh / scp / rsync targets, host option values. Lower case. */
  hosts: string[];
  /**
   * Every atom in the segment, quoted arguments included: maximal runs of
   * [A-Za-z0-9_.-], lower case. `s3://acme-live/x` gives ['s3', 'acme-live', 'x'].
   * Messages people write for people (`git commit -m`, `gh pr create --body`)
   * are left out: a name in prose is not a target.
   */
  atoms: string[];
  /** Variable NAMES the segment expands: `$PROD_URL`, `${PROD_URL}`, `%PROD_URL%`, `$env:PROD_URL`. */
  vars: string[];
  /** Inline SQL of a database client (`-c`, `-e`, `--command`, a heredoc body, a quoted positional), else null. */
  sql: string | null;
  /** Program of the next segment when this one's output is piped into it, else null. */
  pipes_to: string | null;
  /**
   * Index of the segment that receives this one's output, through a pipe or
   * because this one runs inside its `$(…)`; null when the output goes nowhere.
   */
  output_to: number | null;
  /** Output redirections: `> file`, `>> file`. */
  redirects: Array<{ op: string; target: string }>;
  /** True when a help, version or dry run flag makes the segment inert. */
  inert: boolean;
  /**
   * Index, in CommandAnalysis.segments, of the wrapper segment that runs this
   * one (`ssh host "…"`, `sh -c "…"`, `kubectl exec … -- …`), else null. A
   * wrapper's own effect is the strongest effect of the segments it runs.
   */
  parent: number | null;
}

export interface CommandAnalysis {
  /** Segments in execution order; wrapped commands follow their wrapper. */
  segments: CommandSegment[];
}

/** Strength order used when a wrapper inherits from what it runs. */
export const EFFECT_STRENGTH: Record<CommandEffect, number> = {
  read: 0,
  unknown: 1,
  run: 2,
  change: 3,
  deploy: 4,
  destroy: 5,
};
