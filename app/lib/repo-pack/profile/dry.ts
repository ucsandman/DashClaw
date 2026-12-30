// Flags that make one of the repository's own programs look without touching:
// `--dry-run`, `--count`, `-PackageOnly`, `-WhatIf`. A flag counts only when
// the program's own text reads it. Words that say nothing else than "do not
// act" need no more than that; for `--check` or `--plan`, which some programs
// do on top of their work, the text must also show that the work is skipped.

const SURE = /^(?:dry|dry-?run|noop|no-?op|what-?if(?:-?only)?|simulate|simulation|pretend|peek|preview-only|list|list-?only|count|count-?only|check-?only|print-?only|report-?only|validate-?only|(?:package|build|pack|compile|bundle|plan|diff|test)-?only|read-?only)$/i;
const MAYBE = /^(?:check|diff|plan|preview|report|show|print|validate|verify|status|inspect|explain|estimate|audit|no-?(?:deploy|push|publish|upload|send|write|commit|apply)|skip-?(?:deploy|push|publish|upload|apply))$/i;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EXIT = /\b(?:return|exit|sys\.exit|process\.exit|abort|quit|continue|next|break)\b/i;

interface Read { flag: string; name: string }

const FLAG = String.raw`(--?[A-Za-z][\w-]*)`;

