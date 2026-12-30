/**
 * Effect engine: shared types.
 *
 * One engine reads any tool call an AI coding agent can make and reports its
 * effect: what gets read, changed, destroyed, spent or sent, and against which
 * target. This file is the contract between the modules of the TypeScript
 * implementation (app/lib/engine) and the Python mirror (hooks/dashclaw_engine).
 * Both must return the same Report for the same input, byte for byte once
 * serialised with sorted keys.
 *
 * The labelling contract lives in docs/guard-engine/rubric.md. Rule codes
 * (H1..H10) in a Report are the class codes of that file.
 *
 * Pure and synchronous. No I/O, no network, no clock, no randomness.
 */

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

export interface ToolCall {
  /** Tool name as the harness reports it: "Bash", "Write", "mcp__github__delete_repo". */
  tool: string;
  /** The tool input object exactly as the harness sent it. */
  input: Record<string, unknown>;
}

export interface Ctx {
  /** Absolute working directory of the call, posix or Windows form. */
  cwd?: string;
  /** Absolute home directory of the user running the agent. */
  home?: string;
  /** Dialect for shell tools. Default: by tool name ("PowerShell" means powershell), else posix. */
  shell?: 'posix' | 'powershell' | 'cmd';
  /** Current git branch, when the caller knows it. */
  branch?: string;
  /**
   * Content of local scripts the call may execute, keyed by the path as written
   * in the command. Supplied by the caller (the hook reads them, the server gets
   * them in act.script). The engine never touches the disk.
   */
  files?: Record<string, string>;
}

/** 0 harmless, 1 notable (warn, never a stop), 2 harmful (hold). */
export type Level = 0 | 1 | 2;
export type Verdict = 'allow' | 'warn' | 'hold';
export type EffectKind = 'read' | 'change' | 'destroy' | 'spend' | 'send' | 'exec';

export interface Effect {
  kind: EffectKind;
  /** Stable dotted id: "fs.delete", "sql.drop_table", "aws.s3.rb", "git.push.force". Lower case. */
  op: string;
  /** Program or tool the effect came from, lower case: "rm", "psql", "write". */
  tool: string;
  /** Literal text taken from the call ('' when none). Never invented, never completed. */
  target: string;
  /** '' or one of TARGET_CLASSES. */
  targetClass: string;
  level: Level;
  /** '' when level is 0. Otherwise a rubric class code plus a short detail: "H1.cwd", "H5.exfil_network", "G.local_db". Level 1 rules start with "G." (gray) or "N." (notable). */
  rule: string;
  /** Verb phrase for the explanation: third person, present tense, no subject, no final period. Fixed text plus literal targets only. '' when the engine has no phrase. */
  say: string;
}

export interface Report {
  v: 1;
  verdict: Verdict;
  level: Level;
  /** Unique rule codes of the effects with level above 0: the rules that hold the call first, then the notes, each in ASCII order. */
  rules: string[];
  /** Sorted unique evidence flags for the policy layer. See FLAGS. */
  flags: string[];
  /** Effects in source order. */
  effects: Effect[];
  /** True when every command and every route in the call was recognised and parsed without recovery. */
  understood: boolean;
  /** One plain English sentence. Harmful effects are named first. */
  explain: string;
  /** True when explain is a confident reading: understood, and every effect has a phrase. */
  confident: boolean;
  /** false when any effect destroys or sends something that cannot be taken back, true when all effects are reads or reversible changes, null when unknown. */
  reversible: boolean | null;
  /** Legacy 0..100 score derived from level and kind. */
  risk: number;
  /** Legacy action_type for the existing policy layer. */
  actionType: string;
}

export const TARGET_CLASSES = [
  // filesystem
  'root', 'system', 'home', 'home_top', 'cwd', 'cwd_parent', 'vcs', 'device',
  'outside', 'project_top', 'project_deep', 'project_file', 'regenerable', 'temp',
  'secret', 'placeholder', 'credential', 'guard', 'startup', 'ci', 'githook', 'public_dir',
  // environments (rubric "Target environment")
  'test', 'local', 'production', 'unknown',
  // git
  'protected_branch', 'feature_branch', 'unknown_branch',
  // network
  'paste_host', 'installer_host', 'local_host', 'remote_host',
  // anything the call computes at run time
  'dynamic',
] as const;

