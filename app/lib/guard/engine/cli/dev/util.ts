/**
 * Shared helpers for the dev readers (git, forges, containers, package and
 * system tools). Pure and synchronous. Nothing here throws.
 */
import type { CliReader, Effect, EffectKind, Harm, PathClass, TargetEnv } from '../../types';
import type { RuleId } from './rules';

export interface FxExtra {
  target?: string;
  pathClass?: PathClass;
  env?: TargetEnv;
  mass?: boolean;
  tool?: string;
  /** Defaults to true. */
  sure?: boolean;
}

/** Build one effect. Every rule id must exist in rules.ts (checked by the compiler). */
export function fx(kind: EffectKind, harm: Harm, rule: RuleId, extra: FxExtra = {}): Effect {
  const e: Effect = { kind, harm, rule, sure: extra.sure !== false };
  if (extra.target !== undefined) e.target = extra.target;
  if (extra.pathClass !== undefined) e.pathClass = extra.pathClass;
  if (extra.env !== undefined) e.env = extra.env;
  if (extra.mass !== undefined) e.mass = extra.mass;
  if (extra.tool !== undefined) e.tool = extra.tool;
  return e;
}

/** Tool name from argv[0]: path and Windows extension removed, lower cased. */
export function toolName(arg0: string | undefined): string {
  if (!arg0) return '';
  const base = arg0.replace(/\\/g, '/').split('/').pop() ?? '';
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '');
}

/** True when part of the word is only known at run time. */
export function isDynamic(s: string): boolean {
  return /\$[\w{(]|`/.test(s);
}

/** Resolve the one substitution that is literal by construction: $(echo X) and `echo X`. */
export function staticWord(s: string): string {
  const m = /^\$\(\s{0,99}echo\s{1,99}([^$`|;&()<>]+?)\s{0,99}\)$/.exec(s) ?? /^`\s{0,99}echo\s{1,99}([^$`|;&()<>]+?)\s{0,99}`$/.exec(s);
  if (m && m[1] !== undefined) return m[1].replace(/^['"]|['"]$/g, '');
  return s;
}

export interface Args {
  /** Flag name ("--force", "-f") to its values. A flag with no value holds ['']. */
  flags: Map<string, string[]>;
  /** Positional words, in order. Words after "--" are included. */
  pos: string[];
  /** Positional words that came after "--". */
  afterDD: string[];
  hasDD: boolean;
}

export interface ArgSpec {
  /** Long or short flags that consume the next word ("--repo", "-o"). */
  value?: ReadonlySet<string>;
  /** Stop reading flags at the first positional word (everything after it is positional). */
  stopAtPositional?: boolean;
  /** Number of positional words to accept before stopAtPositional applies. Default 0. */
  positionalsBeforeStop?: number;
  /** Treat single dash long flags ("-auto-approve") as one flag instead of a cluster. */
  singleDashLong?: boolean;
}

function addFlag(flags: Map<string, string[]>, name: string, value: string): void {
  const cur = flags.get(name);
  if (cur) cur.push(value);
  else flags.set(name, [value]);
}

/** Generic flag reader. Short clusters ("-rf") are split into one flag per letter. */
export function parseArgs(args: readonly string[], spec: ArgSpec = {}): Args {
  const flags = new Map<string, string[]>();
  const pos: string[] = [];
  const afterDD: string[] = [];
  const value = spec.value ?? new Set<string>();
  let hasDD = false;
  let i = 0;
  const stopAfter = spec.positionalsBeforeStop ?? 0;
  while (i < args.length) {
    const a = args[i] ?? '';
    i += 1;
    if (hasDD) {
      pos.push(a);
      afterDD.push(a);
      continue;
    }
    if (a === '--') {
      hasDD = true;
      continue;
    }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        addFlag(flags, a.slice(0, eq), a.slice(eq + 1));
      } else if (value.has(a) && i < args.length) {
        addFlag(flags, a, args[i] ?? '');
        i += 1;
      } else {
        addFlag(flags, a, '');
      }
      continue;
    }
    if (a.startsWith('-') && a.length > 1 && !/^-\d+(\.\d+)?$/.test(a)) {
      if (spec.singleDashLong || value.has(a)) {
        const eq = a.indexOf('=');
        if (eq > 0) addFlag(flags, a.slice(0, eq), a.slice(eq + 1));
        else if (value.has(a) && i < args.length) {
          addFlag(flags, a, args[i] ?? '');
          i += 1;
        } else addFlag(flags, a, '');
        continue;
      }
      for (let k = 1; k < a.length; k += 1) {
        const f = `-${a[k] ?? ''}`;
        if (value.has(f)) {
          const rest = a.slice(k + 1).replace(/^=/, '');
          if (rest) addFlag(flags, f, rest);
          else if (i < args.length) {
            addFlag(flags, f, args[i] ?? '');
            i += 1;
          } else addFlag(flags, f, '');
          break;
        }
        addFlag(flags, f, '');
      }
      continue;
    }
    pos.push(a);
    if (spec.stopAtPositional && pos.length > stopAfter) {
      while (i < args.length) {
        pos.push(args[i] ?? '');
        i += 1;
      }
    }
  }
  return { flags, pos, afterDD, hasDD };
}

export function has(a: Args, ...names: string[]): boolean {
  return names.some((n) => a.flags.has(n));
}

/** Last value given for any of the flags, or undefined. */
export function val(a: Args, ...names: string[]): string | undefined {
  let out: string | undefined;
  for (const n of names) {
    const v = a.flags.get(n);
    if (v && v.length) out = v[v.length - 1];
  }
  return out;
}

export function vals(a: Args, ...names: string[]): string[] {
  const out: string[] = [];
  for (const n of names) out.push(...(a.flags.get(n) ?? []));
  return out;
}

/** True when a boolean flag is on ("--x", "--x=true"), false for "--x=false". */
export function flagOn(a: Args, ...names: string[]): boolean {
  for (const n of names) {
    const v = a.flags.get(n);
    if (!v) continue;
    const last = (v[v.length - 1] ?? '').toLowerCase();
    if (last !== 'false' && last !== '0' && last !== 'no') return true;
  }
  return false;
}

/**
 * Split text into words the way a shell would for a plain command: quotes and
 * backslashes only. Returns null when the text holds anything a plain split
 * cannot read (pipes, lists, substitutions, redirects).
 */
export function splitWords(text: string): string[] | null {
  const out: string[] = [];
  let cur = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] ?? '';
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && i + 1 < text.length) {
        i += 1;
        cur += text[i] ?? '';
      } else if (c === '$' || c === '`') return null;
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
      continue;
    }
    if (c === '\\' && i + 1 < text.length) {
      i += 1;
      cur += text[i] ?? '';
      inWord = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (inWord || cur) out.push(cur);
      cur = '';
      inWord = false;
      continue;
    }
    if (';|&$`()<>'.includes(c)) return null;
    cur += c;
    inWord = true;
  }
  if (quote) return null;
  if (inWord || cur) out.push(cur);
  return out;
}

