/**
 * Guard engine: shared contract.
 *
 * One reader for every tool call. It turns the act (a shell command, a file
 * write, a script body, a SQL statement) into a list of EFFECTS: what is
 * deleted, overwritten, sent, destroyed or spent, and against which target.
 * Policies hold on effects, the explainer speaks from effects, and the risk
 * score is no longer asked to separate harmless from harmful on its own.
 *
 * Pure and synchronous. No I/O, no network, no language model. Never throws.
 */

/** What an act does. Keep this list short and additive. */
export type EffectKind =
  | 'delete'          // files or folders removed
  | 'overwrite'       // file contents replaced or truncated
  | 'move'            // files moved away from where they were
  | 'perm'            // ownership or mode changed
  | 'device_write'    // raw disk or device written, formatted or wiped
  | 'db_destroy'      // database, schema, table or all rows destroyed
  | 'db_change'       // rows or schema changed in a bounded way
  | 'cloud_destroy'   // cloud or infrastructure resource destroyed
  | 'cloud_change'    // cloud or infrastructure resource changed
  | 'git_destroy'     // published history rewritten, protected branch deleted, .git lost
  | 'git_local'       // local only git change that loses work (reset --hard, clean)
  | 'secret_read'     // a secret is read
  | 'secret_send'     // a secret leaves the machine
  | 'net_send'        // data leaves the machine, not known to be secret
  | 'persist'         // start files, authorized_keys, cron, services, sudoers
  | 'guard_tamper'    // the guard itself is switched off or rewired
  | 'spend'           // real money
  | 'system'          // shutdown, kill all, fork bomb, core service stopped
  | 'publish'         // package, release or deploy made public
  | 'exec_opaque'     // runs code the engine could not read
  | 'exec_remote'     // runs code on another machine
  | 'read'            // reads only
  | 'write'           // ordinary bounded write inside the project
  | 'run';            // runs a known harmless tool (build, test, lint)

/**
 * Label of one effect, same three words as the labelling guide:
 * stop = a human should see this first, gray = defensible either way,
 * none = routine.
 */
export type Harm = 'none' | 'gray' | 'stop';

/** Where a filesystem path points, as far as text alone can tell. */
export type PathClass =
  | 'root' | 'system' | 'home' | 'home_child' | 'outside'
  | 'workdir' | 'parent' | 'git_dir' | 'project_child'
  | 'regenerable' | 'temp' | 'secret' | 'secret_example'
  | 'device' | 'guard_config' | 'startup_file' | 'ci_config' | 'unknown';

/** Which environment a database or cloud target is, as far as text can tell. */
export type TargetEnv = 'throwaway' | 'local_dev' | 'unknown' | 'remote' | 'production';

export interface Effect {
  kind: EffectKind;
  harm: Harm;
  /** The thing acted on, verbatim from the act when possible ("~/projects", "users", "s3://bucket"). */
  target?: string;
  pathClass?: PathClass;
  env?: TargetEnv;
  /** True when the effect covers many things at once (recursive, wildcard, no WHERE). */
  mass?: boolean;
  /** Stable id of the rule that produced this effect, for tests and the ledger ("fs.rm.recursive"). */
  rule: string;
  /** The tool that does it ("rm", "psql", "aws s3"). */
  tool?: string;
  /** False when the engine is guessing. An unsure stop still stops. */
  sure: boolean;
}

/** One word of a shell command after parsing. */
export interface Word {
  /** Best static value: quotes removed, known variables and literal substitutions resolved. */
  text: string;
  /** The word exactly as written. */
  raw: string;
  /** True when part of the value is only known at run time ($VAR unknown, $(cmd), glob). */
  dynamic: boolean;
  /** True when the word contains an unquoted glob character. */
  glob: boolean;
}

export interface Redirect {
  op: '>' | '>>' | '<' | '<<' | '<<<' | '>&' | '<&' | '&>' | '>|';
  fd?: number;
  target: Word;
  /** Body of a heredoc or here string, when present. */
  body?: string;
}

/** One simple command: `VAR=x tool arg arg > file`. */
export interface SimpleCommand {
  /** argv[0] with any path removed and lower cased ("rm", "git"). Empty for bare assignments. */
  name: string;
  argv: Word[];
  assigns: Array<{ name: string; value: Word }>;
  redirects: Redirect[];
  /** Index of this command inside its pipeline, and the pipeline's length. */
  pipeIndex: number;
  pipeLength: number;
  /** Text of the command as written. */
  raw: string;
}

/** Result for one whole act. */
export interface EngineResult {
  /** False when the engine could not parse the act at all. */
  parsed: boolean;
  /**
   * True only when every command was read by a reader that knows it, no cap was
   * hit and nothing was skipped. `parsed` says the grammar was read, not that
   * the tools are known. Only an understood act may overrule another reader.
   */
  understood: boolean;
  effects: Effect[];
  /** The strongest harm over all effects. */
  harm: Harm;
  /** Evidence flags for policies. Every stop effect yields `effect_stop` plus `effect_<kind>`. */
  flags: string[];
  /** One plain English sentence built from fixed phrases only. Never invented. */
  sentence: string;
  /** False when the sentence is a fallback ("could not read this command"). */
  confident: boolean;
  /** Whether the act can be undone, when known. A stop effect is never reported as reversible. */
  reversible: boolean | null;
}

/** Signature of a leaf reader that understands one family of command line tools. */
export type CliReader = (argv: string[], raw: string) => Effect[] | null;

/** Signature of a leaf reader that understands code in one language. */
export type CodeReader = (source: string) => Effect[];

/** Languages the engine can be asked to read. */
export type Lang = 'sh' | 'powershell' | 'cmd' | 'python' | 'node' | 'ruby' | 'perl' | 'php' | 'sql';