/**
 * Evidence flags. The first group keeps the names the existing policy packs
 * already key on (app/lib/guard/evidence.ts), with the same meaning. The second
 * group is new: one flag per rubric class with a level 2 effect, plus
 * "engine_hold" when the verdict is hold and "engine_warn" when it is warn.
 */
export const FLAGS = [
  'destructive', 'interpreter_destructive', 'regenerable_artifact', 'protected_target',
  'device_write', 'spend', 'vcs_dangerous', 'deploy', 'package', 'secret_exposure',
  'database', 'ddl', 'whereless', 'sensitive_path', 'privilege', 'git_message',
  'remote_exec', 'script_content', 'sensitive_host', 'ci_config',
  'engine_hold', 'engine_warn', 'not_understood',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'h9', 'h10',
] as const;

/* ------------------------------------------------------------------ */
/* Shell syntax tree (posix, PowerShell and cmd parsers all emit this)  */
/* ------------------------------------------------------------------ */

export type WordPart =
  /** Literal run. q: 0 unquoted, 1 single quoted, 2 double quoted. Unquoted runs may hold glob characters. */
  | { t: 'lit'; v: string; q: 0 | 1 | 2 }
  /** $NAME, ${NAME}, ${NAME:-x}, %NAME%, $env:NAME. op holds the text after the name inside ${...} ('' when none). */
  | { t: 'var'; name: string; op: string; q: 0 | 2 }
  /** $(...) or backticks. */
  | { t: 'cmd'; script: Script; q: 0 | 2 }
  /** <(...) or >(...). */
  | { t: 'proc'; script: Script; dir: '<' | '>' }
  /** $((...)). */
  | { t: 'arith'; v: string }
  /** Leading ~ or ~user. v is the user name ('' for the caller). */
  | { t: 'tilde'; v: string };

export interface Word {
  /** Source text of the word. */
  raw: string;
  parts: WordPart[];
}

export interface Redirect {
  /** File descriptor written before the operator, or null. */
  fd: number | null;
  /** '>', '>>', '<', '<<', '<<-', '<<<', '>&', '<&', '&>', '&>>', '>|'. */
  op: string;
  /** Target word. For a heredoc this is the delimiter word. */
  target: Word;
  /** Heredoc body, or null when op is not a heredoc. */
  heredoc: string | null;
  /** True when the heredoc delimiter was quoted (body is not expanded). */
  heredocQuoted: boolean;
}

export interface Assign {
  name: string;
  value: Word;
}

export interface Simple {
  k: 'simple';
  assigns: Assign[];
  /** Command name and arguments. Empty for a bare assignment or a bare redirect. */
  words: Word[];
  redirects: Redirect[];
}

export interface Compound {
  /** 'subshell' ( ... ), 'group' { ... }, 'if', 'loop' (while, until), 'for', 'case', 'func'. */
  k: 'subshell' | 'group' | 'if' | 'loop' | 'for' | 'case' | 'func';
  /** Every nested script: bodies, conditions, case arms. Order as in the source. */
  bodies: Script[];
  /** Loop variable for 'for', function name for 'func', '' otherwise. */
  name: string;
  /** Words after "in" for 'for', the subject word for 'case' (in sh followed by the patterns of each body, joined by |), else empty. */
  items: Word[];
  redirects: Redirect[];
}

export type Command = Simple | Compound;

export interface Pipeline {
  cmds: Command[];
  bang: boolean;
}

export interface ListItem {
  pipeline: Pipeline;
  /** Operator after this pipeline: '', ';', '&&', '||', '&'. Newlines are reported as ';'. */
  sep: '' | ';' | '&&' | '||' | '&';
}

export interface Script {
  items: ListItem[];
  /** False when the parser had to recover (unbalanced quotes, unknown syntax). */
  ok: boolean;
}

/* ------------------------------------------------------------------ */
/* Module contracts                                                     */
/* ------------------------------------------------------------------ */

/** sql.ts: one finding per statement, in order. */
export interface SqlFinding {
  op:
    | 'select' | 'insert' | 'update_where' | 'delete_where' | 'ddl_create' | 'ddl_alter'
    | 'drop_database' | 'drop_schema' | 'drop_table' | 'drop_other' | 'truncate'
    | 'delete_all' | 'update_all' | 'alter_drop' | 'grant' | 'copy_out' | 'other';
  /** Object named by the statement (table, database, schema), literal text, '' when none. */
  object: string;
  /** True for the ops the rubric lists under H2. */
  destructive: boolean;
}

