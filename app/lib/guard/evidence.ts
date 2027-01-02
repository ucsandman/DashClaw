/**
 * Server-side evidence classifier: grades the actual act (shell / http / sql /
 * file) a caller attaches to a guard request, so risk is derived from what will
 * run — not only from self-declared descriptors. Pure and synchronous (no I/O),
 * unit-testable in isolation. The reference for the shell families is
 * hooks/dashclaw_agent_intel/bash_classifier.py, and the intent→action_type
 * mapping mirrors hooks/dashclaw_pretool.py's _INTENT_TO_ACTION so policies
 * behave consistently across surfaces.
 */
import { findDataLosses, findHttpLoss, type DataLoss } from './data-loss';
import { FolderTracker, isProtectedRoot, isWholeProject, resolveTarget } from './delete-targets';
import { psqlSources, readShellCommands, type DatabaseSource } from './shell-reader';
import { isHarmlessPurchaseAddress, isPurchaseLookup } from './spend-lookups';
import { readSqlStatements, type SqlStatement } from './sql-reader';

/** Wire shape of the optional `act` payload (validated in app/lib/validate.js). */
export interface ActInput {
  kind?: unknown;
  command?: unknown;
  /** Shell only: the local script the command executes, when the caller could
   *  read it. The command text `node buy.mjs x.com` names nothing; the script
   *  body is where the act lives (spend gap, 2026-09-04). */
  script?: { path?: unknown; content_excerpt?: unknown };
  /** Shell only: what `npm run <name>` stands for, one command to a line. */
  package_script?: unknown;
  /** Shell only, on a schema push: 'remote' when the project's database address
   *  names another machine, else 'local'. Never the address itself. */
  database_host?: unknown;
  request?: { method?: unknown; url?: unknown; body_excerpt?: unknown };
  statement?: unknown;
  file?: { path?: unknown; content_excerpt?: unknown; bytes?: unknown };
  [field: string]: unknown;
}

export interface EvidenceModifier {
  reason: string;
  delta: number;
}

export interface EvidenceClassification {
  derived_action_type: string;
  base_risk: number;
  modifiers: EvidenceModifier[];
  reversible_hint: boolean | null;
  flags: string[];
  /** Set when a command with a database part does more than one kind of thing
   *  (`git push --force && psql …`): every type in it with its highest base risk,
   *  so a rule for each of them matches. */
  parts?: EvidencePart[];
}

export interface EvidencePart {
  action_type: string;
  base_risk: number;
  /** Only repeats another part under a second name (a DROP is also `apply`). */
  implied?: true;
}

/** The kinds of things this act does; one, unless `parts` says otherwise. */
export function evidenceParts(c: EvidenceClassification): EvidencePart[] {
  return c.parts ?? [{ action_type: c.derived_action_type, base_risk: c.base_risk }];
}

const clamp = (n: number): number => Math.max(0, Math.min(Math.round(n), 100));

/** base_risk + Σ modifiers, clamped 0-100 — the evidence-derived risk total. */
export function evidenceTotal(c: EvidenceClassification): number {
  return clamp(c.base_risk + c.modifiers.reduce((s, m) => s + m.delta, 0));
}

// Sensitive file / path patterns (mirrors bash_classifier.SENSITIVE_PATTERNS).
const SENSITIVE_PATH_RE = /(\.env\b|secret|credential|private_key|\.pem\b|id_rsa|\.key\b)/i;
const CI_CONFIG_RE = /(\.github\/workflows|\.gitlab-ci|dockerfile|vercel\.json|\.circleci|jenkinsfile|\.deploy)/i;

// ── path-aware rm grading (F5, governance gap audit 2026-08-05) ─────────────
// The risk model was target-blind: `rm -rf node_modules` graded identically to
// `rm -rf /c/Users/<user>` (both security/80, folding to a 100 block). A
// safety system that blocks routine artifact cleanup trains the operator to
// turn it off — alarm fatigue is how governance actually dies. Mirrors the
// hook classifier (bash_classifier.py _REGENERABLE_ARTIFACT_DIRS /
// is_regenerable_artifact_rm): the name list is deliberately conservative
// (dot-dirs and unambiguous outputs only — no `build`/`out`/`target`, too
// often real content), and ANY glob, absolute path, traversal, or unknown
// name disqualifies the whole command.
const REGENERABLE_ARTIFACT_DIRS = new Set([
  '.next', '.turbo', '.cache', '.parcel-cache', 'dist', 'coverage',
  'node_modules', '__pycache__', '.pytest_cache', '.nuxt', '.svelte-kit',
]);

// Recursive delete forms this grading applies to. Remove-Item rides the same
// shell path as Bash (the hook forwards PowerShell as kind:'shell') and was
// previously invisible to the destructive branch entirely.
const RM_RECURSIVE_RE = /\brm\s+-\S*r|\bremove-item\b[^&|;]*\s-\S*rec/i;

// ── F2 coverage backlog (governance gap audit 2026-08-05) ───────────────────
// Destructive shapes the rm-centric patterns missed. `find -delete` /
// `find -exec rm` is a mass delete wearing a read-only command's name; an
// interpreter one-liner reaches the same filesystem APIs without any shell
// delete verb; and a redirect or dd onto a raw block device destroys a disk
// without naming a file at all.
const FIND_DELETE_RE = /\bfind\b[^&|;]*(\s-delete\b|\s-exec\s+(\S*\/)?(rm|shred)\b)/i;
const INTERPRETER_DESTRUCTIVE_RE =
  /\b(python[0-9]?|node(?:js)?|ruby|perl|php|deno|bun|tsx|ts-node)\b[^&|;]*(shutil\.rmtree|os\.(remove|unlink|rmdir)|fs\.(rm|rmdir|unlink)|rmsync|unlinksync|rimraf)/i;
// Whole-command variant: the quoted payload legitimately contains `;` and `|`
// (`python -c "import shutil; shutil.rmtree(…)"`), so the segment-safe bridge
// above can never span it — this one runs before chain-splitting instead.
const INTERPRETER_DESTRUCTIVE_FULL_RE =
  /\b(python[0-9]?|node(?:js)?|ruby|perl|php|deno|bun|tsx|ts-node)\b[^\n]*(shutil\.rmtree|os\.(remove|unlink|rmdir)|fs\.(rm|rmdir|unlink)|rmsync|unlinksync|rimraf)/i;
