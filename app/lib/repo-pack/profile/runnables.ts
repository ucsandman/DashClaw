// Scripts, tasks and package scripts: everything in the repository that has a
// name and a body of commands. Finds them, reads their bodies, and decides for
// each whether it ships to production, follows the selected environment, or
// stays on the developer's machine.

import type { CommandSegment } from '../../guard/command-analysis.types';
import type { DigestFile, Evidence } from '../types';
import { gatherNames, judge, runKeysOf, scriptKey, type Knowledge, type RunnableVerdict } from './commands';
import { asArray, asString, isRecord, readJson, readYaml } from './formats';
import { tierOfLabel, tierOfVarName, type Tier } from './labels';
import { baseName, normPath, type Scan } from './scan';
import { readScript, segmentsOf, usesParam, withDefaults, type ScriptBody } from './shell';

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
  code?: { reachesOut: boolean; defaultStage: string | null; followsEnv: boolean };
  /** A framework entry point (`bin/rails`, `manage.py`): always follows the environment. */
  entryPoint?: boolean;
}

export interface Judged extends RunnableVerdict {
  runnable: Runnable;
  /** The command that decided it. */
  runs: string | null;
  note: string;
  line?: number;
}

// ── reading the files ───────────────────────────────────────────────────────

const SHELL_EXT = /\.(?:sh|bash|zsh)$/i;
const CODE_EXT = /\.(?:js|mjs|cjs|ts|mts|py|rb)$/i;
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