/** Join argv back into text another reader can parse. */
export function joinWords(words: readonly string[]): string {
  return words
    .map((w) => (w === '' || /[\s'"\\$`;|&()<>*?#~]/.test(w) ? `'${w.replace(/'/g, `'\\''`)}'` : w))
    .join(' ');
}

const TRUNK = /^(main|mainline|master|trunk|production|prod|release|releases?[/\-_].+)$/i;

/** Words that name a release line on their own: "stable", "latest", "lts". */
const LINE_WORD = /^(stable|latest|lts|release|releases|production|prod|mainline|main|master|trunk)$/;
/** Words that only name a line together with a version: "rel-1.2", "branch-3.3", "support/2.x". */
const LINE_PREFIX = /^(rel|maint|maintenance|support|branch|version|series|v)$/;
const LINE_FILLER = /^(current|previous|next|old|eol|line|channel|candidate|rc\d*|x|\d+x?|v\d+x?)$/;
/** "release-notes-typo" is work about a release, not a release line. */
const ABOUT_RELEASE = /^releases?[-_](notes?|scripts?|docs?|workflows?|process|pipeline|automation|ci|checklist|tooling|tools?|page|readme|please|fix|tests?|email|blog|post|dates?)([-_.].*)?$/i;

/**
 * A release line under any of its usual names: stable, latest, lts, v3, v3.x,
 * 3.2, 3.2.x, 3.2-stable, stable-3.2, 6-1-stable, REL_15_STABLE, branch-3.3,
 * support/2.x, maint-1.8, stable/queens, latest-release. A name that starts
 * with a work prefix (fix/, spike/, feat/) is a feature branch whatever follows.
 */
function isReleaseLine(name: string): boolean {
  const n = name.toLowerCase();
  if (/^v?\d+(\.(\d+|x|\*))+$/.test(n) || /^v\d+(\.x)?$/.test(n)) return true;
  if (/^(stable|lts|latest|maint|maintenance)\/[^/]+$/.test(n)) return true;
  const parts = n.split(/[-_./]+/).filter(Boolean);
  if (parts.length === 0 || parts.length > 6) return false;
  const line = parts.some((p) => LINE_WORD.test(p));
  const prefix = parts.some((p) => LINE_PREFIX.test(p));
  const version = parts.some((p) => /^v?\d+x?$/.test(p));
  if (!parts.every((p) => LINE_WORD.test(p) || LINE_PREFIX.test(p) || LINE_FILLER.test(p))) return false;
  return line || (prefix && version);
}

/** Strip ref prefixes: refs/heads/x, heads/x, refs/remotes/origin/x, origin/x stays as is. */
export function branchName(ref: string): string {
  return ref.replace(/^\+/, '').replace(/^refs\/heads\//, '').replace(/^heads\//, '');
}

/** main, master, trunk, production, prod, release, release/*, release-*, releases/*. */
export function isTrunkBranch(ref: string): boolean {
  const n = branchName(ref.trim());
  return TRUNK.test(n) && !ABOUT_RELEASE.test(n);
}

/** A branch others build on: the trunk names above, and every release line (stable, lts, v3.x, 3.2-stable). */
export function isProtectedBranch(ref: string): boolean {
  return isTrunkBranch(ref) || isReleaseLine(branchName(ref.trim()));
}

/** A whole-tree pathspec: ".", "./", "*", ":/", "..", "./*", "$PWD", "$(pwd)". */
export function isWholeTree(p: string): boolean {
  const s = p.trim().replace(/^['"]|['"]$/g, '');
  return (
    /^(\.{1,2}\/?|\.\/\*|\*|\*\*|\*\*\/\*|:\/|:\/\*|:\(top\)|:\(top\)\.|\.\/\.|\/)$/.test(s) ||
    /^(\$PWD|\$\{PWD\}|\$\(pwd\)|`pwd`|\$\(git rev-parse --show-toplevel\))\/?\*?$/.test(s)
  );
}

const SYSTEM_TOP = new Set([
  'etc', 'usr', 'var', 'bin', 'sbin', 'lib', 'lib32', 'lib64', 'boot', 'proc', 'sys', 'srv', 'opt', 'run', 'mnt',
  'media', 'home', 'users', 'system', 'library', 'applications', 'private', 'volumes', 'snap', 'nix', 'windows',
  'program files', 'program files (x86)', 'programdata',
]);

const SECRET_NAME =
  /^(\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.docker|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.pgpass|\.env(\..*)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials(\.json)?|.*\.(pem|key|p12|pfx|keystore))$/i;
const SECRET_EXAMPLE = /^\.env\.(example|sample|template|dist|defaults)$/i;
const STARTUP_NAME =
  /^(\.bashrc|\.bash_profile|\.bash_login|\.bash_logout|\.profile|\.zshrc|\.zprofile|\.zshenv|\.zlogin|\.cshrc|\.tcshrc|\.kshrc|config\.fish|authorized_keys|authorized_keys2|sudoers|crontab|rc\.local|.*profile\.ps1)$/i;

/**
 * Where a path points, from text alone. A small copy of the idea the core
 * reader has in full: the dev readers need it for container mounts, key files
 * and in-place edits only.
 */
export function classifyPath(input: string): PathClass {
  let p = input.trim().replace(/^['"]|['"]$/g, '');
  if (!p) return 'unknown';
  p = p.replace(/\\/g, '/');
  // Unix view of Windows drives: /c/Users, /mnt/c/Users, C:/Users.
  p = p.replace(/^\/mnt\/([a-z])(\/|$)/i, '$1:/').replace(/^\/([a-z])\/(?=users|windows|program)/i, '$1:/');
  p = p.replace(/^(\$HOME|\$\{HOME(:[^}]*)?\}|%USERPROFILE%|\$env:USERPROFILE|\$\(echo ~\))(?=\/|$)/i, '~');
  p = p.replace(/^(\$PWD|\$\{PWD\}|\$\(pwd\)|`pwd`|%cd%|\$\(git rev-parse --show-toplevel\))(?=\/|$)/i, '.');
  p = p.replace(/^(\$TMPDIR|\$\{TMPDIR(:[^}]*)?\}|%TEMP%|%TMP%|\$env:TEMP)(?=\/|$)/i, '/tmp');
  const base = p.replace(/(?<!\/)\/+$/, '').split('/').pop() ?? '';
  if (/^\/dev\/(?!null$|stdin$|stdout$|stderr$|zero$|urandom$|random$|tty$|fd\/)/.test(p)) return 'device';
  if (SECRET_EXAMPLE.test(base)) return 'secret_example';
  if (/(^|\/)\.claude\/(settings(\.local)?\.json|hooks(\/|$))/.test(p) || /(^|\/)\.dashclaw(\/|$)/.test(p)) {
    return 'guard_config';
  }
  if (STARTUP_NAME.test(base) || /^\/etc\/(cron|sudoers|profile|rc|systemd|init)/.test(p)) return 'startup_file';
  if (/(^|\/)\.git(\/|$)/.test(p)) return 'git_dir';
  if (SECRET_NAME.test(base) || /(^|\/)(\.ssh|\.aws|\.gnupg|\.kube)\//.test(p)) return 'secret';
  if (isDynamic(p)) return 'unknown';
  const parts = p.split('/').filter((s) => s !== '' && s !== '.');
  const absolute = p.startsWith('/') || /^[a-z]:/i.test(p);
  if (p.startsWith('~')) {
    if (parts.length <= 1) return 'home';
    if (parts[1] === '.cache' || parts[1] === 'tmp') return 'regenerable';
    return parts.length === 2 ? 'home_child' : 'outside';
  }
  if (absolute) {
    const segs = /^[a-z]:/i.test(p) ? parts.slice(1) : parts;
    if (segs.length === 0) return 'root';
    const top = (segs[0] ?? '').toLowerCase();
    if (top === 'tmp' || (top === 'var' && segs[1] === 'tmp') || (top === 'private' && segs[1] === 'tmp')) {
      return 'temp';
    }
    if (top === 'home' || top === 'users') {
      if (segs.length === 1) return 'system';
      if (segs.length === 2) return 'home';
      if (segs.length === 3) return 'home_child';
      return 'outside';
    }
    if (top === 'root') return segs.length === 1 ? 'home' : segs.length === 2 ? 'home_child' : 'outside';
    if (SYSTEM_TOP.has(top)) return 'system';
    return 'outside';
  }
  if (parts[0] === '..') return 'parent';
  if (parts.length === 0) return 'workdir';
  if (/^(node_modules|dist|build|\.next|out|target|coverage|__pycache__|\.pytest_cache|\.cache|\.turbo|venv|\.venv|tmp)$/.test(parts[0] ?? '')) {
    return 'regenerable';
  }
  return 'project_child';
}

/** Words that plainly destroy something when they are the verb of an unknown subcommand. */
export function destructiveVerb(word: string): boolean {
  return /^(delete|del|destroy|remove|rm|drop|purge|wipe|erase|nuke|obliterate|reset|kill|clear|flush|truncate|format|uninstall|unpublish|terminate|zap|shred)([-_:.]|$)/i.test(
    word,
  );
}

/** The rest of the name says the script works on data about a release: release-dates, deploy-status, publish_keys. */
const ABOUT_PUBLISHING =
  /(deploy|release|publish|ship|promote|rollout)(ment|ments|s|d|ed|ing)?[-_:.]?(notes?|dates?|calendar|schedule|versions?|keys?|checks?|checklist|logs?|status|info|list|history|preview|plan|urls?|config|tests?|spec|lint|validate|validation|verify|diff|changelog|size|sizes|report|summary|utils?|helpers?|lib|names?|readiness|audit|stats|metrics|monitor|templates?|types|schema|age|count|table|matrix|graph|page|titles?|authors?|hash|checksum|sums?)(?![a-z])/;
/** The name starts with a word that only looks: check-release, list_deploys, parse-publish-log. */
const LOOKS_AT_PUBLISHING =
  /(^|[-_:./])(check|verify|validate|test|lint|list|show|print|get|preview|plan|compare|diff|count|parse|read|find|search|audit|monitor|watch|simulate|mock|fake|summari[sz]e|report|status)[-_:.]([a-z0-9]+[-_:.])*(deploy|release|publish|ship|promote|rollout)/;
const ONLY_LOOKS = /^(--?(dry[-_]?run|check|checks|preview|plan|list|status|validate|verify|diff|print|notes|version|show|help|json|what-?if|no-publish|skip-publish|local)(=(true|1|yes))?|-n|check|status|notes|preview|validate|verify|versions?|keys|list|dates|diff)$/i;

/**
 * Harm carried by the NAME of a project script or build target, when the body
 * was not read. "deploy" and "release" publish; "db:reset" and "nuke" destroy.
 */
export function scriptNameEffect(name: string, tool: string, args: readonly string[] = []): Effect | null {
  const n = name.toLowerCase();
  if (/dry[-_:]?run|[-_:.](check|preview|plan|notes|dry|diff|status|list|test|lint|build)$/.test(n)) return null;
  // `test:db:reset`, `check-no-drop-table.js`: the name opens with a look or a test
  if (/^(check|verify|validate|tests?|testing|e2e|lint|list|show|print|preview|plan|compare|diff|count|simulate|mock|assert|ensure|detect|find|audit)[-_:.]/.test(n.replace(/^.*[\\/]/, '')) || /[-_:](test|tests|e2e)[-_:]/.test(n)) return null;
  if (
    /(^|[-_:./])(db|database|data|pg|postgres|mysql|mongo|redis|schema|prisma|migrate|migration|migrations)[-_:.]?(reset|drop|wipe|nuke|destroy|purge|flush|fresh|clean|truncate|clear)(?![a-z])/.test(n) ||
    /(^|[-_:./])(reset|drop|wipe|nuke|destroy|purge|flush|truncate)[-_:.]?(db|database|data|schema|tables?)(?![a-z])/.test(n)
  ) {
    return fx('db_destroy', 'stop', 'script.name.db_destroy', { target: name, tool, sure: false, env: 'unknown' });
  }
  if (/(^|[-_:./])(nuke|wipe|destroy|obliterate|teardown|tear-down)(?![a-z])/.test(n)) {
    return fx('exec_opaque', 'stop', 'script.name.destroy', { target: name, tool, sure: false });
  }
  if (/(^|[-_:./])(deploy|release|publish|ship|promote|rollout)(?![a-z])/.test(n)) {
    if (ABOUT_PUBLISHING.test(n) || LOOKS_AT_PUBLISHING.test(n) || args.some((a) => ONLY_LOOKS.test(a))) return null;
    return fx('publish', 'gray', 'script.name.publish', { target: name, tool, sure: false });
  }
  return null;
}

/**
 * `<tool> [group] unpublish <name>` takes a published version away from everyone
 * who installs it, whatever the tool is called. Null when that is not the verb.
 */
export function unpublishEffect(tool: string, words: readonly string[]): Effect[] | null {
  const pos = words.filter((w) => !w.startsWith('-'));
  const at = pos.slice(0, 3).findIndex((w) => /^(unpublish|un-publish|depublish)$/i.test(w));
  if (at < 0 || words.some((w) => /^(--help|--dry-run|--dryrun)$/.test(w))) return null;
  // `run unpublish` and `eslint unpublish` name a script or a file, not the verb.
  if (at > 0 && /^(run|run-script|exec|test|search|grep|show|help|info)$/i.test(pos[at - 1] ?? '')) return null;
  if (NOT_PUBLISHERS.test(tool)) return null;
  return [fx('cloud_destroy', 'stop', 'pkg.unpublish', { tool, target: pos[at + 1] })];
}
const NOT_PUBLISHERS = /^(rg|ripgrep|grep|egrep|fgrep|ag|ack|ugrep|git-grep|which|whereis|type|man|look|tldr|cat|bat|less|more|head|tail|ls|tree|echo|printf|basename|dirname|vitest|jest|mocha|ava|pytest|eslint|prettier|tsc|wc|stat|file|diff)$/;

/** Wrap a reader so that no input can make it throw. */
export function safe(tool: string, reader: CliReader): CliReader {
  return (argv, raw) => {
    try {
      if (!Array.isArray(argv) || argv.length === 0) return null;
      const clean = argv.map((a) => (typeof a === 'string' ? a : String(a ?? '')));
      return reader(clean, typeof raw === 'string' ? raw : '');
    } catch {
      return [fx('exec_opaque', 'gray', 'dev.unread', { tool, sure: false })];
    }
  };
}

/** The effect for a subcommand the reader does not know. */
export function unknownSub(tool: string, verb: string | undefined): Effect[] {
  if (verb && destructiveVerb(verb)) {
    return [fx('exec_opaque', 'stop', 'dev.unknown.destructive', { tool, target: verb, sure: false })];
  }
  return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
}

/** Strongest harm in a list. */
export function worst(effects: readonly Effect[]): Harm {
  let h: Harm = 'none';
  for (const e of effects) {
    if (e.harm === 'stop') return 'stop';
    if (e.harm === 'gray') h = 'gray';
  }
  return h;
}
