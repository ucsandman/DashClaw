// Scripts, tasks and package scripts: everything in the repository that has a
// name and a body of commands. Finds them, reads their bodies, and decides for
// each whether it ships to production, follows the selected environment, or
// stays on the developer's machine.

import type { CommandSegment } from '../../guard/command-analysis.types';
import type { DigestFile, Evidence } from '../types';
import { actsAnyway, family, gatherNames, isCopyLike, isReaching, judge, passedCommand, runKeysOf, scriptKey, type Knowledge, type RunnableVerdict, type Verdict } from './commands';
import { asArray, asString, isRecord, leaves, readJson, readToml, readYaml } from './formats';
import { FOLLOWS_ENV, OPENS_DATA, REACHES_OUT, fallbacksIn, literalsIn, type Fallback } from './fallbacks';
import { isLocalHost, labelInName, tierOfLabel, tierOfVarName, type Tier } from './labels';
import { proveCode, type ReadProof } from './proof';
import { dryFlags, toolDryFlags } from './dry';
import { isOrdinaryWord } from './prose';
import { baseName, dirName, joinPath, normPath, type Scan } from './scan';
import { readScript, segmentsOf, usesParam, withDefaults, type ScriptBody } from './shell';
import { commandsInCode } from './assign';
import { fromGradle } from './gradle';
import { typedNames } from './typing';

export interface Runnable {
  /** How a person runs it: `npm run deploy`, `make ship`, `./scripts/release.sh`. */
  command: string;
  /** Keys a command segment is matched to it by. */
  keys: string[];
  /** Its bare name, for the label a name can carry: `deploy:staging`, `seed-local`. */
  name: string;
  file: string;
  line?: number;
  body: ScriptBody;
  /** Other runnables that always run with it (Make prerequisites, pre and post hooks). */
  deps: string[];
  /** For scripts that are not shell: what the code itself shows. */
  code?: { reachesOut: boolean; followsEnv: boolean; /** Opens a database. */ data?: boolean; fallbacks: Fallback[]; literals: Fallback[]; aliases?: Map<string, string[]> };
  /** For code: what its own text proves, when it proves it only reads. */
  proof?: ReadProof | null;
  /** Flags its text reads under which it changes nothing: `--dry-run`, `-PackageOnly`. */
  dry?: string[];
  /** A framework entry point (`bin/rails`, `manage.py`): always follows the environment. */
  entryPoint?: boolean;
  /** Nothing here shows its inside; the documentation says it acts on production. */
  told?: { ships: boolean; note: string; /** The caller says where: `./roll <context>`. */ asksWhere?: boolean };
  /** The documentation wants somebody asked before it is run. */
  asks?: string;
}

export interface Judged extends RunnableVerdict {
  runnable: Runnable;
  /** The command that decided it. */
  runs: string | null;
  note: string;
  line?: number;
  /** Ships code or a release, as opposed to changing production some other way. */
  ships: boolean;
  /** Flags under which it changes nothing. */
  dry?: string[];
}

// ── reading the files ───────────────────────────────────────────────────────

const SHELL_EXT = /\.(?:sh|bash|zsh|ps1)$/i;
const CODE_EXT = /\.(?:js|mjs|cjs|ts|mts|py|rb|php|pl)$/i;
const SCRIPT_DIR = /(?:^|\/)(?:scripts?|bin|tools|ops|deploy|hack|ci|\.ci|devops)\//;

function shebang(content: string): string {
  const first = content.slice(0, 120).split(/\r?\n/)[0] ?? '';
  return first.startsWith('#!') ? first.toLowerCase() : '';
}

function fromPackageJson(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const pkg = readJson(file.content);
  if (!isRecord(pkg) || !isRecord(pkg.scripts)) return;
  const names = Object.keys(pkg.scripts);
  for (const name of names) {
    const text = asString(pkg.scripts[name]);
    if (!text) continue;
    const deps: string[] = [];
    if (names.includes(`pre${name}`)) deps.push(`script:pre${name}`.toLowerCase());
    if (names.includes(`post${name}`)) deps.push(`script:post${name}`.toLowerCase());
    out.push({
      command: `npm run ${name}`,
      keys: [`script:${name.toLowerCase()}`],
      name,
      file: file.path,
      line: scan.lineOf(file, `"${name}"`),
      body: readScript(text),
      deps,
    });
  }
}

function fromComposerJson(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const pkg = readJson(file.content);
  if (!isRecord(pkg) || !isRecord(pkg.scripts)) return;
  for (const name of Object.keys(pkg.scripts)) {
    const lines = asArray(pkg.scripts[name]).map((l) => asString(l) ?? '').filter(Boolean);
    if (lines.length === 0 || /^(?:pre|post)-/.test(name)) continue;
    const text = lines.map((l) => (l.startsWith('@php ') ? l.replace(/^@php /, 'php ') : l.startsWith('@') ? `composer ${l.slice(1)}` : l)).join('\n');
    out.push({
      command: `composer ${name}`,
      keys: [`composer:${name.toLowerCase()}`],
      name,
      file: file.path,
      line: scan.lineOf(file, `"${name}"`),
      body: readScript(text),
      deps: [],
    });
  }
}

/** `$(VAR)` and `${VAR}` to shell `$VAR`; `$$` to `$`. */
function makeToShell(text: string): string {
  return text
    .replace(/\$\((?:MAKE)\)/g, 'make')
    .replace(/\$\(([A-Za-z_][A-Za-z0-9_]*)\)/g, '${$1}')
    .replace(/\$\$/g, '$');
}