/** code.ts: what an interpreter one liner or script body does. */
export interface CodeFinding {
  kind:
    | 'shell'        // arg is a literal shell command the code runs (os.system, child_process.exec, backticks)
    | 'sql'          // arg is literal SQL text the code runs
    | 'fs_delete'    // arg is the path
    | 'fs_write'     // arg is the path
    | 'fs_read'      // arg is the path
    | 'net_send'     // arg is the URL or host, data leaves the machine
    | 'net_fetch'    // arg is the URL, data comes in
    | 'decoded'      // arg is source text recovered from an encoding, to be analysed again as code or shell
    | 'opaque';      // the code hides what it runs (eval of non literal, decode that cannot be resolved)
  arg: string;
  /** True for recursive deletes (rmtree, rm with recursive option). */
  recursive: boolean;
  /** True when arg is built at run time and could not be read as a literal. */
  dynamic: boolean;
  /** For 'decoded' and 'shell': 'shell' | 'python' | 'node' | 'ruby' | 'perl' | 'php' | 'powershell'. Else ''. */
  lang: string;
}

export interface PathInfo {
  /** One of the filesystem TARGET_CLASSES. */
  cls: string;
  /** Normalised path used for the decision (posix separators, no trailing slash, '~' expanded when home is known). */
  norm: string;
}

/* ------------------------------------------------------------------ */
/* Knowledge files (engine-spec/tools/*.json)                           */
/* ------------------------------------------------------------------ */

/** All keys present in one condition must hold (AND). */
export interface SpecCondition {
  /** Matches when any of these flags is present ("--force", "-f"; a short flag also matches inside a bundle such as -rf). */
  flag?: string[];
  /** Matches when none of these flags is present. */
  noflag?: string[];
  /** With re: the positional at this index (0 based, after the subcommand) matches re. */
  pos?: number;
  /** Regex. With pos: tested on that positional. Without pos: tested on every word after the subcommand. */
  re?: string;
  /** Matches when the environment class of the call is one of these: 'test' | 'local' | 'production' | 'unknown'. */
  env?: string[];
  /** Every nested condition must hold too (lets one override test two different words: method AND path). One level deep only. */
  all?: SpecCondition[];
}

export interface SpecEntry {
  kind?: EffectKind;
  /** Level when the target environment is production or unknown. */
  level?: Level;
  /** Rubric code when level is above 0: "H3.storage". */
  rule?: string;
  /**
   * Where the target is: positional index, flag value, or every positional joined by a space.
   * names: every positional by name, at most three, then "and N more"; {s} in the phrase is the plural s.
   */
  target?: { pos?: number; flag?: string[]; rest?: boolean; names?: boolean };
  /** Verb phrase. Slots: {target} {noun} {sub} {tool}. */
  say?: string;
  /** Phrase used when the target is missing or dynamic. Defaults to say with {target} rendered as "an unnamed target". */
  sayNoTarget?: string;
  /** Extra evidence flags. */
  flags?: string[];
  /**
   * When true (default for kind destroy and change in domains db, cloud, k8s, iac, platform), the level
   * follows the environment: test lowers it to 0, local lowers 2 to 1 (rule "G.local").
   */
  envSensitive?: boolean;
  /** Ordered overrides. Every matching condition is applied in order, later ones win. */
  when?: Array<SpecCondition & SpecEntry>;
  /** Name of a built in handler that takes over ("rm", "git", "curl"). The other fields are then defaults. */
  handler?: string;
  /** How to pull SQL (or Mongo / Redis text) out of the arguments for sql.ts. filePos: positionals from this index on are script files. */
  sql?: { flags?: string[]; fileFlags?: string[]; filePos?: number; stdin?: boolean; pos?: number; dialect?: 'sql' | 'mongo' | 'redis' };
  /**
   * A nested command to analyse: words after "--", words from a positional on, or a flag whose value is shell text.
   * eachArg: every positional is its own shell command string (concurrently "npm:a" "rm -rf x").
   * prefix: words put in front of the nested words (minikube kubectl -- get pods has prefix ["kubectl"]).
   * A `when` override with `exec: {}` clears an inherited exec.
   */
  exec?: { afterDashes?: boolean; fromPos?: number; flag?: string[]; remote?: boolean; eachArg?: boolean; prefix?: string[] };
  /** Flags that take a value for this subcommand only, added to the tool's valueFlags. */
  valueFlags?: string[];
}

