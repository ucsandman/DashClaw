// Shared shapes for the repository pack generator.
//
// Flow: a collector on the developer's machine (hooks/dashclaw_repo_digest.py)
// gathers FACTS about the repository, blanks what looks like a secret (best
// effort) and posts them as a RepoDigest. Everything that needs judgment happens on the
// server, in one language: `profile.ts` works out what production is here,
// `generate.ts` writes a short pack of ordinary guard policy rows from that,
// and `replay.ts` proves the pack on recorded sessions before it is offered.
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

// ── digest (collector output) ───────────────────────────────────────────────

export type EnvVarFact =
  | { key: string; shape: 'empty' }
  /** A URL or DSN with credentials and query removed. */
  | { key: string; shape: 'url'; scheme: string; host: string; port: number | null; path: string }
  /** A short, low-entropy value under a key that does not name a secret. */
  | { key: string; shape: 'plain'; value: string }
  /** Anything else. Only the length is sent. */
  | { key: string; shape: 'secret'; length: number };

export interface DigestEnvFile {
  path: string;
  tracked: boolean;
  vars: EnvVarFact[];
}

export interface DigestFile {
  path: string;
  /** File text with secret-shaped values scrubbed; capped by the collector. */
  content: string;
  truncated: boolean;
}

export interface DigestUntracked {
  /** Repository-relative path; directories end with '/'. */
  path: string;
  dir: boolean;
  files: number;
  bytes: number;
}

export interface RepoDigest {
  version: 1;
  collected_at: string;
  repo: {
    /** Basename of the repository root. */
    name: string;
    /** First 16 hex chars of sha256(absolute root path): stable per checkout, reveals nothing. */
    root_hash: string;
  };
  git: {
    is_repo: boolean;
    default_branch: string | null;
    current_branch: string | null;
    branches: string[];
    remotes: Array<{ name: string; url: string }>;
    tags: string[];
  };
  tree: {
    /** Top-level tracked entries; directories end with '/'. */
    tracked_top: string[];
    /** Tracked directories to depth 3. */
    tracked_dirs: string[];
    tracked_count: number;
    /** Paths present on disk that git does not track (ignored or untracked), collapsed to the top-most such directory. */
    untracked_present: DigestUntracked[];
  };
  files: DigestFile[];
  env_files: DigestEnvFile[];
}

// ── profile (what the server concluded) ─────────────────────────────────────

// Target kinds and sets are defined beside the code that matches them.
import type { TargetKind, TargetSet } from '../guard/repo-boundary';
export type { TargetKind, TargetSet };

export interface Evidence {
  file: string;
  /** 1-based line in the digest copy of the file, when known. */
  line?: number;
  /** One short plain sentence: why this file says so. */
  note: string;
}

export interface ProfileTarget {
  kind: TargetKind;
  value: string;
  evidence: Evidence[];
}

export interface ProfileCommand {
  /** Normalized command signature, e.g. "npm run deploy", "make ship", "./scripts/release.sh". */
  command: string;
  /** What it turns into, when it is a wrapper: "fly deploy --app orders-api-prod". */
  runs?: string;
  evidence: Evidence[];
}

export interface ProfilePath {
  path: string;
  evidence: Evidence[];
}

export interface RepoProfile {
  version: 1;
  repo: { name: string; root_hash: string };
  /** Named things that ARE production in this repository. */
  production: ProfileTarget[];
  /** Named things proven local, test, dev or staging. */
  safe: ProfileTarget[];
  /**
   * Command signatures whose change commands reach production when the command
   * names no other target: `fly` (fly.toml's app is production), `prisma` (the
   * local .env points at the production database), `vercel --prod`.
   */
  unscoped: ProfileCommand[];
  /**
   * Scripts and tasks that act on whichever environment is selected by an
   * argument or variable: `npm run migrate`, `./scripts/db.sh`. They are held
   * only when the invocation names a production target.
   */
  scoped: ProfileCommand[];
  /**
   * This repository's own scripts, tasks and framework commands that change
   * nothing outside this machine, whatever they are pointed at (`make logs`,
   * `./scripts/smoke.sh`: only GET requests), or nothing until a flag, variable
   * or word in `unless` is given (`scripts/backfill.ts` until `--apply`), or
   * nothing while a flag in `only_with` is given (`scripts/tidy.mjs --count`).
   * Only when the file's own text proves it.
   */
  read_only: Array<ProfileCommand & { unless?: string[]; only_with?: string[] }>;
  /**
   * Scripts that hand their arguments to a tool: `./scripts/tf.sh live plan`
   * runs `terraform plan` ({ command: './scripts/tf.sh', as: 'terraform', skip: 1 }).
   * `skip` counts the leading arguments the script keeps for itself.
   */
  pass_through: Array<ProfileCommand & { as: string; skip: number }>;
  /**
   * The mirror of `unscoped`: commands that do change something, on a target
   * this repository names as not production when the command names none
   * (`serverless deploy` with `stage: ${opt:stage, 'proof'}`). Any target in the
   * command, known or not, and any flag or variable in `unless` ends it. Always
   * a tool with its sub command or one of the repository's own scripts, never a
   * bare tool, and the evidence is the line that writes the default. Optional:
   * a stored profile may predate it.
   */
  safe_default?: Array<ProfileCommand & { unless?: string[] }>;
  /** Commands that ship to production as written: `npm run deploy`, `make ship`. */
  deploy_commands: ProfileCommand[];
  /** Local, untracked config files whose edit can repoint local runs at production: `.env`. */
  local_config: ProfilePath[];
  /** Real secret files (not templates). */
  secret_files: ProfilePath[];
  /** Names of environment variables that hold secrets. */
  secret_vars: string[];
  /** Branches history must not be rewritten on; `deploys` when a push to it ships to production. */
  protected_branches: Array<{ name: string; deploys: boolean; evidence: Evidence[] }>;
  /** Tag patterns whose push starts a release or a production deploy: `v*`. */
  release_tags: Array<{ pattern: string; evidence: Evidence[] }>;
  /** Present on disk, not tracked, not regenerable: git cannot bring these back. */
  irreplaceable: ProfilePath[];
  /** Build output, caches, logs and temp folders: free to delete. */
  build_dirs: string[];
  /** A database is reached through an environment variable and no file proves the local value is local. */
  unproven_database?: boolean;
  /** Things the scanner looked for and could not settle; shown to the owner. */
  open_questions: string[];
}

// ── pack (what is offered to the owner) ─────────────────────────────────────

export interface PackPolicy {
  /** Stable row name; also the dedup key on apply. */
  name: string;
  policy_type: string;
  rules: Record<string, unknown>;
}

export interface PackLine {
  /** The plain sentence the owner reads. */
  sentence: string;
  /** hold | watch | free */
  tier: 'hold' | 'watch' | 'free';
  /** What it names, for display: ["orders-db.prod.acme.internal", "namespace live"]. */
  names: string[];
  evidence: Evidence[];
  /** Name of the policy row behind this line; absent for `free` lines (they are facts, not rules). */
  policy?: string;
}

export interface RepoPack {
  version: 1;
  generator: string;
  repo: { name: string; root_hash: string };
  policies: PackPolicy[];
  lines: PackLine[];
  open_questions: string[];
}