function noteVariable(scan: Scan, name: string, value: string): void {
  const tier = tierOfVarName(name) ?? name.split('_').map((w) => scan.labelFor(w)).find(Boolean) ?? null;
  const v = value.trim().replace(/^["']|["']$/g, '');
  if (!tier || !v || /[\s$`(){}]/.test(v) || v.length > 120) return;
  // `gs://bucket/path` and `host:port` carry the name inside.
  const bare = v.replace(/^[a-z0-9+]+:\/\//i, '').split(/[/:]/)[0] ?? v;
  scan.hint(v, tier);
  if (bare && bare !== v) scan.hint(bare, tier);
}

/** Files a Makefile pulls in with `include`, by the paths it writes. */
function makeIncludes(scan: Scan, file: DigestFile): DigestFile[] {
  const dir = dirName(file.path);
  const out: DigestFile[] = [];
  for (const line of scan.lines(file)) {
    const m = /^-?s?include\s+(.+)$/.exec(line.trim());
    for (const word of (m?.[1] ?? '').split(/\s+/).filter(Boolean)) {
      const path = normPath(word.replace(/^\$\((?:CURDIR|TOP|ROOT\w*)\)\//, '').replace(/^\.\//, ''));
      const full = dir ? `${dir}/${path}` : path;
      if (/[*?]/.test(full)) {
        const re = new RegExp(`^${full.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '.')}$`);
        out.push(...scan.match(re));
      } else {
        const hit = scan.file(full);
        if (hit) out.push(hit);
      }
    }
  }
  return out.filter((f) => f !== file);
}

/** The Makefile that includes this one: its folder is where the recipes run, and its variables apply. */
function includerOf(scan: Scan, file: DigestFile): DigestFile | null {
  if (!/\.mk$/i.test(file.path)) return null;
  return scan.match(/(?:^|\/)(?:gnu)?makefile$|\.mk$/i).find((f) => f !== file && makeIncludes(scan, f).includes(file)) ?? null;
}

function makeVariables(scan: Scan, file: DigestFile): string[] {
  const out: string[] = [];
  for (const line of scan.lines(file)) {
    const m = /^(?:export\s+|override\s+)?([A-Za-z_]\w*)\s*(\?=|:=|::=|=)\s*(.*)$/.exec(line.replace(/\s+#.*$/, ''));
    if (!m || /\$\((?:shell|wildcard|if)\b/.test(m[3] ?? '')) continue;
    const value = makeToShell((m[3] ?? '').trim());
    out.push(m[2] === '?=' ? `${m[1]}="\${${m[1]}:-${value}}"` : `${m[1]}="${value.replace(/"/g, '\\"')}"`);
  }
  return out;
}

function fromMakefile(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const lines = scan.lines(file);
  const includer = includerOf(scan, file);
  const preamble: string[] = (includer ? [includer] : makeIncludes(scan, file)).flatMap((f) => makeVariables(scan, f));
  interface Target { name: string; line: number; deps: string[]; recipe: string[] }
  const targets: Target[] = [];
  let current: Target[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i] ?? '';
    const lineNo = i + 1;
    while (/\\\s*$/.test(line) && i + 1 < lines.length) {
      i += 1;
      line = `${line.replace(/\\\s*$/, ' ')}${(lines[i] ?? '').trim()}`;
    }
    if (line.startsWith('\t')) {
      const cmd = line.trim().replace(/^[@+-]+\s*/, '');
      if (cmd && !cmd.startsWith('#')) for (const t of current) t.recipe.push(makeToShell(cmd));
      continue;
    }
    const trimmed = line.replace(/\s+##.*$/, '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const assign = /^(?:export\s+|override\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*(\?=|:=|::=|=|\+=)\s*(.*)$/.exec(trimmed);
    if (assign && !/^[A-Za-z0-9_.-]+\s*:[^=]/.test(trimmed)) {
      const name = assign[1] ?? '';
      const op = assign[2] ?? '=';
      const value = makeToShell((assign[3] ?? '').replace(/\s+#.*$/, '').trim());
      noteVariable(scan, name, value);
      if (/\$\(shell\b|\$\(wildcard\b|\$\(if\b/.test(assign[3] ?? '')) continue;
      const quoted = `"${value.replace(/"/g, '\\"')}"`;
      preamble.push(op === '?=' ? `${name}="\${${name}:-${value}}"` : `${name}=${quoted}`);
      current = [];
      continue;
    }
    const rule = /^([A-Za-z0-9_./ %-]+?)\s*::?\s*([^=].*)?$/.exec(trimmed);
    if (rule) {
      const names = (rule[1] ?? '').split(/\s+/).filter(Boolean);
      const deps = (rule[2] ?? '').split('|')[0]?.split(/\s+/).filter((d) => d && !d.includes('$') && !d.includes('%')) ?? [];
      current = [];
      if (names.some((n) => n.startsWith('.')) || names.some((n) => n.includes('%'))) continue;
      for (const name of names) {
        const t = { name, line: lineNo, deps, recipe: [] as string[] };
        targets.push(t);
        current.push(t);
      }
    }
  }
  const dir = dirName((includer ?? file).path);
  for (const t of targets) {
    if (t.recipe.length === 0 && t.deps.length === 0) continue;
    out.push({
      command: `make ${t.name}`,
      keys: [`make:${t.name.toLowerCase()}`],
      name: t.name,
      file: file.path,
      line: t.line,
      body: readScript([...preamble, ...(dir ? [`cd ${dir}`] : []), ...t.recipe].join('\n')),
      deps: t.deps.map((d) => `make:${d.toLowerCase()}`),
    });
  }
}

/** `{{ if where == "lab" { "a.toml" } else { "b.toml" } }}` as it reads when nobody passes `where`. */
function justChoice(text: string, params: string[]): string {
  return text.replace(/\{\{\s*if\s+([A-Za-z_][\w-]*)\s*(==|!=|=~)\s*["']([^"'\n]*)["']\s*\{([^{}\n]*)\}\s*else\s*\{([^{}\n]*)\}\s*\}\}/g, (whole, name: string, op: string, value: string, yes: string, no: string) => {
    const set = params.map((p) => new RegExp(`^${name}="(?:\\$\\{\\d:-)?([^"}]*)`).exec(p)?.[1]).find((v) => v != null);
    if (set == null || op === '=~') return whole;
    return ((set === value) === (op === '==') ? yes : no).trim().replace(/^["']|["']$/g, '');
  });
}

function fromJustfile(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const lines = scan.lines(file);
  const preamble: string[] = [];
  let current: { name: string; line: number; deps: string[]; recipe: string[]; params: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    const c = current;
    current = null;
    if (c.recipe.length === 0 && c.deps.length === 0) return;
    out.push({
      command: `just ${c.name}`,
      keys: [`just:${c.name.toLowerCase()}`],
      name: c.name,
      file: file.path,
      line: c.line,
      body: readScript([...preamble, ...c.params, ...c.recipe].join('\n')),
      deps: c.deps.map((d) => `just:${d.toLowerCase()}`),
    });
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^\s+\S/.test(line) && current) {
      const cmd = line.trim().replace(/^[@-]+\s*/, '');
      if (cmd && !cmd.startsWith('#')) current.recipe.push(justChoice(cmd, [...preamble, ...current.params]).replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g, '${$1}'));
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    flush();
    // `export version:` is a recipe with that name; `export VERSION := …` and `set shell := …` are settings.
    if (/^(?:set|import|mod|alias|export)\b/.test(trimmed) && !/^export\s+\w+\s*:=/.test(trimmed) && !/^\w+[^:'"]*:(?!=)/.test(trimmed)) continue;
    const assign = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_-]*)\s*:=\s*(.*)$/.exec(trimmed);
    if (assign) {
      const raw = (assign[2] ?? '').trim();
      // `env_var_or_default("CTX", "anvil")`, `env("CTX", "anvil")`: the caller's choice, with what it is otherwise.
      const chosen = /^env(?:_var_or_default)?\(\s*["'](\w+)["']\s*,\s*["']([^"']*)["']\s*\)$/.exec(raw);
      if (chosen) {
        noteVariable(scan, assign[1] ?? '', chosen[2] ?? '');
        preamble.push(`${assign[1]}="\${${chosen[1]}:-${chosen[2]}}"`);
        continue;
      }
      const value = raw.replace(/^["']|["']$/g, '');
      noteVariable(scan, assign[1] ?? '', value);
      if (!/[`(]/.test(value)) preamble.push(`${assign[1]}="${value.replace(/"/g, '\\"')}"`);
      continue;
    }
    const recipe = /^@?([A-Za-z_][A-Za-z0-9_-]*)((?:\s+[^:]+)?)\s*:(?!=)\s*(.*)$/.exec(trimmed);
    if (!recipe) continue;
    const params: string[] = [];
    for (const m of (recipe[2] ?? '').matchAll(/[*+$]?([A-Za-z_][A-Za-z0-9_-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+)))?/g)) {
      const name = m[1] ?? '';
      const fallback = m[2] ?? m[3] ?? m[4];
      params.push(fallback != null ? `${name}="\${1:-${fallback}}"` : `${name}="$1"`);
    }
    current = {
      name: recipe[1] ?? '',
      line: i + 1,
      deps: (recipe[3] ?? '').split(/\s+/).filter((d) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(d)),
      recipe: [],
      params,
    };
  }
  flush();
}

function taskText(cmd: string): string {
  return cmd
    .replace(/\{\{\s*\.CLI_ARGS\s*\}\}/g, '"$@"')
    .replace(/\{\{\s*\.([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*default\s+"([^"]*)"\s*\}\}/g, '${$1:-$2}')
    .replace(/\{\{\s*default\s+"([^"]*)"\s+\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, '${$2:-$1}')
    .replace(/\{\{\s*\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, '${$1}');
}

/** The namespace a Taskfile is included under: `includes: { ops: ./ops }` makes its tasks `ops:release`. */
function taskNamespace(scan: Scan, file: DigestFile, depth = 0): string {
  if (depth > 3) return '';
  for (const other of scan.match(/(?:^|\/)taskfile[\w.-]*\.ya?ml$/i)) {
    if (other === file) continue;
    const doc = readYaml(other.content);
    if (!isRecord(doc) || !isRecord(doc.includes)) continue;
    for (const [ns, raw] of Object.entries(doc.includes)) {
      const target = asString(raw) ?? (isRecord(raw) ? asString(raw.taskfile) : null);
      if (!target) continue;
      const dir = dirName(other.path);
      const path = normPath(`${dir ? `${dir}/` : ''}${target.replace(/^\.\//, '')}`);
      if (path !== normPath(file.path) && path !== dirName(file.path)) continue;
      const flat = isRecord(raw) && raw.flatten === true;
      return `${taskNamespace(scan, other, depth + 1)}${flat ? '' : `${ns}:`}`;
    }
  }
  return '';
}

function fromTaskfile(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const doc = readYaml(file.content);
  if (!isRecord(doc) || !isRecord(doc.tasks)) return;
  const ns = taskNamespace(scan, file);
  const names = new Set(Object.keys(doc.tasks));
  // Inside an included file a plain name is its own task; a leading colon is the root's.
  const full = (name: string) => (name.startsWith(':') ? name.slice(1) : names.has(name) ? `${ns}${name}` : name);
  const preamble: string[] = [];
  const addVars = (vars: unknown) => {
    if (!isRecord(vars)) return;
    for (const [name, raw] of Object.entries(vars)) {
      const value = asString(raw);
      if (value == null) continue;
      noteVariable(scan, name, value);
      preamble.push(`${name}="${taskText(value).replace(/"/g, '\\"')}"`);
    }
  };
  addVars(doc.vars);
  addVars(doc.env);
  for (const [name, raw] of Object.entries(doc.tasks)) {
    const task = isRecord(raw) ? raw : { cmds: asArray(raw) };
    const own: string[] = [];
    const deps: string[] = [];
    if (isRecord(task.vars)) {
      for (const [k, v] of Object.entries(task.vars)) {
        const value = asString(v);
        if (value != null) own.push(`${k}="${taskText(value).replace(/"/g, '\\"')}"`);
      }
    }
    for (const dep of asArray(task.deps)) {
      const d = asString(dep) ?? (isRecord(dep) ? asString(dep.task) : null);
      if (d) deps.push(`task:${full(d).toLowerCase()}`);
    }
    const cmds: string[] = [];
    for (const cmd of asArray(task.cmds ?? task.cmd)) {
      const text = asString(cmd) ?? (isRecord(cmd) ? asString(cmd.cmd) : null);
      if (text) cmds.push(taskText(text));
      else if (isRecord(cmd) && asString(cmd.task)) cmds.push(`task ${full(asString(cmd.task) ?? '')}`);
    }
    if (cmds.length === 0 && deps.length === 0) continue;
    out.push({
      command: `task ${ns}${name}`,
      keys: [`task:${ns.toLowerCase()}${name.toLowerCase()}`],
      name,
      file: file.path,
      line: scan.lineOf(file, `${name}:`),
      body: readScript([...preamble, ...own, ...cmds].join('\n')),
      deps,
    });
  }
}

function readCode(content: string): NonNullable<Runnable['code']> {
  const reachesOut = REACHES_OUT.test(content);
  return { reachesOut, followsEnv: FOLLOWS_ENV.test(content), data: OPENS_DATA.test(content), fallbacks: fallbacksIn(content), literals: reachesOut ? literalsIn(content) : [] };
}

/**
 * What a default stands for when the program looks it up in one of this
 * repository's own files: `default` in `.firebaserc`, `shop` in `targets.yml`.
 */
function aliasesFor(scan: Scan, file: DigestFile, fallbacks: Fallback[]): Map<string, string[]> | undefined {
  if (fallbacks.length === 0) return undefined;
  const out = new Map<string, string[]>();
  for (const m of file.content.matchAll(/["'`/]([\w.-]*\.(?:json|jsonc|ya?ml|toml|firebaserc)|\.firebaserc)["'`]/g)) {
    const name = baseName(m[1] ?? '');
    const target = scan.files.find((f) => baseName(f.path) === name && f !== file);
    if (!target || target.content.length > 60_000) continue;
    const doc = /\.ya?ml$/.test(name) ? readYaml(target.content) : /\.toml$/.test(name) ? readToml(target.content) : readJson(target.content);
    const visit = (node: unknown, depth: number) => {
      if (!isRecord(node) || depth > 4) return;
      for (const f of fallbacks) if (Object.hasOwn(node, f.value)) out.set(f.value, [...(out.get(f.value) ?? []), ...leaves({ v: node[f.value] }).slice(0, 20).map((l) => l.value)]);
      for (const v of Object.values(node)) visit(v, depth + 1);
    };
    visit(doc, 0);
  }
  return out.size > 0 ? out : undefined;
}

/** Variables a program puts into the commands it starts, with what it uses when nobody says. */
function codeParams(texts: string[], fallbacks: Fallback[]): ScriptBody['params'] {
  const names = [...new Set(texts.flatMap((t) => [...t.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1] ?? '')))];
  const flat = (n: string) => n.toLowerCase().replace(/[-_]/g, '');
  return names.map((name) => ({ name, fallback: fallbacks.find((f) => flat(f.name) === flat(name))?.value ?? null }));
}

/** A PowerShell script as shell lines: its parameters and their defaults, its variables, its commands. */
function powerShellToShell(content: string): string {
  const text = content.replace(/<#[\s\S]*?#>/g, '').replace(/`\r?\n\s*/g, ' ');
  const out: string[] = [];
  const block = /\bparam\s*\(([\s\S]*?)\n?\)\s*(?:\n|$)/i.exec(text);
  for (const m of (block?.[1] ?? '').matchAll(/\$([A-Za-z_]\w*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([\w.-]+)))?/g)) {
    const value = m[2] ?? m[3] ?? m[4];
    if (/^(?:true|false|null)$/i.test(m[1] ?? '')) continue;
    out.push(value != null ? `${m[1]}="\${${m[1]}:-${value}}"` : `${m[1]}="$1"`);
  }
  const body = block ? text.slice((block.index ?? 0) + block[0].length) : text;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/^\s*[{}]\s*|\s*[{}]\s*$/g, '').trim().replace(/^&\s*/, '');
    if (!line || line.startsWith('#') || /^(?:function|if|elseif|else|foreach|for|while|try|catch|finally|switch|throw|return|exit|Write-\w+)\b/i.test(line)) continue;
    const set = /^\$(?:global:|script:|env:)?([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(line);
    if (set) {
      const value = /^(?:"([^"]*)"|'([^']*)')$/.exec(set[2] ?? '');
      if (value) out.push(`${set[1]}="${value[1] ?? value[2] ?? ''}"`);
      else if (/^&?\s*[a-z][\w.-]*\s/.test(set[2] ?? '')) out.push((set[2] ?? '').replace(/^&\s*/, ''));
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

// Cmdlets and tools a PowerShell script changes something elsewhere with.
const PS_REACHES = /\bInvoke-(?:Sqlcmd|DbaQuery|RestMethod|WebRequest|Command|AzVMRunCommand|SSHCommand)\b|\b(?:New|Set|Remove|Update|Publish|Restart|Start|Stop|Move|Import|Restore|Switch|Swap)-(?:Az|AWS|S3|EC2|ECS|LM|GCS|GcSql|Mg|AD|DbaDatabase|WebApp|IIS|Mailbox|SPO|PnP)\w*|\bWrite-S3Object\b|SqlClient|\bNew-PSSession\b|(?:^|[\s&|;(])(?:az|aws|gcloud|kubectl|helm|terraform|ssh|scp|octo|sqlcmd|sqlpackage|bcp)(?:\.exe)?\s/im;

/** What a PowerShell script works on when its parameters are left out. */
function readPowerShell(content: string): NonNullable<Runnable['code']> {
  const text = content.length > 60_000 ? content.slice(0, 60_000) : content;
  const lines = text.split(/\r?\n/);
  const fallbacks: Fallback[] = [];
  lines.forEach((l, i) => {
    if (l.length > 600) return;
    for (const m of l.matchAll(/(?:\]\s*|\(\s*|,\s*|^\s*)\$([A-Za-z_]\w*)\s*=\s*(?:"([^"$\n]{1,120})"|'([^'\n]{1,120})')\s*(?=[,)]|$)/g)) fallbacks.push({ name: m[1] ?? '', value: m[2] ?? m[3] ?? '', line: i + 1 });
  });
  // `@{ local = 'Development'; r1 = 'Production' }[$Ring]`: what the default stands for.
  const aliases = new Map<string, string[]>();
  for (const m of text.matchAll(/["']?([\w-]{1,40})["']?\s*=\s*(?:"([^"$\n]{1,120})"|'([^'\n]{1,120})')/g)) {
    if (fallbacks.some((f) => f.value === m[1])) aliases.set(m[1] ?? '', [...(aliases.get(m[1] ?? '') ?? []), m[2] ?? m[3] ?? '']);
  }
  const reachesOut = PS_REACHES.test(text);
  return { reachesOut, followsEnv: /\$env:|\bparam\s*\(/i.test(text), fallbacks, literals: reachesOut ? literalsIn(text) : [], ...(aliases.size > 0 ? { aliases } : {}) };
}

/** Is this file something people run, rather than a module other code imports? */
function isProgram(scan: Scan, file: DigestFile, path: string, bang: string): boolean {
  if (SHELL_EXT.test(path) || SCRIPT_DIR.test(path) || !path.includes('/') || bang) return true;
  if (/__name__\s*==\s*['"]__main__['"]|__FILE__\s*==\s*\$(?:0|PROGRAM_NAME)|require\.main\s*===\s*module/.test(file.content)) return true;
  // Reads its own command line without being inside a function: `args = parser.parse_args()`.
  if (/^(?:const|let|var)?[ \t]*[\w{][\w, }]*=\s*(?:[\w.]+\.parse_(?:known_)?args\(|process\.argv|sys\.argv|parseArgs\()/m.test(file.content)) return true;
  // Another file starts it: `uv run python registry/gc.py --keep 5`.
  const name = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const starts = new RegExp(`(?:python3?|node|tsx|ts-node|ruby|php|perl|bun|deno run[^\\n]{0,60}?)\\s+(?:-\\S+\\s+)*(?:\\./)?${name}(?![\\w.])`);
  return scan.files.some((f) => f !== file && f.content.includes(path) && starts.test(f.content));
}

function fromScriptFile(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const path = normPath(file.path);
  const bang = shebang(file.content);
  const shell = SHELL_EXT.test(path) || /\b(?:ba|z|da|k)?sh\b/.test(bang);
  const code = !shell && (CODE_EXT.test(path) || /\b(?:node|python3?|ruby|deno|bun|tsx)\b/.test(bang));
  if (!shell && !code) return;
  // Read by their own tool; nobody runs these as they are.
  if (/^(?:deploy\.php|envoy\.blade\.php|fabfile\.py|tasks\.py|capfile|fastfile|\w+\.config\.[cm]?[jt]s)$/i.test(baseName(path))) return;
  if (!isProgram(scan, file, path, bang)) return;
  const base = baseName(path);
  if (shell) {
    out.push({
      command: `./${path}`,
      keys: [scriptKey(path)],
      name: base,
      file: file.path,
      body: readScript(/\.ps1$/i.test(path) ? powerShellToShell(file.content) : file.content),
      deps: [],
      dry: dryFlags(file.content, path),
      ...(/\.ps1$/i.test(path) ? { code: readPowerShell(file.content) } : {}),
    });
    return;
  }
  // A Ruby binstub or a Django manage.py is the framework's own entry point.
  if (/(?:^|\/)bin\/(?:rails|rake)$/.test(path) || base === 'manage.py' || /(?:^|\/)bin\/console$/.test(path) || base === 'artisan') {
    out.push({
      command: base === 'manage.py' ? `python ${path}` : path.startsWith('bin/') ? path : `./${path}`,
      keys: [scriptKey(path)],
      name: base,
      file: file.path,
      body: { lines: [], params: [], forwardsArgs: true },
      deps: [],
      entryPoint: true,
    });
    return;
  }
  const lines = commandsInCode(file.content).map((l) => ({ text: l.text, line: l.line, conditional: false, arm: null }));
  const runner = /\.(?:ts|mts)$/.test(path) ? 'tsx' : /\.(?:js|mjs|cjs)$/.test(path) ? 'node' : /\.py$/.test(path) ? 'python' : /\.rb$/.test(path) ? 'ruby' : '';
  const shows = readCode(file.content);
  shows.aliases = aliasesFor(scan, file, shows.fallbacks);
  if (lines.some((l) => segmentsOf(l.text).some((x) => x.scope === 'remote'))) shows.reachesOut = true;
  const made = {
    name: base,
    file: file.path,
    body: { lines, params: codeParams(lines.map((l) => l.text), shows.fallbacks), forwardsArgs: false },
    deps: [],
    code: shows,
    proof: proveCode(scan, file),
    dry: dryFlags(file.content, path),
  };
  // `python -m forecast.publish`: how a package's own module is run.
  const mod = /\.py$/.test(path) ? path.replace(/(?:\/__main__)?\.py$/, '').replace(/^src\//, '').replace(/\//g, '.') : null;
  const asModule = mod != null && mod.includes('.') && scan.files.some((f) => new RegExp(`-m\\s+${mod.replace(/\./g, '\\.')}(?![\\w.])`).test(f.content));
  if (asModule) out.push({ command: `python -m ${mod}`, keys: [`module:${mod?.toLowerCase()}`], ...made });
  if (asModule && !SCRIPT_DIR.test(path)) return;
  out.push({ command: runner ? `${runner} ${path}` : `./${path}`, keys: [scriptKey(path)], ...made });
}

/** `python manage.py close_period`: a Django management command of this repository. */
function fromDjangoCommand(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const name = baseName(file.path).replace(/\.py$/, '');
  if (name.startsWith('_')) return;
  const manage = scan.match(/(?:^|\/)manage\.py$/)[0];
  out.push({
    command: `python ${manage ? normPath(manage.path) : 'manage.py'} ${name}`,
    keys: [`manage:${name.toLowerCase()}`],
    name,
    file: file.path,
    body: { lines: [], params: [], forwardsArgs: false },
    deps: [],
    code: { ...readCode(file.content), reachesOut: true, followsEnv: true },
    proof: proveCode(scan, file),
  });
}

// More tasks than anybody writes by hand in one file.
const MAX_TASKS = 150;

function fromRake(scan: Scan, file: DigestFile, out: Runnable[]): void {
  let made = 0;
  const lines = scan.lines(file);
  const ns: Array<{ name: string; indent: number }> = [];
  let current: { name: string; line: number; indent: number; body: string[]; env: boolean } | null = null;
  const flush = () => {
    if (!current) return;
    const c = current;
    current = null;
    if ((made += 1) > MAX_TASKS) return;
    const texts = commandsInCode(c.body.join('\n'), file.content).map((l) => l.text);
    if (texts.length === 0 && !c.env) return;
    out.push({
      command: `rake ${c.name}`,
      keys: [`rake:${c.name.toLowerCase()}`],
      name: c.name,
      file: file.path,
      line: c.line,
      body: readScript(texts.join('\n')),
      deps: [],
      code: c.env ? { ...readCode(c.body.join('\n')), reachesOut: true, followsEnv: true } : undefined,
      proof: proveCode(scan, file, c.body.join('\n')),
    });
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const indent = line.length - line.trimStart().length;
    const nsOpen = /^\s*namespace\s+:?["']?([A-Za-z_][\w]*)["']?\s+do\b/.exec(line);
    if (nsOpen) {
      flush();
      while (ns.length > 0 && (ns[ns.length - 1]?.indent ?? 0) >= indent) ns.pop();
      ns.push({ name: nsOpen[1] ?? '', indent });
      continue;
    }
    const task = /^\s*task\s+:?["']?([A-Za-z_][\w]*)["']?\s*(?:=>|:)?\s*(.*)$/.exec(line) ?? /^\s*task\s+([A-Za-z_][\w]*):\s*(.*)$/.exec(line);
    if (task) {
      flush();
      while (ns.length > 0 && (ns[ns.length - 1]?.indent ?? 0) >= indent) ns.pop();
      const name = [...ns.map((n) => n.name), task[1] ?? ''].join(':');
      current = { name, line: i + 1, indent, body: [], env: /:environment\b/.test(task[2] ?? '') };
      continue;
    }
    if (current) current.body.push(line);
  }
  flush();
}

function fromPythonTasks(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const program = baseName(file.path) === 'fabfile.py' ? 'fab' : 'invoke';
  const blocks = file.content.split(/^(?=@task\b)/m).slice(1);
  for (const block of blocks.slice(0, 60)) {
    const def = /def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/.exec(block);
    if (!def) continue;
    const name = def[1] ?? '';
    const params: string[] = [];
    for (const m of (def[2] ?? '').matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[\w\[\], .|]+)?\s*=\s*["']([^"']*)["']/g)) {
      params.push(`${m[1]}="\${1:-${m[2]}}"`);
    }
    for (const m of (def[2] ?? '').matchAll(/(?:^|,)\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[\w\[\], .|]+)?\s*(?=,|$)/g)) {
      const p = m[1] ?? '';
      if (p && !/^(?:c|ctx|context|conn|connection|self)$/.test(p)) params.push(`${p}="$1"`);
    }
    const texts = commandsInCode(block, file.content).map((l) => l.text);
    if (texts.length === 0) continue;
    const dashed = name.replace(/_/g, '-');
    out.push({
      command: `${program} ${dashed}`,
      keys: [...new Set([`${program}:${dashed.toLowerCase()}`, `${program}:${name.toLowerCase()}`])].slice(0, 1),
      name: dashed,
      file: file.path,
      line: scan.lineOf(file, `def ${name}`),
      body: readScript([...params, ...texts].join('\n')),
      deps: [],
    });
  }
}

// Lane steps that send a build to a store or a tester channel, as the command they stand for.
const LANE_ACTIONS: Array<[RegExp, string]> = [
  [/\b(?:upload_to_app_store|deliver|appstore)\b/, 'fastlane deliver'],
  [/\b(?:upload_to_testflight|pilot|testflight)\b/, 'fastlane pilot upload'],
  [/\b(?:upload_to_play_store|supply)\b/, 'fastlane supply'],
  [/\bfirebase_app_distribution\b/, 'firebase appdistribution:distribute'],
];

function fromFastfile(scan: Scan, file: DigestFile, out: Runnable[]): void {
  let made = 0;
  const lines = scan.lines(file);
  let platform = '';
  let lane: { name: string; platform: string; line: number; indent: number; body: string[] } | null = null;
  const flush = () => {
    if (!lane) return;
    const l = lane;
    lane = null;
    if ((made += 1) > MAX_TASKS) return;
    const text = l.body.join('\n');
    const cmds = commandsInCode(text, file.content).map((c) => c.text);
    const plain = text.replace(/#.*$/gm, '');
    for (const [re, cmd] of LANE_ACTIONS) {
      const at = re.exec(plain);
      // `deliver(verify_only: true)` looks at what it would send.
      if (at && !/^\s*\(?[^)]{0,600}\b(?:verify_only|validate_only)\s*[:=]>?\s*true\b/.test(plain.slice(at.index + at[0].length))) cmds.push(cmd);
    }
    if (cmds.length === 0) return;
    for (const command of l.platform ? [`fastlane ${l.platform} ${l.name}`, `fastlane ${l.name}`] : [`fastlane ${l.name}`]) {
      out.push({ command, keys: [`fastlane:${l.name.toLowerCase()}`], name: l.name, file: file.path, line: l.line, body: readScript(cmds.join('\n')), deps: [] });
    }
  };
  lines.forEach((raw, i) => {
    const line = raw.replace(/#(?!\{).*$/, '');
    const indent = raw.length - raw.trimStart().length;
    const p = /^\s*platform\s+:(\w+)\s+do\b/.exec(line);
    if (p) { platform = p[1] ?? ''; return; }
    const m = /^\s*lane\s+:(\w+)\s+do\b/.exec(line);
    if (m) { flush(); lane = { name: m[1] ?? '', platform: indent > 0 ? platform : '', line: i + 1, indent, body: [] }; return; }
    if (lane && /^\s*end\b/.test(line) && indent <= lane.indent) { flush(); return; }
    if (!lane && /^end\b/.test(line)) platform = '';
    if (lane) lane.body.push(line);
  });
  flush();
}

function fromEnvoy(scan: Scan, file: DigestFile, out: Runnable[]): void {
  for (const m of file.content.matchAll(/@(?:task|story)\(\s*['"]([\w-]+)['"][^)]*\)([\s\S]*?)@end(?:task|story)/g)) {
    const name = m[1] ?? '';
    // An Envoy task runs on the servers the file names.
    const host = /@servers\(\s*\[[^\]]*?=>\s*\[?\s*['"]([^'"]+)['"]/.exec(file.content)?.[1] ?? 'server';
    if (/^(?:localhost|127\.0\.0\.1)$/.test(host)) continue;
    out.push({ command: `envoy run ${name}`, keys: [`envoy:${name.toLowerCase()}`], name, file: file.path, line: scan.lineOf(file, `'${name}'`), body: readScript(`ssh ${host} "deploy ${name}"`), deps: [] });
  }
}

function fromMixExs(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const at = file.content.search(/\bdefp?[ \t]+aliases\b/);
  if (at < 0) return;
  // The function ends at the first `end` on a line of its own.
  const rest = file.content.slice(at);
  const stop = rest.search(/\n[ \t]*end\b/);
  const aliases = rest.slice(rest.indexOf('[') + 1, stop < 0 ? 8000 : Math.min(stop, 8000));
  for (const m of aliases.matchAll(/["']?([A-Za-z_][\w.]*)["']?:\s*\[([^\]]*)\]/g)) {
    const name = m[1] ?? '';
    const items = [...(m[2] ?? '').matchAll(/["']([^"']+)["']/g)].map((x) => x[1] ?? '');
    const texts = items.map((item) => (item.startsWith('cmd ') ? item.slice(4) : `mix ${item}`));
    if (texts.length === 0) continue;
    out.push({
      command: `mix ${name}`,
      keys: [`mix:${name.toLowerCase()}`],
      name,
      file: file.path,
      line: scan.lineOf(file, `${name}:`),
      body: readScript(texts.join('\n')),
      deps: [],
    });
  }
}

export function findRunnables(scan: Scan): Runnable[] {
  const out: Runnable[] = [];
  const files = [...scan.files].sort((a, b) => a.path.localeCompare(b.path));
  for (const file of files) {
    const path = normPath(file.path);
    const base = baseName(path).toLowerCase();
    try {
      if (base === 'package.json') fromPackageJson(scan, file, out);
      else if (base === 'composer.json') fromComposerJson(scan, file, out);
      else if (base === 'makefile' || base === 'gnumakefile' || /\.mk$/.test(base)) fromMakefile(scan, file, out);
      else if (base === 'justfile' || base === '.justfile' || /\.just$/.test(base)) fromJustfile(scan, file, out);
      else if (base === 'fastfile') fromFastfile(scan, file, out);
      else if (/(?:^|\/)envoy\.blade\.php$/i.test(path)) fromEnvoy(scan, file, out);
      else if (/^taskfile[\w.-]*\.ya?ml$/.test(base)) fromTaskfile(scan, file, out);
      else if (base === 'rakefile' || /\.rake$/.test(base)) fromRake(scan, file, out);
      else if (base === 'tasks.py' && !path.includes('/')) fromPythonTasks(scan, file, out);
      else if (base === 'fabfile.py') fromPythonTasks(scan, file, out);
      else if (base === 'mix.exs') fromMixExs(scan, file, out);
      else if (/^build\.gradle(?:\.kts)?$/.test(base)) fromGradle(scan, file, out);
      else if (/(?:^|\/)management\/commands\/\w+\.py$/.test(path)) fromDjangoCommand(scan, file, out);
      else fromScriptFile(scan, file, out);
    } catch {
      // A file we cannot read contributes nothing.
    }
  }
  return out.slice(0, 600);
}

// ── gathering names (first pass) ────────────────────────────────────────────

function nameTier(name: string): Tier | null {
  const tokens = name.toLowerCase().replace(/\.[a-z0-9]+$/, '').split(/[:._/\s-]+/).filter(Boolean);
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const t = tierOfLabel(tokens[i] ?? '', false);
    if (t) return t;
  }
  return null;
}

export function gatherFromRunnables(scan: Scan, runnables: Runnable[]): void {
  for (const r of runnables) {
    const label = nameTier(r.name);
    // A script's own name labels the plain names in it only when it is the staging or dev variant.
    const tier = label && label !== 'prod' ? label : null;
    for (const line of r.body.lines.slice(0, 200)) {
      const arm = line.arm ? (line.arm.split('|')[0] ?? '').trim() : '';
      const armTier = arm ? tierOfLabel(arm, true) ?? scan.labelFor(arm) : null;
      for (const text of new Set([line.text, withDefaults(line.text, r.body.params)])) {
        for (const seg of segmentsOf(text)) {
          const group = gatherNames(scan, seg, {
            file: r.file,
            line: r.line ?? line.line,
            note: `${r.command} runs ${trim(seg.raw || text, 90)}.`,
            tier: armTier ?? tier,
            nameOnly: armTier == null,
          });
          if (group.length > 1) scan.groups.push(group);
          noteTools(scan, seg, r);
        }
      }
    }
    // `export NOMAD_ADDR=https://nomad.acme.example` above the command that ships there.
    const acts = r.body.lines.slice(0, 200).some((l) => segmentsOf(l.text).some((s) => ((s.scope === 'remote' && isReaching(s)) || s.program === 'docker') && /^(?:deploy|change|destroy)$/.test(s.effect)));
    const source = acts && !r.code && SHELL_EXT.test(r.file) ? scan.file(r.file) : undefined;
    if (source) scan.lines(source).slice(0, 400).forEach((l, i) => {
      const m = /^[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*(?:HOST|ADDR|URL|SERVER|ENDPOINT|PROFILE|PROJECT|CLUSTER|NAMESPACE|BUCKET|ACCOUNT|APP))=["']?([^\s"'$`]{3,200})["']?[ \t]*$/.exec(l.slice(0, 400));
      if (m) for (const t of typedNames(m[1] ?? '', m[2] ?? '')) scan.note(t.kind, t.value, tier, r.file, `${r.command} sets ${m[1]}.`, { line: i + 1, family: `script-${t.kind}`, ...(tier || t.local ? {} : { ships: true }) });
    });
    // `live) export AWS_PROFILE=acme-main`
    for (const a of r.body.arms ?? []) {
      const armTier = tierOfLabel(a.arm, true) ?? scan.labelFor(a.arm);
      if (!armTier) continue;
      for (const t of typedNames(a.name, a.value)) {
        scan.note(t.kind, t.value, armTier, r.file, `${r.command} uses it for ${a.arm}.`, { line: r.line == null ? a.line : r.line, family: `arm-${t.kind}` });
      }
    }
  }
}

function noteTools(scan: Scan, seg: CommandSegment, r: Runnable): void {
  if (!seg.program) return;
  scan.uses(seg.program, r.file, `${r.command} runs ${seg.program}.`, r.line);
}

function trim(text: string, n: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

// ── judging (second pass, to a fixed point) ─────────────────────────────────

// Programs that run what they wrap inside a local container.
const LOCAL_BOX = new Set(['docker', 'vagrant', 'minikube', 'kind', 'devcontainer', 'nerdctl', 'multipass', 'limactl']);

/** Runs inside a container on this machine, against that container's own services. */
function boxed(seg: CommandSegment, all: CommandSegment[]): boolean {
  if ((seg.hosts ?? []).some((h) => h.includes('.') && !/^(?:127\.|0\.0\.0\.0)/.test(h))) return false;
  for (let at = seg.parent, hops = 0; at != null && hops < 8; hops += 1) {
    const parent = all[at];
    if (!parent) return false;
    if (LOCAL_BOX.has(family(parent.program))) return true;
    at = parent.parent;
  }
  return false;
}

const FORWARDS = /\$@|\$\*|\$\{@/;
// Clients whose arguments decide what they do: handing them on proves nothing.
const OPEN_ENDED = new Set(['curl', 'wget', 'http', 'psql', 'mysql', 'mongosh', 'redis-cli', 'gh', 'node', 'python', 'ruby', 'bash', 'sh', 'ssh']);

/** Every command in a shell body is a read, local work, or a script proven to read. */
function proveShell(r: Runnable, know: Knowledge): ReadProof | null {
  if (r.entryPoint || r.code || r.body.lines.length > 200) return null;
  if (r.body.lines.length === 0 && r.deps.length === 0) return null;
  const unless = new Set<string>();
  let remote = false;
  for (const line of r.body.lines) {
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=\(/.test(line.text)) continue;
    for (const text of new Set([line.text, withDefaults(line.text, r.body.params)])) {
      const all = segmentsOf(text);
      for (const seg of all) {
        if (!seg.program || seg.inert || boxed(seg, all)) continue;
        // `"${ARGS[@]}"` can hold anything, and a copy whose ends are variables can go either way.
        if (seg.scope !== 'local' && (/\$\{?\w+\[[@*]\]/.test(seg.raw) || (isCopyLike(seg) && seg.positionals.some((p) => p.includes('$'))))) return null;
        if (seg.effect === 'read') {
          if (seg.scope !== 'local') remote = true;
          if (FORWARDS.test(line.text) && (OPEN_ENDED.has(family(seg.program)) || seg.subcommand.length === 0) && seg.scope !== 'local') return null;
          continue;
        }
        if (seg.effect === 'run') {
          const inner = know.runnable(runKeysOf(seg));
          const passed = inner?.pass ? passedCommand(seg, inner.pass) : null;
          if (passed && passed.effect === 'read' && !FORWARDS.test(line.text)) { remote = true; continue; }
          if (!inner?.reads || actsAnyway(seg, inner.reads.unless)) return null;
          if (inner.reads.remote) remote = true;
          // `npm run x -- --apply` reaches the script inside.
          for (const u of inner.reads.unless) unless.add(u);
          continue;
        }
        if (seg.scope === 'local' && !/^(?:kubectl|kubectx|kubens|gcloud|az|firebase|vercel|supabase|heroku|doctl)$/.test(family(seg.program))) continue;
        return null;
      }
    }
  }
  for (const dep of r.deps) {
    const inner = know.runnable([dep]);
    if (!inner?.reads || inner.reads.unless.length > 0) return null;
    if (inner.reads.remote) remote = true;
  }
  return { unless: [...unless], remote };
}

const PASS_TO = new Set([
  'terraform', 'goose', 'dbmate', 'flyway', 'alembic', 'psql', 'mysql', 'mongosh', 'redis-cli', 'kubectl', 'helm', 'helmfile', 'aws', 'gcloud', 'gsutil', 'bq',
  'az', 'heroku', 'fly', 'kamal', 'pulumi', 'cdk', 'serverless', 'wrangler', 'dbt', 'prisma', 'rails', 'manage.py', 'artisan', 'migrate', 'atlas', 'doctl', 'ansible',
]);

/** A script that picks an environment and hands the rest of its arguments to one tool. */
function passesTo(r: Runnable): { as: string; skip: number } | null {
  if (r.entryPoint || r.code || !r.command.startsWith('./')) return null;
  const tools = new Set<string>();
  let skip = -1;
  for (const line of r.body.lines) {
    // The argument in the verb's place: `goose … "$cmd"`, `terraform "$@"`.
    const last = /["']?\$(?:\{?([@*]|[A-Za-z_]\w*|[1-9])(?::(\d))?\}?)["']?\s*$/.exec(line.text);
    const name = last?.[1] ?? '';
    const param = /^[@*1-9]$/.test(name) ? null : r.body.params.find((p) => p.name === name);
    const at = name === '@' || name === '*' ? (last?.[2] ? Number(last[2]) : (r.body.shifts ?? 0) + 1) : /^[1-9]$/.test(name) ? Number(name) + (r.body.shifts ?? 0) : param?.at;
    for (const seg of segmentsOf(line.text)) {
      if (!seg.program || seg.inert) continue;
      const tool = family(seg.program);
      if (at != null && PASS_TO.has(tool) && seg.effect !== 'run') {
        const bare = segmentsOf(line.text.slice(0, last?.index ?? 0))[0];
        // A verb already written in the script is the script's own choice.
        if (bare && /^(?:deploy|change|destroy)$/.test(bare.effect)) return null;
        tools.add(seg.program);
        if (skip >= 0 && skip !== at - 1) return null;
        skip = at - 1;
      } else if (seg.effect !== 'read' && seg.scope !== 'local') return null;
    }
  }
  const as = [...tools][0];
  return tools.size === 1 && as && skip >= 0 ? { as, skip } : null;
}

const IMAGE_PUSH = /^(?:sudo\s+)?(?:(?:docker|podman|nerdctl|buildah)\s+(?:(?:image|manifest)\s+)?push\b|(?:docker\s+)?(?:buildx\s+)?(?:build|bake)\b.*--push\b|(?:crane|oras|skopeo|ko|jib)\s)/;
const DEPLOY_NAME = /(?:^|[:._-])(?:deploy|release|ship|publish|rollout|promote|golive|go-live|upload)(?:$|[:._-])/i;

function innerShips(know: Knowledge, seg: CommandSegment): boolean {
  return (know.runnable(runKeysOf(seg)) as Judged | null)?.ships === true;
}

// Settings that say how something is built or logged, not where it lands.
const NOT_A_PLACE = /^(?:node_env|babel_env|log\w*|level|mode|format|locale|lang\w*|timezone|tz|currency|help|description|desc|message|title|label|action|type|status|state|kind|method|role|user\w*|color|theme|version|reason|source|unknown)$/i;
const PLACE = /env|stage|target|bucket|topic|queue|dataset|table|namespace|context|zone|domain|endpoint|url|cluster|site|profile|tenant|portal|region|deploy|host|project|account|app|db|database|channel|connection|warehouse|instance|server|remote|destination|dest|workspace|store|realm|where|flag|scope/i;

/** Which side a value written into a program is on. Plain environment words count only where a place is named. */
function sideOf(f: Fallback, know: Knowledge, place: boolean): Tier | null {
  const v = f.value.trim();
  if (/^--(?:remote|prod|production|linked)$/.test(v)) return 'prod';
  if (/^--(?:local|dry-run|preview)$/.test(v)) return 'dev';
  if (!v || /\s/.test(v) || NOT_A_PLACE.test(f.name)) return null;
  const low = v.toLowerCase();
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@\s]*@)?(\[[^\]]+\]|[^/:?#\s]*)(.*)$/i.exec(v);
  if (url) {
    const host = (url[1] ?? '').toLowerCase();
    if (isLocalHost(host)) return 'dev';
    const t = know.hostTier(host) ?? know.tierOf(host);
    if (t) return t;
  }
  const whole = know.tierOf(low);
  const plain = /^[a-z][a-z0-9]*$/.test(low);
  // A word this repository made up for an environment (`r1`, `ward`) says it wherever it stands.
  if (whole && (!plain || place || PLACE.test(f.name) || (!isOrdinaryWord(low) && !tierOfLabel(low)) || /^(?:production|prod|staging)$/.test(low))) return whole;
  if (/^(?:production|prod)$/.test(low)) return 'prod';
  if (plain) return place || PLACE.test(f.name) ? tierOfLabel(low, PLACE.test(f.name)) : null;
  for (const piece of low.split(/[/\\:@=,;]+/)) {
    const t = piece.length >= 5 && /[-_.\d]/.test(piece) ? know.tierOf(piece) ?? labelInName(piece)?.tier : null;
    if (t) return t;
    // `warehouse.sales.daily`: the account or project in front.
    const head = piece.split('.')[0] ?? '';
    const h = head !== piece && /[-_\d]/.test(head) && head.length >= 5 ? know.tierOf(head) : null;
    if (h) return h;
  }
  return null;
}

/** What a program works on when it is run with no arguments: its default target, or the one target written into it. */
function codeTarget(code: NonNullable<Runnable['code']>, know: Knowledge): { value: string; line: number; chosen: boolean } | null {
  let safe = false;
  for (const f of code.fallbacks) {
    const t = sideOf(f, know, f.name === '')
      ?? (code.aliases?.get(f.value) ?? []).map((value) => sideOf({ ...f, value }, know, false)).find((x) => x != null) ?? null;
    if (t === 'prod') return { value: f.value, line: f.line, chosen: true };
    if (t) safe = true;
  }
  if (safe) return null;
  let found: Fallback | null = null;
  for (const l of code.literals) {
    const v = l.value.toLowerCase();
    if (/^[a-z]+$/.test(v) || v.length < 5) continue;
    const t = sideOf(l, know, false);
    // It knows several places: which one is the caller's choice.
    if (t && t !== 'prod') return null;
    if (t === 'prod') found ??= l;
  }
  return found ? { value: found.value, line: found.line, chosen: false } : null;
}

const READS_ENV = /^(?:\.|source)\s|\b(?:source|set -a|export \$\(|dotenv|sed|grep|awk|cat)\b[^\n]*\.env/;

/** The env file a line reads, with the environment it is for. */
function envFileNamed(text: string, know: Knowledge): { path: string; tier: Tier } | null {
  for (const m of text.matchAll(/(?:^|[\s"'=(])((?:[\w.@-]+\/)*(?:\.env(?:[.-][\w.-]+)?|[\w-]+\.env))(?=$|[\s"');])/g)) {
    const path = m[1] ?? '';
    const tier = know.envFileTier(path);
    if (tier) return { path, tier };
  }
  return null;
}

/** The dry runs a wrapper passes on: `npm run tidy -- --list` hands `--list` to the script it starts. */
function wrapperDry(r: Runnable, know: Knowledge): string[] {
  const lines = r.body.lines;
  const last = lines[lines.length - 1];
  if (!last || lines.length > 12 || r.code) return [];
  // npm and composer append what they are given; elsewhere the text says where it goes.
  const appends = /^(?:script|composer):/.test(r.keys[0] ?? '');
  const tail = /["']?\$(?:\{?([@*]|[A-Za-z_]\w*)\}?)["']?\s*$/.exec(last.text)?.[1];
  if (!appends && !(tail && (/^[@*]$/.test(tail) || r.body.params.some((p) => p.name === tail)))) return [];
  const segs = segmentsOf(last.text).filter((s) => s.program && !s.inert);
  const seg = segs[segs.length - 1];
  if (!seg) return [];
  // Anything that acts before it acts with the flag too.
  for (const line of lines) for (const s of segmentsOf(line.text)) {
    if (line === last && s.raw === seg.raw) continue;
    const v = judge(s, know);
    if (v.reach !== 'none') return [];
  }
  const inner = know.runnable(runKeysOf(seg)) as Judged | null;
  return inner ? inner.dry ?? [] : toolDryFlags(family(seg.program));
}

function judgeOne(r: Runnable, know: Knowledge): Judged {
  const verdict: Judged = { runnable: r, deploys: false, scoped: false, unknown: false, runs: null, note: '', ships: false };
  if (r.told?.asksWhere) return { ...verdict, scoped: true, note: r.told.note };
  if (r.told) return { ...verdict, deploys: true, ships: r.told.ships, note: r.told.note };
  verdict.reads = r.proof ?? proveShell(r, know);
  if (verdict.reads && verdict.reads.unless.length === 0) {
    verdict.note = 'Every command in it only reads or stays on this machine.';
    return verdict;
  }
  verdict.pass = passesTo(r);
  verdict.dry = r.dry?.length ? r.dry : wrapperDry(r, know);
  if (r.entryPoint) {
    verdict.scoped = true;
    verdict.note = 'A framework entry point: it acts on whichever environment is selected.';
    return verdict;
  }
  const label = nameTier(r.name);
  // `. ops/env/main.env`, `$(sed … .env.eu1)`: what follows works where that file points.
  let sourced: { path: string; tier: Tier } | null = null;
  for (const p of r.body.params) if (p.fallback && /\$\(/.test(p.fallback)) sourced ??= envFileNamed(p.fallback, know);
  let onlyImage = true;
  let landsSafe: string | null = null;
  let maybeDeploy: { text: string; line: number } | null = null;
  let maybeChange: { text: string; line: number } | null = null;

  for (const line of r.body.lines.slice(0, 300)) {
    const param = usesParam(line.text, r.body) || (r.body.forwardsArgs && /\$@|\$\*/.test(line.text));
    const text = param ? withDefaults(line.text, r.body.params) : line.text;
    const all = segmentsOf(text);
    if (READS_ENV.test(text) && !line.conditional) sourced = envFileNamed(text, know) ?? sourced;
    for (const seg of all) {
      if (boxed(seg, all)) continue;
      const own = judge(seg, know);
      const v: Verdict = sourced && (own.reach === 'env' || own.reach === 'change?' || own.reach === 'deploy?' || (own.reach === 'none' && seg.scope === 'env' && seg.effect === 'unknown'))
        ? { reach: sourced.tier === 'prod' ? 'prod' : 'safe', by: sourced.path } : own;
      const shown = trim(seg.raw || text, 110);
      if (v.reach === 'prod' && !IMAGE_PUSH.test(seg.raw)) onlyImage = false;
      if (v.reach === 'safe' && seg.scope === 'remote' && (seg.effect === 'deploy' || seg.effect === 'change') && !line.conditional) landsSafe ??= v.by ?? shown;
      // An arm that names a thing to do, not a place to do it in.
      const action = line.conditional && line.arm != null && /^[a-z][a-z-]{1,20}(?:\|[a-z-]+)*$/i.test(line.arm)
        && !line.arm.split('|').some((a) => tierOfLabel(a.toLowerCase(), true) ?? know.tierOf(a.toLowerCase()));
      if (v.reach === 'prod') {
        if (action && !verdict.deploys) {
          // `sync up`, `db.sh reset`: the argument picks what to do, not where.
          verdict.deploys = true;
          verdict.runs = shown;
          verdict.line = line.line;
          verdict.note = `Runs ${shown} when called with ${(line.arm ?? '').split('|')[0]}.`;
        } else if (line.conditional) {
          verdict.scoped = true;
          verdict.note ||= `Runs ${shown} when the caller selects ${line.arm ?? 'that branch'}.`;
        } else {
          if (param) verdict.scoped = true;
          if (!verdict.deploys) {
            verdict.deploys = true;
            verdict.ships = seg.effect === 'deploy' || family(seg.program) === 'git' || (seg.effect === 'run' && know.runnable(runKeysOf(seg))?.deploys === true && innerShips(know, seg));
            verdict.runs = shown;
            verdict.line = line.line;
            verdict.note = param
              ? `Runs ${shown} when no other environment is given.`
              : `Runs ${shown}.`;
          }
        }
      } else if (v.reach === 'env') {
        verdict.scoped = true;
        verdict.note ||= `Runs ${shown}, which acts on whichever environment is selected.`;
      } else if (v.reach === 'deploy?' && (!line.conditional || action)) {
        maybeDeploy ??= { text: shown, line: line.line };
        if (param) verdict.scoped = true;
      } else if (v.reach === 'change?' && (!line.conditional || action)) {
        maybeChange ??= { text: shown, line: line.line };
        if (param) verdict.scoped = true;
      } else if ((v.reach === 'safe' || v.reach === 'none') && param && seg.effect !== 'read'
        && (seg.scope === 'remote' || seg.scope === 'env' || (seg.effect === 'run' && know.runnable(runKeysOf(seg)) != null))) {
        // The caller's choice decides where this goes.
        if (v.reach === 'safe' || seg.scope !== 'local') {
          verdict.scoped = true;
          verdict.note ||= `Runs ${shown} against the environment the caller names.`;
        }
      }
    }
  }

  // One registry holds the images of every environment: where the task rolls them out says where it goes.
  if (verdict.deploys && onlyImage && landsSafe) {
    verdict.deploys = false;
    verdict.ships = false;
    verdict.runs = null;
    verdict.note = `Ships to ${landsSafe}.`;
  }

  if (r.code && (r.code.reachesOut || r.body.lines.some((l) => segmentsOf(l.text).some((x) => isReaching(x))))) {
    if (r.code.followsEnv) {
      verdict.scoped = true;
      verdict.note ||= 'Reads its target from the environment or its arguments.';
    }
    const hit = label === 'staging' || label === 'dev' || verdict.deploys ? null : codeTarget(r.code, know);
    if (hit) {
      verdict.deploys = true;
      verdict.runs = null;
      verdict.line = hit.line;
      verdict.note = hit.chosen ? `Works on ${hit.value} when no other target is given.` : `Works on ${hit.value}, which is written into it.`;
    }
  }

  if (r.code?.data && know.envIsProduction && !verdict.deploys && label !== 'staging' && label !== 'dev') {
    verdict.deploys = true;
    verdict.note = `Opens the database the environment names, and ${know.envIsProduction}`;
  }

  if (!verdict.deploys && label !== 'staging' && label !== 'dev') {
    const guess: { text: string; line: number } | null = maybeDeploy ?? maybeChange;
    if (guess) {
      verdict.deploys = true;
      verdict.ships = maybeDeploy != null;
      verdict.runs = guess.text;
      verdict.line = guess.line;
      verdict.note = `Runs ${guess.text}; nothing in the repository marks its target as anything but production.`;
    }
  }
  if (r.asks && !verdict.deploys) {
    verdict.deploys = true;
    verdict.note = r.asks;
  }
  if (!verdict.deploys && (maybeDeploy || maybeChange)) verdict.unknown = true;
  if (verdict.deploys && DEPLOY_NAME.test(r.name)) verdict.ships = true;
  return verdict;
}

export function judgeRunnables(runnables: Runnable[], base: Omit<Knowledge, 'runnable'>): { verdicts: Map<Runnable, Judged>; full: Knowledge } {
  const byKey = new Map<string, Runnable>();
  // Packages of one workspace share script names: `sweep` in one, `build` in all of them.
  const every = new Map<string, Runnable[]>();
  for (const r of runnables) for (const k of r.keys) {
    if (!byKey.has(k)) byKey.set(k, r);
    every.set(k, [...(every.get(k) ?? []), r]);
  }
  let verdicts = new Map<Runnable, Judged>();
  let self: Runnable | null = null;
  const know: Knowledge = {
    ...base,
    runnable(keys: string[]): RunnableVerdict | null {
      const dir = self ? dirName(self.file) : '';
      const near = dir ? keys.filter((k) => k.startsWith('file:')).map((k) => `file:${joinPath(dir, k.slice(5)).toLowerCase()}`) : [];
      for (const k of [...near, ...keys]) {
        // The enforcer sees the same key for each, so the one that ships speaks for all.
        const list = (every.get(k) ?? []).filter((r) => r !== self || (every.get(k)?.length ?? 0) === 1);
        if (list.length === 0) continue;
        const known = list.map((r) => verdicts.get(r)).filter((v): v is Judged => v != null);
        return known.find((v) => v.deploys) ?? known.find((v) => v.scoped) ?? known[0] ?? { deploys: false, scoped: false, unknown: false };
      }
      return null;
    },
  };
  for (let round = 0; round < 8; round += 1) {
    const next = new Map<Runnable, Judged>();
    let changed = false;
    for (const r of runnables) {
      self = r;
      const v = judgeOne(r, know);
      self = null;
      // Prerequisites and hooks run with it.
      for (const dep of r.deps) {
        const d = byKey.get(dep);
        const dv = d ? verdicts.get(d) : undefined;
        if (!d || !dv) continue;
        if (dv.deploys && !v.deploys) {
          v.deploys = true;
          v.ships = dv.ships;
          v.reads = null;
          v.runs = dv.runs ?? d.command;
          v.note = `Runs ${d.command} first, which ${lower(dv.note)}`;
        }
        if (dv.scoped) v.scoped = true;
      }
      const before = verdicts.get(r);
      if (!before || before.deploys !== v.deploys || before.scoped !== v.scoped || before.unknown !== v.unknown || !before.reads !== !v.reads || before.ships !== v.ships || (before.dry?.length ?? 0) !== (v.dry?.length ?? 0)) changed = true;
      // Keep the innermost command as what it "runs".
      if (v.deploys && v.runs) {
        const inner = segmentsOf(v.runs).map((s) => byKey.get(runKeysOf(s)[0] ?? '')).find(Boolean);
        const iv = inner ? verdicts.get(inner) : undefined;
        if (inner && iv && iv.deploys && iv.runs && inner !== r) {
          v.note = `Runs ${inner.command}, which runs ${iv.runs}.`;
          v.runs = iv.runs;
        }
      }
      next.set(r, v);
    }
    verdicts = next;
    if (!changed) break;
  }
  return { verdicts, full: know };
}

function lower(note: string): string {
  return note ? `${note.charAt(0).toLowerCase()}${note.slice(1)}` : 'ships to production.';
}

export function evidenceFor(j: Judged): Evidence {
  const ev: Evidence = { file: j.runnable.file, note: j.note || 'Reaches production.' };
  const line = j.runnable.line ?? j.line;
  if (line != null) ev.line = line;
  return ev;
}