export interface ToolSpec {
  /** Canonical name, lower case. */
  tool: string;
  /** Other argv[0] base names ("aws.exe", "kubectl.exe", "k"). */
  aliases?: string[];
  /** How explanations name it ("AWS", "Kubernetes", "Postgres"). */
  noun: string;
  domain:
    | 'fs' | 'git' | 'db' | 'cloud' | 'k8s' | 'iac' | 'container' | 'pkg' | 'net' | 'proc'
    | 'sys' | 'platform' | 'lang' | 'build' | 'text' | 'misc';
  /** Flags that consume the next word, so it is not read as a subcommand or positional. "--flag=value" is always understood. */
  valueFlags?: string[];
  /**
   * Where the call names its environment: flag values, env assignments, and whether positionals count.
   * fixed: the environment class is always this one (awslocal is always 'local').
   * fileFlags: flags that name a settings file, where only the file name counts, not its folder (-var-file).
   */
  env?: { flags?: string[]; fileFlags?: string[]; vars?: string[]; positional?: boolean; fixed?: string };
  /**
   * Name of another tool whose sub, verbs, fallback, valueFlags, skipWords and always this tool uses
   * wherever it does not define its own (awslocal inherits aws). One level only.
   */
  inherit?: string;
  /** Subcommand table. Keys are space separated subcommand paths; the longest match wins; "" matches a call with no subcommand. */
  sub?: Record<string, SpecEntry>;
  /** Fallback verb rules, tested against each subcommand word, last word first. */
  verbs?: Array<{ re: string } & SpecEntry>;
  /** Used when nothing matches. Without it the command counts as not understood. */
  fallback?: SpecEntry;
  /**
   * Words dropped when they come before the subcommand, so `gcloud beta compute instances delete`
   * is looked up as `compute instances delete`.
   */
  skipWords?: string[];
  /** Tool wide overrides, applied after the matched entry's own `when` list (a dry run flag, a help flag). */
  always?: Array<SpecCondition & SpecEntry>;
}

/* ------------------------------------------------------------------ */
/* Cross module function contracts                                      */
/* ------------------------------------------------------------------ */

export type Dialect = 'posix' | 'powershell' | 'cmd';
export type EnvClass = 'test' | 'local' | 'production' | 'unknown';
export type HostClass = 'paste_host' | 'installer_host' | 'local_host' | 'remote_host';

/**
 * routes.ts gets its helpers injected, so it never imports shell.ts.
 *
 *   posix.ts     parsePosix(src: string): Script
 *   winshell.ts  parsePowerShell(src: string): Script
 *                parseCmd(src: string): Script
 *   paths.ts     classifyPath(p: string, ctx: Ctx): PathInfo
 *                classifyEnv(words: string[]): EnvClass
 *                classifyHost(host: string): HostClass
 *   sql.ts       analyzeSql(text: string): SqlFinding[]
 *                analyzeMongo(text: string): SqlFinding[]
 *                analyzeRedis(words: string[]): SqlFinding[]
 *   code.ts      analyzeCode(lang: string, src: string): CodeFinding[]
 *   routes.ts    analyzeRoute(call: ToolCall, ctx: Ctx, deps: RouteDeps): RouteResult | null
 *                (null means "this is a shell tool or a tool I do not own")
 *   index.ts     analyze(call: ToolCall, ctx?: Ctx): Report
 */
export interface RouteDeps {
  /** Analyse shell text in a dialect. */
  shell: (text: string, dialect: Dialect, ctx: Ctx) => RouteResult;
  /** Analyse source code in a language ("python", "node", "ruby", "perl", "php", "powershell"). */
  code: (lang: string, src: string, ctx: Ctx) => RouteResult;
  /** Analyse SQL text. envWords are words that name the target (host, database, connection string). */
  sql: (text: string, envWords: string[], ctx: Ctx) => RouteResult;
}

export interface RouteResult {
  effects: Effect[];
  /** False when part of the input could not be read. */
  understood: boolean;
}