/** Switches (not options with a value) the text reads, with the names it keeps them under. */
function switches(text: string, path: string): Read[] {
  const out: Read[] = [];
  const add = (flag: string | undefined, name?: string) => {
    if (flag && flag.length < 40) out.push({ flag, name: name ?? flag.replace(/^-+/, '') });
  };
  if (/\.ps1$/i.test(path)) {
    for (const m of text.matchAll(/\[switch\]\s*\$(\w+)/gi)) add(`-${m[1]}`, m[1]);
    if (/SupportsShouldProcess/i.test(text) && /\bShouldProcess\s*\(/i.test(text)) add('-WhatIf', 'ShouldProcess');
    return out;
  }
  // `argv.includes('--list')`, `"--list" in sys.argv`, `ARGV.include?("--list")`, `[ "$1" = "--list" ]`, `--list)`
  for (const m of text.matchAll(new RegExp(String.raw`(?:includes?\??|has|in_array|Contains|indexOf)\(\s*["'\x60]${FLAG}["'\x60]`, 'g'))) add(m[1]);
  for (const m of text.matchAll(new RegExp(String.raw`["']${FLAG}["']\s+(?:not\s+)?in\s+\w`, 'g'))) add(m[1]);
  for (const m of text.matchAll(new RegExp(String.raw`(?:={1,3}|-eq)\s*["']?${FLAG}["']?(?=[\s\])]|$)`, 'gm'))) add(m[1]);
  for (const line of text.split('\n')) {
    // A case arm; one that takes the next word is an option with a value.
    const arm = /^\s*\(?((?:--?[\w-]+\s*\|\s*)*--?[A-Za-z][\w-]*)\s*\)(.*)$/.exec(line.slice(0, 300));
    if (arm && !/\bshift\s+2\b|\$\{?2\b/.test(arm[2] ?? '')) for (const f of (arm[1] ?? '').split('|')) add(f.trim(), /([A-Za-z_]\w*)=/.exec(arm[2] ?? '')?.[1] ?? f.trim().replace(/^-+/, ''));
    const js = /^\s*case\s+["'](--?[A-Za-z][\w-]*)["']\s*:/.exec(line);
    if (js) add(js[1]);
    // argparse and click
    if (/add_argument\(|(?:click|typer)\.(?:option|Option)\(/.test(line) && (/store_true|is_flag\s*=\s*True|:\s*bool\b|\bbool\s*=/.test(line))) for (const f of line.matchAll(/["'](--?[A-Za-z][\w-]*)(?:\/--[\w-]+)?["']/g)) add(f[1]);
    // typer: `dry_run: bool = False`
    const typed = /^\s*(\w+)\s*:\s*bool\s*=\s*(?:False|typer\.Option\(\s*False)/.exec(line);
    if (typed) add(`--${(typed[1] ?? '').replace(/_/g, '-')}`, typed[1]);
    // OptionParser, commander, yargs, Symfony, Laravel, Go
    if (/\.on\(|\.(?:option|addOption|boolean)\(|\bflag\.Bool|BoolVarP?\(|BoolP?\(|Option<bool>/.test(line)) {
      for (const f of line.matchAll(/["']([^"'\n]{1,80})["']/g)) {
        const words = f[1] ?? '';
        if (/[<=[]|\bVALUE_REQUIRED\b/.test(words)) break;
        if (/^-/.test(words)) for (const one of words.split(/[\s,|]+/)) { if (/^--?[A-Za-z][\w-]*$/.test(one)) add(one); }
        else if (/^[a-z][\w-]*$/.test(words) && !/type:\s*["'](?:string|number)/.test(line) && !/VALUE_REQUIRED|VALUE_OPTIONAL/.test(line)) add(`--${words}`);
        else break;
      }
    }
    for (const f of line.matchAll(/\{--([a-z][\w-]*)(?:\s*:[^}]*)?\}/g)) add(`--${f[1]}`);
    // util.parseArgs: `'dry-run': { type: 'boolean' }`
    for (const f of line.matchAll(/["']?([A-Za-z][\w-]*)["']?\s*:\s*\{[^}]*type:\s*["']boolean["']/g)) add(`--${f[1]}`);
  }
  // minimist, mri, yargs: `argv['dry-run']`, `args.dryRun`
  for (const m of text.matchAll(/\b(?:argv|args|opts|options|flags|values)(?:\.|\[["'])(dry-?_?[rR]un|dry|noop|whatIf|what-if|pretend|simulate)\b/g)) add(`--${(m[1] ?? '').replace(/_/g, '-').replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()}`, m[1]);
  return out;
}

/** Every way the text can spell the name of a flag. */
function spellings(read: Read): RegExp {
  const bare = read.flag.replace(/^-+/, '');
  const parts = bare.split(/[-_]/);
  const camel = parts.map((p, i) => (i === 0 ? p : p.charAt(0).toUpperCase() + p.slice(1))).join('');
  const names = [...new Set([read.name, bare, camel, parts.join('_'), parts.join('_').toUpperCase()])].filter(Boolean).map(escapeRe);
  return new RegExp(`(?<![\\w-])\\$?\\{?(?:${names.join('|')})(?![\\w-])`);
}

/** Does the text skip its work when the flag is there: `if (check) { …; return }`, `if not args.check:`? */
function skipsWork(lines: string[], names: RegExp): boolean {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (!/\b(?:if|unless|elif|elseif|when)\b|\?|&&|\|\||\[\[?/.test(line)) continue;
    const m = names.exec(line);
    if (!m) continue;
    const before = line.slice(0, m.index);
    if (/(?:!|\bnot\s|\bunless\b|-z\s)[^&|]{0,30}$/.test(before)) return true;
    if (EXIT.test(line.slice(m.index))) return true;
    for (let j = i + 1; j < Math.min(lines.length, i + 12); j += 1) {
      const next = lines[j] ?? '';
      if (/^\s*(?:else|elif|fi|end|\})/.test(next)) { if (/\belse\b/.test(next)) return true; break; }
      if (EXIT.test(next)) return true;
    }
  }
  return false;
}

/** The flags under which this program changes nothing. */
export function dryFlags(content: string, path: string): string[] {
  if (content.length > 60_000) return [];
  const text = content.split('\n').map((l) => (l.length > 400 ? l.slice(0, 400) : l)).join('\n');
  const lines = text.split('\n');
  const out: string[] = [];
  const reads = switches(text, path).filter((r) => SURE.test(r.flag.replace(/^-+/, '')) || MAYBE.test(r.flag.replace(/^-+/, '')));
  for (const read of reads.slice(0, 20)) {
    if (out.includes(read.flag)) continue;
    const names = spellings(read);
    const seen = lines.filter((l) => names.test(l)).length;
    const bare = read.flag.replace(/^-+/, '');
    if (SURE.test(bare) ? seen > 1 || /\bif\b|\[\[?/.test(lines.find((l) => names.test(l)) ?? '') || bare === 'WhatIf' : skipsWork(lines, names)) out.push(read.flag);
  }
  return out.slice(0, 8);
}

/** Dry runs the tools themselves offer, for a wrapper that hands its arguments on. */
const TOOL_DRY: Record<string, string[]> = {
  ansible: ['--check', '-C', '--syntax-check', '--list-hosts', '--list-tasks', '--list-tags'],
  aws: ['--dryrun', '--dry-run'], rsync: ['--dry-run', '-n'], dep: ['--plan', '--dry-run'], cap: ['--dry-run', '-n'],
  terraform: [], psql: [], mysql: [],
};
const HAS_DRY = /^(?:ansible|aws|rsync|dep|cap|kubectl|helm|helmfile|wrangler|firebase|npm|pnpm|yarn|cargo|serverless|sam|pulumi|supabase|vercel|gh|gsutil|rclone|goreleaser|semantic-release|release-it|changeset|poetry|uv|artisan|kamal|flux|skaffold|gcloud|nomad|alembic|goose|dbmate|dbt|wp|drush|envoy|fastlane|gem|twine)$/;

export function toolDryFlags(tool: string): string[] {
  return TOOL_DRY[tool] ?? (HAS_DRY.test(tool) ? ['--dry-run'] : []);
}