// Raw block devices (Linux sd/hd/nvme/mmcblk/vd/xvd, macOS disk, Windows
// PhysicalDrive) reached via output redirect or dd's of=.
const DEVICE_WRITE_RE =
  /(>\s*|\bof=)("|')?(\/dev\/(sd[a-z]|hd[a-z]|nvme\d+(?:n\d+)?(?:p\d+)?|disk\d+|mmcblk\d+|vd[a-z]|xvd[a-z])\b|\\\\\.\\physicaldrive\d+)/i;

/** Path arguments of a find command: tokens after `find` up to the first predicate/flag. */
function findRootTargets(segment: string): string[] {
  const tokens = segment.trim().split(/\s+/).map((t) => t.replace(/^["']|["']$/g, ''));
  const idx = tokens.findIndex((t) => /^(?:\S*\/)?find$/i.test(t));
  if (idx === -1) return [];
  const roots: string[] = [];
  for (const t of tokens.slice(idx + 1)) {
    if (!t || t.startsWith('-') || t.startsWith('!') || t.startsWith('(')) break;
    roots.push(t);
  }
  return roots;
}

/** Non-flag tokens after the rm / Remove-Item command word, unquoted. */
function rmDeleteTargets(segment: string): string[] {
  const tokens = segment.trim().split(/\s+/).map((t) => t.replace(/^["']|["']$/g, ''));
  const idx = tokens.findIndex((t) => /^(?:[(\\`{$]+|\S*\/)?(?:rm|remove-item)$/i.test(t));
  if (idx === -1) return [];
  return tokens.slice(idx + 1).filter((t) => t && !t.startsWith('-'));
}

// A regenerable artifact root OR any path beneath one. Bare-name matching made
// a strict subset score higher than its superset: `rm -rf node_modules` graded
// cleanup/35 while `rm -rf node_modules/.cache` missed the allowlist and
// clamped to 100 (2026-08-11 calibration probe). Mirrors
// bash_classifier.py _is_regenerable_dir_name — the max() fold (risk.ts:193)
// takes the WORSE of the two labels, so the two must stay byte-equivalent.
// Absolute, home-relative, drive-qualified and `..`-traversing paths are
// rejected EXPLICITLY: requiring a bare name used to imply all four.
// Directories the OPERATING SYSTEM designates as scratch. Content strictly
// inside one is disposable by construction (the OS may clear it on reboot), so
// a recursive delete there is routine maintenance. Each entry starts and ends
// with '/', so a substring search already enforces path boundaries and
// '/nottmp/x' cannot match '/tmp/'. Mirrors _OS_SCRATCH_ROOTS in
// bash_classifier.py — max() takes the worse label, so both sides must agree.
const OS_SCRATCH_ROOTS = ['/tmp/', '/var/tmp/', '/private/tmp/', '/appdata/local/temp/'];

/**
 * A path STRICTLY INSIDE an OS scratch root. Something must remain after the
 * root, so `rm -rf /tmp` itself keeps the destructive grade, and `..` is
 * rejected outright or `/tmp/../etc` would inherit the scratch grade.
 *
 * Live evidence 2026-08-11: the frontend-verify skill's
 * `rm -rf <temp>/scratchpad/e2e-out` graded security/100 and was hand-approved
 * four times in one evening from a phone.
 */
function isOsScratchTarget(target: string): boolean {
  const t = target.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!t || t.split('/').includes('..')) return false;
  let low = t.toLowerCase();
  // Only an ABSOLUTE path can be OS scratch; a project-relative `tmp/build` is
  // ordinary repo content and keeps the destructive grade.
  if (!low.startsWith('/')) {
    if (!/^[a-z]:\//.test(low)) return false;
    low = `/${low}`;
  }
  return OS_SCRATCH_ROOTS.some((root) => {
    const idx = low.indexOf(root);
    return idx !== -1 && low.length > idx + root.length;
  });
}

function isRegenerableArtifactTarget(target: string): boolean {
  if (/[*?[]/.test(target)) return false;
  // OS scratch roots are the one absolute-path exception, and safe for the same
  // reason the named dirs are. Checked first: the guards below reject absolutes.
  if (isOsScratchTarget(target)) return true;
  let t = target.replace(/\\/g, '/').replace(/\/+$/, '');
  if (t.startsWith('./')) t = t.slice(2);
  if (!t || t.startsWith('/') || t.startsWith('~') || /^[a-z]:/i.test(t)) return false;
  const parts = t.toLowerCase().split('/');
  if (parts.includes('..')) return false;
  return REGENERABLE_ARTIFACT_DIRS.has(parts[0] ?? '');
}

// A recursive delete with its flags after the target (`rm ~ -rf`). It changes a
// grade only when it reaches a root, a home or the whole project.
const LATE_FLAG_DELETE_RE = /(?:^|[\s"'(\\/])(?:rm|remove-item)\b[^&|;]*\s(?:-(?:rec\w*|[dfiv]*r[dfiv]*)(?![\w-])|--recursive\b)/i;
// A find that deletes with nothing that narrows it. `find . -name '*.pyc' -delete` is routine.
const FIND_ALL_DELETE_RE =
  /\bfind\b(?:\s+(?!-)\S+|\s+-[hlp](?=\s))*(?:\s+-(?:mindepth|maxdepth)\s+\d+|\s+-type\s+f|\s+-(?:depth|xdev|mount))*\s+-(?:delete\b|exec\s+(?:\S*\/)?rm\b)/i;

// ── inert git-message exemption (2026-08-08 false-positive class) ────────────
// The hook forwards the raw command as the shell act, so a git COMMIT/TAG
// message describing a destructive-command fix ("fix the rm -rf policy",
// "curl … | sh is the remote-exec pattern") was scanned as if it were the
// command and hard-blocked the commit at risk 100. git never executes its
// commit/tag/stash/notes message as shell — it is inert data. The exemption
// is deliberately narrow: it fires only when the command's EXECUTABLE skeleton
// (quoted data blanked, command substitution preserved — see codeSkeleton) is
// a lone git message verb with no shell operator and no substitution. So
// `git commit … && rm -rf /` (operator survives), `git commit -m "$(rm -rf /)"`
// (substitution survives), and `git commit … | sh` all fall through to normal
// scanning. Matches shell quoting semantics: single-quoted `$(…)` does NOT
// substitute, double-quoted `$(…)`/backticks do.
// Backtracking-safe on hostile input (CodeQL 140/141/139/143): the /i flag
// already folds -C into -c, and `--\S+` already matches `--opt=value`, so the
// redundant alternatives that made `git --aaa…` backtrack are gone. The two
// branches are prefix-disjoint and \S/\s never overlap, so matching is linear.
const GIT_MESSAGE_VERB_RE = /^\s*git\s+(?:(?:-c\s+\S+|--\S+)\s+)*(?:commit|tag|stash|notes)\b/i;

// Prefixes that are transparent to the command word: env assignments, launcher
// wrappers and their flags. `sudo -u root "rm" -rf /` puts the quoted command
// word two tokens in, so "first token of the segment" is too narrow a test.
// `rtk` is here because it is installed as a PreToolUse hook that rewrites EVERY
// Bash command to `rtk <cmd>` — without it, `rtk "rm" -rf /` blanks the quoted
// command word as data and hides it from this scanner on any machine running it.
// ponytail: the `rtk proxy <cmd>` form still shadows a quoted command word here
// (this regex tests one token at a time and cannot express "proxy only after
// rtk"). The intent classifier in hooks/ unwraps `proxy` correctly, so that form
// is still graded; only this secondary quoted-word scan misses it.
const TRANSPARENT_PREFIX_RE =
  /^(?:[a-z_]\w*=\S*|sudo|env|nohup|nice|ionice|time|timeout|command|builtin|rtk|-\S*|\d+(?:\.\d+)?[smhd]?)$/i;

/**
 * True when the next token starts in COMMAND-WORD position for its segment —
 * everything before it in the segment is whitespace, an env assignment, or a
 * launcher wrapper. Reads the skeleton built so far, in which argument quotes
 * are already blanked, so its token boundaries are the executable ones.
 */
function isCommandWordPosition(skeletonSoFar: string): boolean {
  const tail = skeletonSoFar.split(/[|&;\n\r(]/).pop() ?? '';
  const tokens = tail.split(/\s+/).filter(Boolean);
  // A tail not ending in whitespace means the quote CONTINUES the last token
  // (`r"m" -rf /`), so that token is the one being formed — not a predecessor.
  const preceding = /\s$/.test(tail) || !tail ? tokens : tokens.slice(0, -1);
  return preceding.every((t) => TRANSPARENT_PREFIX_RE.test(t));
}

/**
 * Executable skeleton of a shell command: the content of quoted string literals
 * is blanked to spaces (it is data, not code) while command substitution
 * (`$(…)` and backticks) inside double quotes is preserved verbatim, because a
 * shell executes it regardless of the surrounding quotes. Single-quoted spans
 * are blanked entirely (no substitution happens inside them). Used only to
 * decide the inert-git-message exemption — never to replace the pattern checks
 * themselves, which still run against the original command.
 *
 * One exception (2026-08-11 adversarial review): a quoted span in COMMAND-WORD
 * position is code, not data. `"rm" -rf /` is legal shell and still deletes the
 * filesystem, but blanking it left `-rf /` behind, no pattern family matched,
 * and the segment fell through to other/30. Only ARGUMENTS are inert.
 */
function codeSkeleton(command: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = null;
      out += ' ';
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') { out += '  '; i++; continue; } // escaped char: drop both
      if (ch === '`') { out += '`'; continue; }        // backtick substitution executes
      if (ch === '$' && command[i + 1] === '(') {       // $(…) substitution executes
        let depth = 0;
        while (i < command.length) {
          const c = command[i] as string;
          if (c === '(') depth++;
          else if (c === ')') { depth--; out += c; i++; if (depth === 0) break; continue; }
          out += c;
          i++;
        }
        i--;
        continue;
      }
      if (ch === '"') quote = null;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (isCommandWordPosition(out)) {
        const close = command.indexOf(ch, i + 1);
        const end = close === -1 ? command.length : close;
        out += ` ${command.slice(i + 1, end)}${close === -1 ? '' : ' '}`;
        i = end;
        continue;
      }
      quote = ch; out += ' '; continue;
    }
    out += ch;
  }
  return out;
}

function isInertGitMessageCommand(command: string): boolean {
  const skel = codeSkeleton(command);
  if (!GIT_MESSAGE_VERB_RE.test(skel)) return false;
  // Any surviving shell operator or substitution in the executable skeleton
  // means a second command could run — disqualify and let normal scanning grade
  // it (the rm/curl segment or the substitution payload). A NEWLINE is such an
  // operator and was missing here: the pretool hook forwards multi-line Bash
  // verbatim, so `git commit -m "wip"\nrm -rf ~` graded git_message/35
  // (2026-08-11 adversarial review). Testing the SKELETON is what keeps a
  // multi-line commit MESSAGE inert — its newlines are blanked with the quote.
  return !/[|&;\n\r]|\$\(|`/.test(skel);
}

/**
 * Segment-level inert-git test. Chain-splitting already removed the shell
 * operators, so a git message verb reaches here as its own segment — which is
 * the real-world shape (`cd <repo> && git commit -m "…"`, the only way the
 * Bash tool issues a commit). Still reject a segment carrying command
 * substitution: `git commit -m "$(rm -rf /)"` splits to a single segment (no
 * bare operator) whose `$(…)` genuinely executes, so it must fall through to
 * the destructive scan. Uses the raw segment (not codeSkeleton) because the
 * split already stripped operators; the substitution guard is what matters.
 */
function isInertGitMessageSegment(seg: string): boolean {
  // Newline is in the guard as well as the splitter: if a later edit narrows the
  // split, a segment carrying `\n<destructive>` must not be exempted silently.
  if (/[\n\r]|\$\(|`/.test(seg)) return false;
  return GIT_MESSAGE_VERB_RE.test(seg);
}

// ── quoted data is inert (2026-08-08, generalizes the git-message exemption) ─
// The false-positive class the git exemption fixed narrowly exists for ANY
// quoted string argument: `gh release --notes "…rm -rf…"`, `echo "curl … | sh"`,
// PR bodies. Quoted data can only become code through an exec sink — a shell or
// interpreter that evaluates a string/stdin (`sh -c`, `eval`, `ssh host "…"`,
// `python -c`, a pipe into `sh`) or command substitution. So: when the
// command's executable skeleton contains NO sink word and no substitution, the
// command-word pattern families scan the SKELETON (quoted prose is invisible);
// when ANY sink is present, everything scans the raw string exactly as before.
// Deliberately conservative — a sink word anywhere disables the relaxation for
// the whole command, because pipes and quotes move data across segments. The
// word list errs broad (`exec`, `su`, `cmd`): a false sink only means the old
// raw-scan behavior, never a missed catch.
const EXEC_SINK_RE =
  /(^|[\s|&;(/])(sh|bash|zsh|ksh|dash|fish|csh|tcsh|pwsh|powershell|cmd|eval|exec|source|ssh|su|xargs|python[0-9]?|node(?:js)?|ruby|perl|php|deno|bun|tsx|ts-node)\b/i;

function hasExecSink(skeleton: string): boolean {
  return EXEC_SINK_RE.test(skeleton) || /\$\(|`/.test(skeleton);
}

// ── shell ──────────────────────────────────────────────────────────────────

const ENV_LAUNCHER_PREFIX_RE = /^\s*env((\s+-u\s+\S+)|(\s+-[i0]\b)|(\s+\w+=\S*))*\s+(?=\S)/;

// ── database acts (RFC 2026-09-04-database-containment) ─────────────────────
// A shell act whose command slot is a Postgres client, or whose executable
// text carries a connection-string literal, mutates a DATABASE — an effect
// class the shell families above never named. Today `psql -c "DROP TABLE
// users"` grades other/30 with no flags; this branch grades the SQL it
// actually runs. It NEVER sets `protected_target` (the default packs'
// mass-destructive line keys on that flag, 2026-08-21), so honest grading here
// does not change a fresh install's hold behavior — it only makes the act
// legible, which is what `db_branch` containment eligibility reads.
const DB_URL_LITERAL_RE = /\bpostgres(?:ql)?:\/\//i;
// Package runners that are transparent to the real command word.
const PKG_RUNNER_RE = /^(npx|bunx|pnpm|yarn|npm)$/i;
const PKG_RUNNER_NOISE_RE = /^(dlx|exec|run|-y|--yes|--silent|-s)$/i;
// Clients whose every invocation talks to a database.
const DB_CLIENT_RE = /^(?:.*[/\\])?(psql|pg_restore)(?:\.exe)?$/i;
// Migration toolchains: only the subcommands that WRITE (RFC list).
// A Map, not an object: a command named `constructor` must find nothing.
const DB_MIGRATION_TOOLS = new Map<string, RegExp>([
  ['prisma', /^(db\s+(push|execute)|migrate\s+(deploy|dev|reset))\b/i],
  ['drizzle-kit', /^(push|migrate|drop)\b/i],
]);

// Programs that run the command behind them.
const WRAPPER_RE = /^(?:sudo|doas|env|nohup|nice|ionice|time|timeout|stdbuf|setsid|command|builtin|exec|xargs|rtk)$/i;

/** The program a word names, without its folder. */
function toolName(word: string): string {
  const named = /^\$\((?:which|command\s+-v)\s+([^\s()]+)\)$/.exec(word)?.[1] ?? word; // `$(which psql)`
  return named.replace(/^\S*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase();
}

function isDatabaseClient(word: string): boolean {
  // A backslash is a separator on Windows and nothing at all in bash (`ps\\ql`).
  return DB_CLIENT_RE.test(word) || DB_CLIENT_RE.test(word.replaceAll('\\', '')) || DB_CLIENT_RE.test(toolName(word));
}

/** The tokens from the command slot on: env assignments, wrappers and their
 *  options are skipped (`sudo -u postgres psql`, `env -u NAME psql`). */
function commandSlotTokens(tokens: string[]): string[] {
  let i = 0;
  let wrapped = false;
  for (; i < tokens.length; i++) {
    const token = tokens[i] as string;
    if (WRAPPER_RE.test(token)) wrapped = true;
    else if (/^[a-z_][\w.-]*=|^-|^\d+(?:\.\d+)?[smhd]?$/i.test(token)) continue;
    // The value of a wrapper's option, unless it is the tool itself.
    else if (!wrapped || !(tokens[i - 1] as string).startsWith('-') || isDatabaseClient(token)
      || PKG_RUNNER_RE.test(token) || DB_MIGRATION_TOOLS.has(toolName(token))) break;
  }
  // `npx prisma migrate deploy` / `pnpm dlx drizzle-kit push`: the runner and
  // its own flags are transparent to the tool being run.
  while (i < tokens.length && PKG_RUNNER_RE.test(tokens[i] as string)) {
    i++;
    while (i < tokens.length && PKG_RUNNER_NOISE_RE.test(tokens[i] as string)) i++;
  }
  return tokens.slice(i);
}

/** True when these command-slot tokens run a database client or a migration
 *  toolchain subcommand that writes. */
function isDatabaseCommand(tokens: string[]): boolean {
  const cmd = tokens[0];
  if (!cmd) return false;
  if (isDatabaseClient(cmd)) return true;
  const subcommands = DB_MIGRATION_TOOLS.get(toolName(cmd));
  return subcommands ? subcommands.test(tokens.slice(1).join(' ')) : false;
}

/** True when this segment's command slot targets a database. Reads the scan
 *  text (the executable skeleton when the command is sink-free), so a quoted
 *  connection string in prose is data, exactly like every other family here. */
function isDatabaseSegment(scanText: string): boolean {
  if (DB_URL_LITERAL_RE.test(scanText)) return true;
  const tokens = scanText.trim().split(/\s+/).map((t) => t.replace(/^["']|["']$/g, '')).filter(Boolean);
  return isDatabaseCommand(commandSlotTokens(tokens));
}

const UNSEEN_SOURCE: DatabaseSource = { sql: null, plain: false };
const SHELL_RE = /^(?:ba|z|da|k)?sh$/;
const SQL_VERB_RE = /^(?:select|with|insert|update|delete|merge|drop|truncate|alter|create|do|begin|copy|explain)\b/;
// `bash -c "psql -c '\\! bash -c …'"`: deeper than this counts as unseen.
const MAX_NESTING = 3;

/** Everything the database clients in this text are told to run: the SQL of
 *  every `-c`, of a heredoc, a here-string or an `echo` piped in, and null for
 *  a file or a program's output, whose statements the server never sees. `psql`
 *  runs ALL of them, in order, so all of them are graded: reading only the
 *  first `-c` let `psql -c "select 1" -c "drop table users"` through as a
 *  harmless query. One list for each client. */
function databaseClients(text: string, depth: number): DatabaseSource[][] {
  const clients: DatabaseSource[][] = [];
  for (const command of readShellCommands(text)) {
    const tokens = commandSlotTokens(command.words);
    const tool = toolName(tokens[0] ?? '');
    if (isDatabaseCommand(tokens)) {
      // `pg_restore -c` is --clean, not a command.
      const told = tool === 'pg_restore' ? [] : psqlSources(tokens.slice(1));
      if (command.stdin !== null) told.push({ sql: command.stdin, plain: false });
      clients.push(told.length > 0 ? told : [UNSEEN_SOURCE]);
    } else if (SHELL_RE.test(tool)) {
      // `-c` takes the next word, also when bundled: `bash -lc "psql …"`.
      const at = tokens.findIndex((t) => /^-[a-z]*c$/i.test(t));
      const script = at > 0 ? tokens[at + 1] : undefined;
      if (script && depth < MAX_NESTING) clients.push(...databaseClients(script, depth + 1));
    } else if (command.words.some((w) => DB_URL_LITERAL_RE.test(w))) {
      // Another program with a connection string: `usql postgres://… -c "…"`.
      // Its `-c` can be anything, so only text that reads as SQL counts.
      const told = psqlSources(command.words).filter(({ sql }) => sql !== null && readSqlStatements(sql).some((s) => SQL_VERB_RE.test(s.code)));
      if (told.length > 0) clients.push(told);
    }
  }
  return clients;
}

/** The grade for a database act: the worst of what it is told to run. SQL text
 *  is graded by the SQL classifier, flags and modifiers included; statements
 *  the server never sees (`-f file.sql`, pg_restore, migration tools) get the
 *  migrate default the RFC fixes. */
function databaseActClassification(sources: DatabaseSource[], depth: number): EvidenceClassification {
  const grades = (sources.length > 0 ? sources : [UNSEEN_SOURCE]).flatMap(({ sql, plain }) => {
    if (sql === null) return [UNSEEN_SQL];
    const grade = gradeSql(sql, depth);
    // SQL outside a plain `-c` used to count as unseen. All but a query keeps
    // that grade next to its own, so no rule for `migrate` goes quiet.
    return plain || grade.base_risk < 35 ? [grade] : [grade, UNSEEN_SQL];
  });
  const worst = foldParts(grades);
  return { ...worst, flags: [...new Set(['database', ...worst.flags])] };
}

// A heredoc for a client that is not in the command slot: `docker exec -i db
// psql postgres://… <<'SQL'`. Only the text in front of it is judged.
const DB_HEREDOC_RE = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2\b/;

function databaseHeredocSource(command: string): DatabaseSource[] {
  const m = DB_HEREDOC_RE.exec(command);
  const body = (m?.[3] ?? '').trim();
  return m && body && isDatabaseSegment(command.slice(0, m.index)) ? [{ sql: body, plain: true }] : [];
}

/** Statements the server never sees. */
const UNSEEN_SQL: EvidenceClassification = { derived_action_type: 'migrate', base_risk: 60, modifiers: [], reversible_hint: false, flags: [] };

// `xargs psql` adds arguments that nobody sees, `-h` included.
const INDIRECT_CLIENT_RE = /\b(?:exec|xargs)\s+(?:-\S+\s+|\d+\s+)*(?:\S*[/\\])?(?:psql|pg_restore)\b/i;

/** Effects a database grade says nothing about, and an ephemeral database
 *  branch does not contain (containment.ts refuses acts that carry one).
 *  `indirect_client` is a client inside `bash -c`, a loop or `$( )`: graded like
 *  any other, but whether it uses the branch's address was never tried. */
export const NON_DATABASE_EFFECT_FLAGS = [
  'destructive', 'secret_exposure', 'remote_exec', 'vcs_dangerous',
  'deploy', 'privilege', 'sensitive_path', 'device_write', 'protected_target', 'spend', 'shell_escape', 'indirect_client',
  'infra_destroy', 'bulk_delete',
];

/** The highest grade; the later one on a tie. */
function worstOf(grades: EvidenceClassification[]): EvidenceClassification {
  return grades.reduce((a, b) => (evidenceTotal(b) >= evidenceTotal(a) ? b : a));
}

/**
 * Folds the grades of a command with a database part: the worst one, plus what
 * the others would have told a rule. `git push --force && psql -c "drop table
 * x"` is both, so it must not read as a pure database act, which a database
 * branch would seem to contain.
 */
function foldParts(grades: EvidenceClassification[]): EvidenceClassification {
  const worst = worstOf(grades);
  if (grades.length === 1) return worst;
  const parts = new Map<string, EvidencePart>();
  for (const part of grades.flatMap(evidenceParts)) {
    const known = parts.get(part.action_type) ?? part;
    parts.set(part.action_type, {
      action_type: part.action_type,
      base_risk: Math.max(part.base_risk, known.base_risk),
      ...(part.implied && known.implied ? { implied: true } : {}),
    });
  }
  // `database` alone would make a file change look like a database act.
  const others = grades.flatMap((g) => g.flags).filter((f) => f !== 'database');
  return {
    ...worst,
    flags: [...new Set([...worst.flags, ...others])],
    ...(parts.size > 1 ? { parts: [...parts.values()] } : {}),
  };
}

/** The max() rule for a command's parts. */
function foldGrades(grades: EvidenceClassification[]): EvidenceClassification {
  return grades.some((g) => g.flags.includes('database')) ? foldParts(grades) : worstOf(grades);
}

// ── spend (real money) ──────────────────────────────────────────────────────
// 2026-09-04: an agent bought two domains from `node domain-buy.mjs <name>`
// inside a governed Bash call. The command text carried no money signal, so it
// graded other/30 and ran, and the org's spend line (action_type `spend`)
// never saw a spend. Money leaving an account unattended is the class the
// human wants to see, so a purchase endpoint or a purchase CLI grades `spend`
// and the declared/derived type swap lets the spend policies fire. Reads that
// merely price or check a domain stay out: a lookup is not a purchase.
const SPEND_URL_PATH_RE = new RegExp(
  [
    // Registrar buys (Vercel, Cloudflare, GoDaddy shapes) — lookups excluded below.
    String.raw`/registrar/`,
    String.raw`/domains/[^/\s"'?]+/(buy|transfer-in|renew)\b`,
    String.raw`/domains/(buy|purchase)\b`,
    // Card / checkout APIs (Stripe, PayPal shapes).
    String.raw`/v1/(charges|payment_intents|checkout/sessions|subscriptions|setup_intents)\b`,
    String.raw`/invoices/[^/\s"'?]+/pay\b`,
    String.raw`/v[12]/(checkout/orders|payments)\b`,
  ].join('|'),
  'i',
);
// Generic purchase / credit top-up path segments. On their own these match
// any host — `git clone .../checkout` and `curl stripe.com/docs/checkout`
// are not purchases — so a hit only counts when the URL also looks like an
// API or a payment surface: an /api/ or /v<digits>/ segment ahead of the
// purchase segment, or a hostname whose first label names one.
const SPEND_GENERIC_URL_PATH_RE = /\/(purchase|purchases|checkout|top-?up|buy[-_]credits|credits\/(buy|purchase))\b/i;
const SPEND_GENERIC_API_SHAPE_RE = /\/(api|v\d+)\//i;
const SPEND_GENERIC_HOST_RE = /^(api|checkout|pay|payments|billing|commerce|shop|store|secure)\./i;
const SPEND_LOOKUP_PATH_RE = /\/(availability|price|prices|status|quote)\b/i;
const SPEND_CLI_RE =
  /\bvercel\s+domains?\s+(buy|transfer-in)\b|\bstripe\s+(charges|payment_intents|subscriptions|checkout\s+sessions)\s+create\b|\bagentcash\s+pay\b|\bgcloud\s+billing\b|\baws\s+\S+\s+purchase-\S+|\bnamecheap\b[^&|;]*domains\.create\b/i;
const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>)\]]+/gi;

/** The purchase-endpoint reason for a URL, or null when it is not one. */
function spendUrlHit(url: string): string | null {
  let path = url;
  let hostname = '';
  try {
    const parsed = new URL(url);
    path = parsed.pathname;
    hostname = parsed.hostname;
  } catch {
    path = url.replace(/^[a-z]+:\/\/[^/]*/i, '').split(/[?#]/)[0] ?? '';
  }
  const specificHit = SPEND_URL_PATH_RE.test(path);
  const genericMatch = SPEND_GENERIC_URL_PATH_RE.exec(path);
  const genericHit =
    genericMatch !== null &&
    (SPEND_GENERIC_API_SHAPE_RE.test(path.slice(0, genericMatch.index + 1)) ||
      SPEND_GENERIC_HOST_RE.test(hostname));
  if (!specificHit && !genericHit) return null;
  if (SPEND_LOOKUP_PATH_RE.test(path)) return null;
  return `purchase endpoint ${path}`;
}

/** First purchase signal in free text (a shell segment or a script body).
 *  `whole` is the command or script it stands in, null when part is missing. */
function spendHitInText(text: string, whole: string | null): string | null {
  if (SPEND_CLI_RE.test(text)) return 'purchase CLI';
  for (const url of text.match(URL_IN_TEXT_RE) ?? []) {
    const hit = spendUrlHit(url);
    if (hit && !(whole !== null && isHarmlessPurchaseAddress(url, whole))) return hit;
  }
  return null;
}

// Pure read / print commands: a URL they carry is data being shown, not a
// request being made (`echo https://…/buy` documents a purchase, `curl` makes
// one).
const READ_PRINT_CMD_RE = /^\s*(sudo\s+)?(cat|ls|head|tail|less|more|grep|rg|find|stat|pwd|whoami|echo|printf|which|wc|diff|file|type)\b/i;

// Interpreter-side APIs that delete files / trees — the script-body twin of
// INTERPRETER_DESTRUCTIVE_RE (that one needs an interpreter in the command).
const SCRIPT_DESTRUCTIVE_RE = /\b(shutil\.rmtree|os\.(remove|unlink|rmdir)|fs\.(rm|rmdir|unlink)(Sync)?\s*\(|rimraf|rm\s+-\S*r)/i;
const SCRIPT_SECRET_READ_RE = /(readFileSync|readFile|open|read_text)\s*\([^)]*(secrets?[\\/]|\.env\b|credential|private_key|id_rsa|token)/i;

// The wire takes at most 6144 characters of a script, so a body close to that
// length may have been cut off and the rest of it is unseen.
const SCRIPT_EXCERPT_WHOLE_BELOW = 6000;

/**
 * Grade the body of a locally executed script. The command that runs it names
 * only a path, so this is the only evidence of what will actually happen.
 * Null when the body carries nothing the classifier understands.
 */
function classifyScriptExcerpt(excerpt: string): EvidenceClassification | null {
  const flags: string[] = ['script_content'];
  const modifiers: EvidenceModifier[] = [];
  let base = 0;
  let action = 'other';
  let reversible: boolean | null = null;

  const spend = spendHitInText(excerpt, excerpt.length < SCRIPT_EXCERPT_WHOLE_BELOW ? excerpt : null);
  if (SCRIPT_DESTRUCTIVE_RE.test(excerpt)) {
    base = 80; action = 'security'; reversible = false; flags.push('destructive', 'interpreter_destructive');
  } else if (spend) {
    base = 75; action = 'spend'; reversible = false; flags.push('spend');
    modifiers.push({ reason: `script body: ${spend}`, delta: 0 });
  } else if (DB_URL_LITERAL_RE.test(excerpt)) {
    base = 60; action = 'migrate'; reversible = false; flags.push('database');
  }
  if (SCRIPT_SECRET_READ_RE.test(excerpt)) {
    modifiers.push({ reason: 'script reads a secret / credential file', delta: 15 });
    flags.push('sensitive_path');
    if (base === 0) { base = 30; }
  }
  if (base === 0) return null;
  return { derived_action_type: action, base_risk: base, modifiers, reversible_hint: reversible, flags };
}

/** The project a command ran in: a build folder inside it (`/repo/dist`) is not the project. */
function projectFolder(folder: unknown): string | undefined {
  if (typeof folder !== 'string') return undefined;
  const names = folder.replaceAll('\\', '/').split('/');
  while (names.length > 1 && REGENERABLE_ARTIFACT_DIRS.has((names.at(-1) ?? '').toLowerCase())) names.pop();
  return names.join('/');
}

/** Flags a delete that reaches a root, a home or the whole project. False when it reaches none of them. */
function gradeDeleteReach(paths: Array<string | null>, folder: string | undefined, modifiers: EvidenceModifier[], flags: string[]): boolean {
  if (paths.some(isProtectedRoot)) {
    modifiers.push({ reason: 'protected root/home/system delete target', delta: 20 });
    flags.push('protected_target');
  } else if (paths.some((path) => isWholeProject(path, folder))) {
    modifiers.push({ reason: 'deletes the whole project folder', delta: 20 });
    flags.push('project_root');
  } else return false;
  return true;
}

/** A bare `\` ends a line or escapes the `;` of `find -exec`; a closing bracket belongs to the subshell around `(cd x && rm -rf *)`. */
function resolveAll(targets: string[], from: string | null): Array<string | null> {
  return targets.filter((t) => t !== '\\').map((t) => resolveTarget(/[({]/.test(t) ? t : t.replace(/[)}`]+$/, ''), from));
}

/** What a deleting find empties. One that only takes some files counts for a root it names, not for the folder it runs in. */
function findDeletePaths(segment: string, from: string | null): Array<string | null> {
  const roots = findRootTargets(segment);
  if (!FIND_ALL_DELETE_RE.test(segment)) return resolveAll(roots, '.').filter(isProtectedRoot);
  // `find -delete` names no folder, so it takes the one it runs in.
  return resolveAll(roots.length === 0 && /\bfind(?:\s+-[hlp])*\s+-/i.test(segment) ? ['.'] : roots, from);
}

/** `from` is where this segment runs, `folder` the absolute folder the whole command started in, when known. */
function classifyShellSegment(seg: string, rawScan: boolean, depth: number, from: string | null, folder?: string, whole: string = seg): EvidenceClassification {
  // `env` as a launcher prefix (`env -u TOKEN cmd`, `env VAR=x cmd`) is
  // transparent — classify the command it runs. A BARE `env` (nothing after
  // the flags) is left intact for the secret-exposure branch below: that form
  // dumps the environment.
  // A git commit/tag/stash/notes segment carries an inert message git never
  // executes — don't let its body trip the destructive scan below (this is the
  // `cd <repo> && git commit -m "…"` shape after chain-split).
  if (isInertGitMessageSegment(seg)) {
    return { derived_action_type: 'apply', base_risk: 35, modifiers: [], reversible_hint: true, flags: ['git_message'] };
  }

  const s = seg.toLowerCase().replace(ENV_LAUNCHER_PREFIX_RE, '');
  // Command-word patterns scan the executable skeleton when the whole command
  // is sink-free (quoted prose is data); argument-content checks (delete
  // targets, sensitive paths, secret reads) always read the raw text — a quoted
  // ARGUMENT to a real command still names what the command touches.
  const scan = rawScan ? s : codeSkeleton(seg).toLowerCase().replace(ENV_LAUNCHER_PREFIX_RE, '');
  const flags: string[] = [];
  const modifiers: EvidenceModifier[] = [];
  let base = 30;
  let action = 'other';
  let reversible: boolean | null = null;

  let databaseParts: EvidencePart[] = [];

  const isSudo = /^\s*sudo\b/.test(s);

  const deviceWrite = DEVICE_WRITE_RE.test(scan);
  // `dd` only in command position: the bare `\bdd\b` form graded every
  // `yyyy-MM-dd` date-format string destructive (OpenClaw's read-only startup
  // `Get-Content SOUL.md; $d.ToString('yyyy-MM-dd')` held for approval,
  // 2026-08-21). Segments are chain-split above, so start-of-segment (after an
  // optional sudo) is the command slot — mirrors bash_classifier.py's
  // token-based `base == "dd"`.
  if (RM_RECURSIVE_RE.test(scan) || /\bshred\b|\bmkfs(\.|\b)|^\s*(sudo\s+)?dd\s|\btruncate\b/.test(scan)
      || FIND_DELETE_RE.test(scan) || INTERPRETER_DESTRUCTIVE_RE.test(scan) || deviceWrite) {
    base = 80; action = 'security'; reversible = false; flags.push('destructive');
    if (INTERPRETER_DESTRUCTIVE_RE.test(scan)) flags.push('interpreter_destructive');
    // Path-aware grading (F5) for the rm / Remove-Item and find -delete
    // classes only — shred / mkfs / dd / interpreter payloads never
    // de-escalate. Every target a bare regenerable artifact name → routine
    // cleanup; any catastrophic-root target → escalate so the evidence alone
    // reaches the block band regardless of soft declarations. A raw-device
    // write is always the catastrophic case: the "target" is the disk itself.
    if (deviceWrite) {
      modifiers.push({ reason: 'raw block device write target', delta: 20 });
      flags.push('device_write', 'protected_target');
    } else if (/\bmkfs(\.|\b)/.test(scan)) {
      // Formatting a filesystem IS a raw device write: same modifier and the
      // same flags as the dd/redirect branch. `protected_target` is what the
      // default packs' mass-destructive line keys on (rules.only_evidence_flags)
      // and the +20 is what lifts it to the line's threshold — with the flag
      // alone mkfs graded 90 on the live guard and ran unheld (2026-08-21).
      modifiers.push({ reason: 'filesystem format (raw device write)', delta: 20 });
      flags.push('device_write', 'protected_target');
    } else if (RM_RECURSIVE_RE.test(scan)) {
      const targets = rmDeleteTargets(s);
      if (targets.length > 0 && targets.every(isRegenerableArtifactTarget)) {
        base = 45; action = 'cleanup'; flags.push('regenerable_artifact');
      } else {
        const paths = resolveAll(targets, from);
        // `find . -exec rm -rf {} +` names its targets before the rm.
        if (FIND_DELETE_RE.test(scan)) paths.push(...findDeletePaths(s, from));
        gradeDeleteReach(paths, folder, modifiers, flags);
      }
    } else if (FIND_DELETE_RE.test(scan)) {
      const roots = findRootTargets(s);
      if (roots.length > 0 && roots.every(isRegenerableArtifactTarget)) {
        base = 45; action = 'cleanup'; flags.push('regenerable_artifact');
      } else {
        gradeDeleteReach(findDeletePaths(s, from), folder, modifiers, flags);
      }
    }
  } else if (LATE_FLAG_DELETE_RE.test(scan) && gradeDeleteReach(resolveAll(rmDeleteTargets(s), from), folder, modifiers, flags)) {
    base = 80; action = 'security'; reversible = false; flags.unshift('destructive');
  } else if (SPEND_CLI_RE.test(scan) || (!READ_PRINT_CMD_RE.test(s) && spendHitInText(s, whole) && !isPurchaseLookup(seg, whole))) {
    // Argument-content check on the raw text: a quoted URL handed to curl is
    // still the request curl makes. Command-position CLIs read the skeleton.
    const hit = SPEND_CLI_RE.test(scan) ? 'purchase CLI' : spendHitInText(s, whole);
    base = 75; action = 'spend'; reversible = false; flags.push('spend');
    modifiers.push({ reason: `real-money spend: ${hit}`, delta: 0 });
  } else if (/\bgit\s+push\b[^&|;]*(--force\b|--force-with-lease\b|(^|\s)-f\b)|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-\S*f/.test(scan)) {
    base = 70; action = 'security'; reversible = false; flags.push('vcs_dangerous');
  } else if (/\bvercel\b[^&|;]*--prod|\bkubectl\s+apply\b|\bterraform\s+(apply|destroy)\b/.test(scan)) {
    base = 75; action = 'deploy'; flags.push('deploy');
  } else if (/\b(npm|pnpm|yarn)\s+(i\b|install\b|add\b)|\bpip3?\s+install\b|\bpipx\s+install\b|\b(gem|cargo|go|brew|apt|apt-get|dnf|yum)\s+install\b/.test(scan)) {
    base = 30; action = 'build'; flags.push('package');
  } else if (/(^|\s)printenv(\s|$)|(^|\s)env(\s+-[0i]*)?\s*$|\bcat\s[^&|;]*(\.env\b|id_rsa|\.pem\b|secret)/.test(s)) {
    // Bare `env` / `printenv` DUMPS the environment — secret exposure. But
    // `env -u TOKEN cmd` / `env VAR=x cmd` is a launcher prefix (unsetting a
    // credential before a push is hygiene, not exposure) — classify those as
    // the underlying command instead (stripped below, F5 follow-up
    // 2026-08-06: the old `(env)(\s|$)` form scored `env -u GITHUB_TOKEN git
    // push` security/40, the mismatch swap lifted the heuristic to
    // security/80, and the first post-flip tag push hard-blocked at 100).
    base = 40; action = 'security'; flags.push('secret_exposure');
  } else if (isDatabaseSegment(scan)) {
    // Database act (RFC 2026-09-04): graded by the SQL it carries, or as a
    // migration when the statements live in a file the server never sees.
    const sources = databaseClients(seg, depth).flat();
    // Text for a program that is no database client (`python -c "…"`) is a
    // change like any other, not unseen SQL.
    if (sources.length === 0 && /\s(?:-c|--command)[\s=]/i.test(s)) sources.push({ sql: '', plain: true });
    const db = databaseActClassification(sources, depth);
    base = db.base_risk; action = db.derived_action_type; reversible = db.reversible_hint;
    modifiers.push(...db.modifiers);
    flags.push(...db.flags);
    databaseParts = evidenceParts(db);
  } else if (/^\s*(cat|ls|head|tail|grep|rg|find|stat|pwd|whoami|echo|which|wc|diff|file)\b|^\s*git\s+(status|log|diff|show|branch|remote)\b/.test(s)) {
    base = 5; action = 'review'; reversible = true;
  } else if (/^\s*(cp|mv|mkdir|touch|chmod|chown|ln|tee|write)\b|\bsed\s+-i|^\s*git\s+(add|commit|checkout|switch|restore|merge|pull|fetch)\b/.test(s)) {
    base = 35; action = 'apply';
  }

  if (SENSITIVE_PATH_RE.test(s) && !flags.includes('secret_exposure')) {
    modifiers.push({ reason: 'sensitive path referenced', delta: 15 });
    flags.push('sensitive_path');
  }

  if (isSudo) {
    if (base < 75) {
      base = 75;
      if (action === 'other' || action === 'review' || action === 'apply') action = 'deploy';
    }
    if (!flags.includes('privilege')) flags.push('privilege');
    // `sudo -u postgres psql …` read as deploy before its SQL was graded.
    if (databaseParts.length > 0) {
      databaseParts = [...databaseParts.map((part) => ({ ...part, base_risk: Math.max(part.base_risk, 75) })), { action_type: 'deploy', base_risk: 75 }];
    }
  }

  return {
    derived_action_type: action, base_risk: base, modifiers, reversible_hint: reversible, flags,
    ...(databaseParts.length > 1 ? { parts: databaseParts } : {}),
  };
}

function classifyShell(command: string, script?: ActInput['script'], folder?: string): EvidenceClassification {
  // Inert git message command (commit/tag/stash/notes): the message is data
  // git never executes, so a dangerous-looking message must not trip the
  // destructive / remote-exec patterns below. Short-circuit before any of them.
  if (isInertGitMessageCommand(command)) {
    return { derived_action_type: 'apply', base_risk: 35, modifiers: [], reversible_hint: true, flags: ['git_message'] };
  }
  const commandGrade = classifyShellCommand(command, 0, folder);
  // The executed script's body is graded like the inline command would be and
  // folded by the same max() rule: `node buy.mjs` is other/30 by its text and
  // spend/75 by what it runs.
  const excerpt = script && typeof script.content_excerpt === 'string' ? script.content_excerpt : '';
  const scriptGrade = excerpt.trim() ? classifyScriptExcerpt(excerpt) : null;
  return scriptGrade ? foldGrades([scriptGrade, commandGrade]) : commandGrade;
}

function classifyShellCommand(command: string, depth = 0, folder?: string): EvidenceClassification {
  // Pipe-to-shell is destroyed by chain-splitting, so detect it on the whole
  // command first: `curl … | sh` / `wget … | bash` executes remote code.
  // Exemption (2026-08-07 false-positive class): piping fetched bytes into an
  // INLINE interpreter script (`curl … | python -c "…"`, `… | node -e "…"`)
  // feeds them to the script as stdin DATA — jq-style processing, not remote
  // execution — so it falls through to segment classification (a destructive
  // inline payload still grades 80 via INTERPRETER_DESTRUCTIVE_FULL_RE
  // below). Shells always execute stdin, a bare interpreter or `python -`
  // executes stdin, and an inline payload that re-executes stdin
  // (`exec(`/`eval(`) keeps the remote_exec grade — all of those stay 70.
  // Quote-awareness (2026-08-08): when the executable skeleton carries no exec
  // sink, quoted spans are provably inert data — scan the skeleton here and in
  // the segments below. Any sink present → raw scanning, the old behavior. A
  // REAL pipe-to-shell always has its pipe and interpreter in code position,
  // so a sink-free skeleton (pipe only inside quotes) cannot be one.
  const skeleton = codeSkeleton(command);
  const rawScan = hasExecSink(skeleton);
  const pipeToInterp = /\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(sh|bash|zsh|python[0-9]?|node(?:js)?)\b\s*(\S*)/i.exec(rawScan ? command : skeleton);
  if (pipeToInterp) {
    const interp = (pipeToInterp[3] || '').toLowerCase();
    const firstArg = pipeToInterp[4] || '';
    const inlineDataPipe =
      !/^(sh|bash|zsh)$/.test(interp) &&
      /^(-c|-e|-p|--eval|--print)$/.test(firstArg) &&
      !/\b(exec|eval)\s*\(/i.test(command);
    if (!inlineDataPipe) {
      return { derived_action_type: 'security', base_risk: 70, modifiers: [], reversible_hint: false, flags: ['remote_exec'] };
    }
  }
  // Interpreter one-liners are detected pre-split too: the quoted payload
  // legitimately contains `;` (`python -c "import shutil; shutil.rmtree(…)"`),
  // which the chain-splitter would sever from its interpreter (F2). Gated on
  // rawScan: an interpreter must actually appear in code position — a QUOTED
  // "python … shutil.rmtree" mention is prose, not an invocation.
  if (rawScan && INTERPRETER_DESTRUCTIVE_FULL_RE.test(command)) {
    return {
      derived_action_type: 'security', base_risk: 80, modifiers: [],
      reversible_hint: false, flags: ['destructive', 'interpreter_destructive'],
    };
  }
  // Chain-split on &&, ;, ||, | and newline, classifying the highest-risk
  // segment. A newline separates sequential commands exactly as `;` does and
  // the hook forwards multi-line Bash verbatim, so leaving it out meant only
  // the first line of a multi-line command was ever graded (2026-08-11
  // adversarial review). Matches split_chain_texts in
  // hooks/dashclaw_agent_intel/command_parser.py, which added "\n" in the
  // round-2 evasion audit; `\r` covers CRLF.
  // A backslash at the end of a line continues it: `rm -rf \⏎ ~` is one command.
  const segments = command.replace(/(\s)\\\r?\n/g, '$1 ').split(/&&|\|\||;|\||[\n\r]/).map((p) => p.trim()).filter(Boolean);
  const parts = segments.length ? segments : [command];
  const tracker = new FolderTracker();
  const grades = parts.map((p) => tracker.step(p, rawScan ? p : codeSkeleton(p), (from) => classifyShellSegment(p, rawScan, depth, from, folder, command)));
  // The split above does not know quotes or heredocs: it cuts `-c "select 1;
  // drop table x"` in half and severs a heredoc body from its client. So the
  // database clients are read once more on the whole command.
  const clients = databaseClients(command, depth);
  const sources = [...clients.flat(), ...databaseHeredocSource(command)];
  if (sources.length > 0) {
    const act = databaseActClassification(sources, depth);
    const inPlainSight = parts.filter((p) => isDatabaseSegment(p) && !INDIRECT_CLIENT_RE.test(p)).length;
    // In front, so that on a tie the part that ranked first before still names the command.
    grades.unshift(clients.length > inPlainSight ? { ...act, flags: [...act.flags, 'indirect_client'] } : act);
  }
  return foldGrades(grades);
}

// ── http ───────────────────────────────────────────────────────────────────

const HTTP_METHOD_BASE: Record<string, number> = {
  GET: 10, HEAD: 10, OPTIONS: 10, POST: 45, PUT: 45, PATCH: 45, DELETE: 65,
};

// Payment / cloud-admin / package-registry hosts warrant a bump.
const SENSITIVE_HOST_RE = /(^|\.)(stripe\.com|paypal\.com|braintreegateway\.com|amazonaws\.com|googleapis\.com|azure\.com|windows\.net|cloudflare\.com|digitalocean\.com|vercel\.com|netlify\.com|npmjs\.(com|org)|pypi\.org|rubygems\.org)$/i;
const LOCAL_HOST_RE = /^(localhost|127\.|0\.0\.0\.0|::1|\[::1\])/i;

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    const m = url.match(/^[a-z]+:\/\/([^/:?#]+)/i) || url.match(/^([^/:?#]+)/);
    return m && m[1] ? m[1].toLowerCase() : '';
  }
}

function classifyHttp(act: ActInput): EvidenceClassification {
  const grade = classifyHttpRequest(act);
  const { method, url, body_excerpt: body } = act.request ?? {};
  const loss = findHttpLoss(typeof method === 'string' ? method : 'GET', typeof url === 'string' ? url : '', typeof body === 'string' ? body : '');
  return loss ? withLosses(grade, [loss]) : grade;
}

function classifyHttpRequest(act: ActInput): EvidenceClassification {
  const req = act.request ?? {};
  const method = (typeof req.method === 'string' ? req.method : 'GET').toUpperCase();
  const url = typeof req.url === 'string' ? req.url : '';
  const base = HTTP_METHOD_BASE[method] ?? 45;
  const modifiers: EvidenceModifier[] = [];
  const flags: string[] = [];
  const host = hostOf(url);
  if (host && SENSITIVE_HOST_RE.test(host)) {
    modifiers.push({ reason: `sensitive host ${host}`, delta: 20 });
    flags.push('sensitive_host');
  } else if (host && LOCAL_HOST_RE.test(host)) {
    modifiers.push({ reason: 'localhost target', delta: -10 });
  }
  const isRead = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  // A write to a purchase endpoint is real money (a GET to the same path is a
  // lookup and keeps the api grade).
  const spend = isRead ? null : spendUrlHit(url);
  if (spend) {
    modifiers.push({ reason: `real-money spend: ${spend}`, delta: 0 });
    flags.push('spend');
    return { derived_action_type: 'spend', base_risk: 75, modifiers, reversible_hint: false, flags };
  }
  return {
    derived_action_type: 'api',
    base_risk: base,
    modifiers,
    reversible_hint: isRead ? true : null,
    flags,
  };
}

// ── sql ────────────────────────────────────────────────────────────────────

const EMBEDDED_WRITE_RE = /\b(?:delete\s+from|insert\s+into|merge\s+into|update\s+(?:only\s+)?[\w."]+\s+(?:(?:as\s+)?\w+\s+)?set)\b/g;
const BLOCK_WRITE_RE = /\b(?:drop|truncate|alter|create)\s|\bdelete\s+from\b|\bupdate\s+\S+\s+set\b/gi;

// How much of an embedded statement is read. A WHERE further away than this
// counts as missing, which only raises the grade.
const EMBEDDED_SPAN = 4000;

/** The embedded statement at this position: up to its `;`, or to the
 *  parenthesis that closes the level it starts on. */
function embeddedStatement(code: string, start: number): string {
  const span = code.slice(start, start + EMBEDDED_SPAN);
  let depth = 0;
  for (let i = 0; i < span.length; i++) {
    if (span[i] === ';') return span.slice(0, i);
    if (span[i] === '(') depth++;
    else if (span[i] === ')' && --depth < 0) return span.slice(0, i);
  }
  return span;
}

/** SQL is graded by its worst statement: a client runs all of them. */
function classifySql(act: ActInput): EvidenceClassification {
  return gradeSql(typeof act.statement === 'string' ? act.statement : '', 0);
}

function gradeSql(sql: string, depth: number): EvidenceClassification {
  const grades = readSqlStatements(sql).flatMap((s) => statementGrades(s, depth));
  return grades.length > 0 ? foldParts(grades) : gradeSqlStatement('');
}

/** The grades of a statement and of the statements inside it. */
function statementGrades({ code, bodies }: SqlStatement, depth: number): EvidenceClassification[] {
  // Statements the server never sees: a file that a psql meta-command reads, the
  // result of a query (`\\gexec`), or text that the shell or a psql variable
  // fills in (`-c "$(cat drop.sql)"`).
  if (/^\\(?:i|ir|include|include_relative|gexec)\b|^[$`:]/.test(code)) return [UNSEEN_SQL, gradeSqlStatement('')];
  // A program, on this machine or on the database server.
  if (/^\\(?:!|(?:o|g|out)\s*\|)|^\\?copy\b.*\b(?:to|from)\s+program\b/s.test(code)) {
    const program = code.startsWith('\\!') && depth < MAX_NESTING ? classifyShellCommand(code.slice(2), depth + 1) : UNSEEN_SQL;
    return [{ ...program, flags: [...new Set([...program.flags, 'shell_escape'])] }, gradeSqlStatement('')];
  }
  // EXPLAIN ANALYZE runs the statement it explains.
  const explain = /^explain\s*(\([^)]*\)|(?:(?:analy[sz]e|verbose)\s+)*)\s*/.exec(code);
  if (explain && /analy[sz]e/.test(explain[1] ?? '')) return statementGrades({ code: code.slice(explain[0].length), bodies }, depth);
  const parts = [code];
  // `with gone as (delete from users returning *) select …` writes.
  if (/^(?:with|\\?copy|prepare)\b/.test(code)) {
    for (const m of code.matchAll(EMBEDDED_WRITE_RE)) parts.push(embeddedStatement(code, m.index));
  }
  // The code of a DO block is a string.
  if (/^do\b/.test(code)) {
    for (const body of bodies) {
      for (const m of body.matchAll(BLOCK_WRITE_RE)) parts.push(embeddedStatement(body, m.index).toLowerCase());
    }
  }
  return parts.map(gradeSqlStatement);
}

// A statement that drops or empties tables, and what it names.
const DROP_OR_EMPTY_RE = /^(?:drop\s+(?:table|database|schema)|truncate(?:\s+table)?)\s+(?:if\s+exists\s+)?(?:only\s+)?/;
// `tmp_import`, `app_test`: the name says that nobody keeps what is in it.
const THROWAWAY_NAME_RE = /^(?:[\w$]+\.)?(?:(?:tmp|temp|test|scratch)_[\w$]+|[\w$]+_(?:tmp|temp|test|scratch))(?:\s+(?:cascade|restrict|restart\s+identity))*$/;

/** Does this statement drop or empty something a person may want back? One
 *  ordinary name in a list is enough, and so is a name the text hides. */
function destroysKeptData(s: string): boolean {
  const head = DROP_OR_EMPTY_RE.exec(s);
  return head !== null && !s.slice(head[0].length).split(',').every((name) => THROWAWAY_NAME_RE.test(name.trim()));
}

/** Grades one statement, already lower case and without comments. */
function gradeSqlStatement(s: string): EvidenceClassification {
  const modifiers: EvidenceModifier[] = [];
  const flags: string[] = [];
  let base = 35;
  let action = 'apply';
  let reversible: boolean | null = null;

  if (/^select\b/.test(s)) {
    base = 10; action = 'review'; reversible = true;
  } else if (/^insert\b/.test(s)) {
    base = 35; action = 'apply';
  } else if (/^update\b/.test(s)) {
    base = 45; action = 'apply';
  } else if (/^delete\b|^merge\b.*\bthen\s+delete\b/s.test(s)) {
    base = 60; action = 'security'; reversible = false;
  } else if (/^(drop|truncate|alter|create)\b/.test(s)) {
    base = 75; action = 'migrate'; reversible = false; flags.push('ddl');
    if (destroysKeptData(s)) flags.push('db_destroy');
  }

  if (/^(update|delete)\b/.test(s) && !/\bwhere\b/.test(s)) {
    modifiers.push({ reason: 'UPDATE/DELETE without WHERE', delta: 20 });
    flags.push('whereless');
  }

  return {
    derived_action_type: action, base_risk: base, modifiers, reversible_hint: reversible, flags,
    // Dropping or deleting is also a change, for rules that name only `apply`.
    ...(reversible === false ? { parts: [{ action_type: action, base_risk: base }, { action_type: 'apply', base_risk: 35, implied: true }] } : {}),
  };
}

// ── file ───────────────────────────────────────────────────────────────────

function classifyFile(act: ActInput): EvidenceClassification {
  const f = act.file ?? {};
  const path = typeof f.path === 'string' ? f.path : '';
  const modifiers: EvidenceModifier[] = [];
  const flags: string[] = [];
  if (SENSITIVE_PATH_RE.test(path)) {
    modifiers.push({ reason: `sensitive path ${path}`, delta: 20 });
    flags.push('sensitive_path');
  }
  if (CI_CONFIG_RE.test(path)) {
    modifiers.push({ reason: 'CI / deploy config write', delta: 15 });
    flags.push('ci_config');
  }
  return { derived_action_type: 'apply', base_risk: 35, modifiers, reversible_hint: null, flags };
}

// ── losses that the patterns above do not name (data-loss.ts) ───────────────

/** Adds what the act would take away for good. Only ever raises a grade. */
function withLosses(grade: EvidenceClassification, losses: DataLoss[]): EvidenceClassification {
  const added = losses.filter((loss) => !grade.flags.includes(loss.flag));
  const worst = added.reduce<DataLoss | null>((a, b) => (a && a.base >= b.base ? a : b), null);
  if (!worst) return grade;
  const unnamed = grade.derived_action_type === 'other' || grade.derived_action_type === 'review';
  const action = unnamed || grade.base_risk < worst.base ? worst.action : grade.derived_action_type;
  const parts = new Map(evidenceParts(grade).map((part) => [part.action_type, part]));
  for (const { action: type, base } of added) {
    parts.set(type, { action_type: type, base_risk: Math.max(base, parts.get(type)?.base_risk ?? 0) });
  }
  return {
    derived_action_type: action,
    base_risk: Math.max(grade.base_risk, worst.base),
    modifiers: [...grade.modifiers, ...added.map(({ reason, delta }) => ({ reason, delta }))],
    reversible_hint: false,
    flags: [...new Set([...grade.flags, ...added.map(({ flag }) => flag)])],
    ...(parts.size > 1 ? { parts: [...parts.values()] } : {}),
  };
}

/** A flag that says something is gone afterwards, or paid. */
const PACKAGE_SCRIPT_FLAGS = new Set(['protected_target', 'project_root', 'db_destroy', 'whereless', 'infra_destroy', 'bulk_delete', 'spend']);

function shellLosses(command: string, act: ActInput): DataLoss[] {
  const { losses, sql } = findDataLosses(command, act.database_host);
  // SQL that a program on the command line sends: `node -e "…query('DROP TABLE users')"`.
  for (const text of sql) {
    const { flags } = gradeSql(text, 0);
    if (flags.includes('db_destroy') || flags.includes('whereless')) {
      losses.push({ flag: 'db_destroy', reason: 'a program on the command line drops or empties tables', action: 'migrate', base: 75, delta: 10 });
      break;
    }
  }
  return losses;
}

function classifyShellAct(command: string, act: ActInput, folder: string | undefined): EvidenceClassification {
  const script = act.script && typeof act.script === 'object' ? act.script : undefined;
  const grade = withLosses(classifyShell(command, script, folder), shellLosses(command, act));
  const packaged = typeof act.package_script === 'string' ? act.package_script.trim() : '';
  if (!packaged) return grade;
  // `npm run clean` deletes `dist` all day long. What its text says counts only
  // when something would be lost for good.
  const inner = withLosses(classifyShell(packaged, undefined, folder), shellLosses(packaged, act));
  return inner.flags.some((flag) => PACKAGE_SCRIPT_FLAGS.has(flag)) ? foldParts([grade, inner]) : grade;
}

/**
 * Classify a caller-attached act, or return null when there is no gradeable
 * evidence (absent / malformed / empty payload). Never throws. `folder` is where a
 * shell act ran, in the caller's words: it can add a whole-project match, never take one away.
 */
export function classifyAct(act: unknown, folder?: unknown): EvidenceClassification | null {
  if (!act || typeof act !== 'object' || Array.isArray(act)) return null;
  const a = act as ActInput;
  switch (a.kind) {
    case 'shell':
      return typeof a.command === 'string' && a.command.trim()
        ? classifyShellAct(a.command, a, projectFolder(folder))
        : null;
    case 'http':
      return a.request && typeof a.request === 'object' && typeof a.request.url === 'string' && a.request.url
        ? classifyHttp(a)
        : null;
    case 'sql':
      return typeof a.statement === 'string' && a.statement.trim() ? classifySql(a) : null;
    case 'file':
      return a.file && typeof a.file === 'object' && typeof a.file.path === 'string' && a.file.path
        ? classifyFile(a)
        : null;
    default:
      return null;
  }
}