function fromMakefile(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const lines = scan.lines(file);
  const preamble: string[] = [];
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
  const dir = normPath(file.path).split('/').slice(0, -1).join('/');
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
      if (cmd && !cmd.startsWith('#')) current.recipe.push(cmd.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g, '${$1}'));
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    flush();
    if (/^(?:set|import|mod|alias|export)\b/.test(trimmed) && !/^export\s+\w+\s*:=/.test(trimmed)) continue;
    const assign = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_-]*)\s*:=\s*(.*)$/.exec(trimmed);
    if (assign) {
      const value = (assign[2] ?? '').trim().replace(/^["']|["']$/g, '');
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

function fromTaskfile(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const doc = readYaml(file.content);
  if (!isRecord(doc) || !isRecord(doc.tasks)) return;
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
      if (d) deps.push(`task:${d.toLowerCase()}`);
    }
    const cmds: string[] = [];
    for (const cmd of asArray(task.cmds ?? task.cmd)) {
      const text = asString(cmd) ?? (isRecord(cmd) ? asString(cmd.cmd) : null);
      if (text) cmds.push(taskText(text));
      else if (isRecord(cmd) && asString(cmd.task)) cmds.push(`task ${asString(cmd.task)}`);
    }
    if (cmds.length === 0 && deps.length === 0) continue;
    out.push({
      command: `task ${name}`,
      keys: [`task:${name.toLowerCase()}`],
      name,
      file: file.path,
      line: scan.lineOf(file, `${name}:`),
      body: readScript([...preamble, ...own, ...cmds].join('\n')),
      deps,
    });
  }
}

// Calls that hand a command line to a shell, in JavaScript, Python and Ruby.
const EXEC_CALL = /(?:execSync|execFileSync|spawnSync|spawn|execa(?:\.command|Sync)?|exec|\$|sh|system|run|check_call|check_output|call|popen|Popen|local|sudo|shell|c\.run|ctx\.run|context\.run|conn\.run|connection\.run)\s*\(?\s*(?:f|r|rf|fr)?(["'`])((?:\\.|(?!\1)[^\\\n])+)\1/g;
const EXEC_ARRAY = /(?:run|spawn|spawnSync|execFile|execFileSync|check_call|check_output|call|Popen|execa)\s*\(\s*(?:["'`]([\w./-]+)["'`]\s*,\s*)?\[((?:\s*["'`][^"'`\n]*["'`]\s*,?)+)\]/g;
const KNOWN_CLI = /^(?:npx\s+|bundle exec\s+|poetry run\s+)?(?:fly|flyctl|vercel|netlify|heroku|kamal|cap|wrangler|firebase|supabase|serverless|sls|sst|sam|cdk|terraform|tofu|pulumi|kubectl|helm|helmfile|kustomize|skaffold|gcloud|gsutil|bq|aws|az|doctl|ssh|scp|rsync|railway|eas|neonctl|git push|docker push|docker compose|npm publish|npm run|pnpm|yarn|make|prisma|drizzle-kit|knex|sequelize|typeorm|alembic|psql|mysql|mongosh|pg_dump|pg_restore|dbt|twine|cargo publish|gh release|gh workflow|ansible-playbook|python manage\.py|bin\/rails|rails|rake|php artisan|curl)\b/;

function execLines(content: string): Array<{ text: string; line: number }> {
  const out: Array<{ text: string; line: number }> = [];
  const lineAt = (index: number) => content.slice(0, index).split('\n').length;
  const push = (text: string, index: number) => {
    const t = text
      .replace(/\$\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\}/g, (_w, n: string) => `\${${n.split('.').pop() ?? n}}`)
      .replace(/#\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\}/g, (_w, n: string) => `\${${n.split('.').pop() ?? n}}`)
      .replace(/(?<!\$)\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}/g, '${$1}')
      .replace(/\\(["'`])/g, '$1')
      .trim();
    if (t.length >= 3 && KNOWN_CLI.test(t) && !out.some((o) => o.text === t)) out.push({ text: t, line: lineAt(index) });
  };
  for (const m of content.matchAll(EXEC_CALL)) push(m[2] ?? '', m.index ?? 0);
  for (const m of content.matchAll(EXEC_ARRAY)) {
    const words = [...(m[2] ?? '').matchAll(/["'`]([^"'`\n]*)["'`]/g)].map((w) => w[1] ?? '');
    push([m[1] ?? '', ...words].filter(Boolean).join(' '), m.index ?? 0);
  }
  return out.slice(0, 60);
}

const REACHES_OUT = /@aws-sdk\/|\baws-sdk\b|\bboto3\b|google[-.]cloud|@google-cloud\/|\bgoogleapis\b|@prisma\/client|PrismaClient|drizzle-orm|\bknex\b|\bsequelize\b|\btypeorm\b|\bmongoose\b|\bmongodb\b|from ['"]pg['"]|require\(['"]pg['"]\)|\bmysql2?\b|\bioredis\b|from ['"]redis['"]|@supabase\/supabase-js|firebase-admin|from ['"]stripe['"]|require\(['"]stripe['"]\)|\bpsycopg2?\b|\bsqlalchemy\b|\bpymongo\b|django\.setup|ActiveRecord|\bSequel\b|@neondatabase\/|@vercel\/postgres|@planetscale\/|@libsql\/|@upstash\/|\basyncpg\b|\bclickhouse\b|\bsnowflake\b|\bbigquery\b|\belasticsearch\b|\bpostgres\(/i;
const FOLLOWS_ENV = /process\.env\b|os\.environ|os\.getenv|ENV\[|ENV\.fetch|dotenv|import\.meta\.env|Deno\.env|argv|sys\.argv|ARGV|argparse|commander|yargs|minimist|parseArgs/;
const DEFAULT_STAGE = /\b(?:stage|env|environment|target|deploy_env|app_env)\w*\s*(?:=|:)[^\n;]{0,140}?(?:\?\?|\|\||:|\bor\b|\belse\b|,)\s*["']([A-Za-z][A-Za-z0-9_-]{1,20})["']/gi;

function readCode(content: string): NonNullable<Runnable['code']> {
  let defaultStage: string | null = null;
  for (const m of content.matchAll(DEFAULT_STAGE)) {
    const label = (m[1] ?? '').toLowerCase();
    if (tierOfLabel(label, true)) {
      defaultStage = label;
      break;
    }
  }
  return { reachesOut: REACHES_OUT.test(content), followsEnv: FOLLOWS_ENV.test(content), defaultStage };
}

function fromScriptFile(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const path = normPath(file.path);
  const bang = shebang(file.content);
  const shell = SHELL_EXT.test(path) || /\b(?:ba|z|da|k)?sh\b/.test(bang);
  const code = !shell && (CODE_EXT.test(path) || /\b(?:node|python3?|ruby|deno|bun|tsx)\b/.test(bang));
  if (!shell && !code) return;
  if (!SCRIPT_DIR.test(`${path}`) && path.includes('/') && !bang) return;
  const base = baseName(path);
  if (shell) {
    out.push({
      command: `./${path}`,
      keys: [scriptKey(path)],
      name: base,
      file: file.path,
      body: readScript(file.content),
      deps: [],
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
  const lines = execLines(file.content).map((l) => ({ text: l.text, line: l.line, conditional: false, arm: null }));
  const runner = /\.(?:ts|mts)$/.test(path) ? 'tsx' : /\.(?:js|mjs|cjs)$/.test(path) ? 'node' : /\.py$/.test(path) ? 'python' : /\.rb$/.test(path) ? 'ruby' : '';
  const params = [...new Set(lines.flatMap((l) => [...l.text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1] ?? '')))].map((name) => ({ name, fallback: null }));
  out.push({
    command: runner ? `${runner} ${path}` : `./${path}`,
    keys: [scriptKey(path)],
    name: base,
    file: file.path,
    body: { lines, params, forwardsArgs: false },
    deps: [],
    code: readCode(file.content),
  });
}

function fromRake(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const lines = scan.lines(file);
  const ns: Array<{ name: string; indent: number }> = [];
  let current: { name: string; line: number; indent: number; body: string[]; env: boolean } | null = null;
  const flush = () => {
    if (!current) return;
    const c = current;
    current = null;
    const texts = execLines(c.body.join('\n')).map((l) => l.text);
    if (texts.length === 0 && !c.env) return;
    out.push({
      command: `rake ${c.name}`,
      keys: [`rake:${c.name.toLowerCase()}`],
      name: c.name,
      file: file.path,
      line: c.line,
      body: readScript(texts.join('\n')),
      deps: [],
      code: c.env ? { reachesOut: true, followsEnv: true, defaultStage: null } : undefined,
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
    const texts = execLines(block).map((l) => l.text);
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

function fromMixExs(scan: Scan, file: DigestFile, out: Runnable[]): void {
  const aliases = /defp?\s+aliases\b[\s\S]*?\[([\s\S]*?)\n\s*\]\s*\n\s*end/.exec(file.content);
  if (!aliases) return;
  for (const m of (aliases[1] ?? '').matchAll(/["']?([A-Za-z_][\w.]*)["']?:\s*\[([^\]]*)\]/g)) {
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
      else if (base === 'justfile' || base === '.justfile') fromJustfile(scan, file, out);
      else if (/^taskfile(?:\.dist)?\.ya?ml$/.test(base)) fromTaskfile(scan, file, out);
      else if (base === 'rakefile' || /\.rake$/.test(base)) fromRake(scan, file, out);
      else if (base === 'tasks.py' && !path.includes('/')) fromPythonTasks(scan, file, out);
      else if (base === 'fabfile.py') fromPythonTasks(scan, file, out);
      else if (base === 'mix.exs') fromMixExs(scan, file, out);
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
          });
          if (group.length > 1) scan.groups.push(group);
          noteTools(scan, seg, r);
        }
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

const DEPLOY_NAME = /(?:^|[:._-])(?:deploy|release|ship|publish|rollout|promote|golive|go-live|upload)(?:$|[:._-])/i;

function judgeOne(r: Runnable, know: Knowledge): Judged {
  const verdict: Judged = { runnable: r, deploys: false, scoped: false, unknown: false, runs: null, note: '' };
  if (r.entryPoint) {
    verdict.scoped = true;
    verdict.note = 'A framework entry point: it acts on whichever environment is selected.';
    return verdict;
  }
  const label = nameTier(r.name);
  let maybeDeploy: { text: string; line: number } | null = null;
  let maybeChange: { text: string; line: number } | null = null;

  for (const line of r.body.lines.slice(0, 300)) {
    const param = usesParam(line.text, r.body) || (r.body.forwardsArgs && /\$@|\$\*/.test(line.text));
    const text = param ? withDefaults(line.text, r.body.params) : line.text;
    for (const seg of segmentsOf(text)) {
      const v = judge(seg, know);
      const shown = trim(seg.raw || text, 110);
      if (v.reach === 'prod') {
        if (line.conditional) {
          verdict.scoped = true;
          verdict.note ||= `Runs ${shown} when the caller selects ${line.arm ?? 'that branch'}.`;
        } else {
          if (param) verdict.scoped = true;
          if (!verdict.deploys) {
            verdict.deploys = true;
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
      } else if (v.reach === 'deploy?' && !line.conditional) {
        maybeDeploy ??= { text: shown, line: line.line };
        if (param) verdict.scoped = true;
      } else if (v.reach === 'change?' && !line.conditional) {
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

  if (r.code) {
    if (r.code.reachesOut && r.code.followsEnv) {
      verdict.scoped = true;
      verdict.note ||= 'Reads its target from the environment or its arguments.';
      const stage = r.code.defaultStage;
      if (stage && (know.tierOf(stage) ?? tierOfLabel(stage, true)) === 'prod' && !verdict.deploys) {
        verdict.deploys = true;
        verdict.runs = null;
        verdict.note = `Defaults to ${stage} when no environment is given.`;
      }
    }
  }

  if (!verdict.deploys && label !== 'staging' && label !== 'dev') {
    const guess: { text: string; line: number } | null = maybeDeploy ?? (maybeChange && (label === 'prod' || DEPLOY_NAME.test(r.name)) ? maybeChange : null);
    if (guess) {
      verdict.deploys = true;
      verdict.runs = guess.text;
      verdict.line = guess.line;
      verdict.note = `Runs ${guess.text}; nothing in the repository marks its target as anything but production.`;
    }
  }
  if (!verdict.deploys && (maybeDeploy || maybeChange)) verdict.unknown = true;
  return verdict;
}

export function judgeRunnables(runnables: Runnable[], base: Omit<Knowledge, 'runnable'>): { verdicts: Map<Runnable, Judged>; full: Knowledge } {
  const byKey = new Map<string, Runnable>();
  for (const r of runnables) for (const k of r.keys) if (!byKey.has(k)) byKey.set(k, r);
  let verdicts = new Map<Runnable, Judged>();
  const know: Knowledge = {
    ...base,
    runnable(keys: string[]): RunnableVerdict | null {
      for (const k of keys) {
        const r = byKey.get(k);
        if (!r) continue;
        const v = verdicts.get(r);
        return v ?? { deploys: false, scoped: false, unknown: false };
      }
      return null;
    },
  };
  for (let round = 0; round < 8; round += 1) {
    const next = new Map<Runnable, Judged>();
    let changed = false;
    for (const r of runnables) {
      const v = judgeOne(r, know);
      // Prerequisites and hooks run with it.
      for (const dep of r.deps) {
        const d = byKey.get(dep);
        const dv = d ? verdicts.get(d) : undefined;
        if (!d || !dv) continue;
        if (dv.deploys && !v.deploys) {
          v.deploys = true;
          v.runs = dv.runs ?? d.command;
          v.note = `Runs ${d.command} first, which ${lower(dv.note)}`;
        }
        if (dv.scoped) v.scoped = true;
      }
      const before = verdicts.get(r);
      if (!before || before.deploys !== v.deploys || before.scoped !== v.scoped || before.unknown !== v.unknown) changed = true;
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
