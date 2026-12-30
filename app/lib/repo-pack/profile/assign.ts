// Settings written in code: knexfile.js, runtime.exs, deploy.php, sst.config.ts,
// a Jenkinsfile, a deploy script's constants. Not a parser for any of those
// languages: it reads `key: "value"`, `key = "value"` and `host("value")` line by
// line, and remembers which blocks are open around each, because the block often
// carries the environment (`production: {`, `if config_env() == :prod do`).

import { labelInName, tierOfLabel, type Tier } from './labels';

export interface Setting {
  key: string;
  value: string;
  line: number;
  /** Words of the blocks around it, outermost first. */
  blocks: string[];
}

interface Block { label: string; close: string; indent: number }

const KEYED = /["']?([A-Za-z_][\w.-]*)["']?\s*(?:=>|:(?!:)|=(?![=>]))\s*(?:[A-Za-z_][\w.]*\(\s*)?(?:f|r|b)?(["'`])((?:\\.|(?!\2)[^\\\n]){1,300})\2/g;
// `set('repository', 'x')`, `host('x')`, `server "x"`, `:hostname, "x"`
const CALLED = /(?<![\w/.@:-])(set|add|env|put|option|host|hosts|server|role|domain|url|profile|bucket|app|application|endpoint|remote)(?![\w-])\s*\(?\s*:?["']?([\w./@:-]+)["']?\s*(?:,\s*["']([^"'\n]+)["'])?/g;

// `const app = spawn('npm', …)`, `const db = require('pg')`: the text is what is run or loaded, not a name.
const NOT_A_VALUE = /[=:]\s*(?:await\s+)?(?:[\w.]*\.)?(?:spawn|fork|exec|require|import|fetch|open|read|join|resolve|print|log|echo|error|warn|info|use[A-Z]|query|select|find|create[A-Z]|connect)\w*\(/;
// `… AND t.table_name = 'x'` compares, it sets nothing.
const COMPARES = /\b(?:AND|OR|WHERE|ON|HAVING|WHEN|NOT)\s+$/;

/** Which characters of a line stand inside a quoted text. */
function insideText(line: string): boolean[] {
  const out: boolean[] = [];
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? '';
    out.push(quote !== '' && ch !== quote);
    if (quote) { if (ch === '\\') { out.push(true); i += 1; } else if (ch === quote) quote = ''; } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
  }
  return out;
}

function words(label: string): string[] {
  return label.toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean);
}

/** The environment the open blocks speak for, the innermost first. */
export function tierOfBlocks(blocks: string[], label: (w: string) => Tier | null = () => null): Tier | null {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    // `stage('Deploy')` is a step of a pipeline, not the staging environment.
    const text = (blocks[i] ?? '').replace(/\bstages?\s*(?=\(|$)/g, '');
    if (/!=|\bnot\b|\bunless\b|\belse\b/.test(text)) continue;
    const tiers = new Set(words(text).map((w) => tierOfLabel(w) ?? label(w) ?? labelInName(w)?.tier ?? null).filter((t): t is Tier => t != null));
    if (tiers.size === 1) return [...tiers][0] ?? null;
  }
  return null;
}

/** Every setting in a piece of code, with the blocks it sits in. */
export function settingsIn(text: string, language: 'py' | 'end' | 'brace'): Setting[] {
  const out: Setting[] = [];
  const stack: Block[] = [];
  const lines = text.split(/\r?\n/).slice(0, 4000);
  for (let i = 0; i < lines.length && out.length < 2000; i += 1) {
    const line = lines[i] ?? '';
    const code = line.trim();
    if (!code || /^(?:#(?!\{)|\/\/|\*|--)/.test(code)) continue;
    const indent = line.length - line.trimStart().length;
    if (language === 'py') while (stack.length > 0 && stack[stack.length - 1]?.close === 'indent' && (stack[stack.length - 1]?.indent ?? 0) >= indent) stack.pop();
    if (language === 'end' && /^end\b/.test(code)) {
      while (stack.length > 0 && stack[stack.length - 1]?.close !== 'end') stack.pop();
      stack.pop();
      continue;
    }
    // Leading closers belong to the block above, not to what follows on the line.
    let lead = 0;
    while (/[}\])]/.test(code[lead] ?? '')) { if (stack[stack.length - 1]?.close === code[lead]) stack.pop(); lead += 1; }
    const rest = code.slice(lead);
    // One line can open a block and set keys in it: `production: { host: 'x' }`.
    const own: Block[] = [];
    const text = insideText(rest);
    let quote = '';
    let start = 0;
    const flush = (end: number) => {
      const part = rest.slice(start, end);
      const blocks = [...stack, ...own].map((b) => b.label).filter(Boolean);
      for (const m of part.matchAll(KEYED)) {
        if (NOT_A_VALUE.test(m[0]) || COMPARES.test(part.slice(Math.max(0, (m.index ?? 0) - 12), m.index ?? 0))) continue;
        out.push({ key: m[1] ?? '', value: m[3] ?? '', line: i + 1, blocks });
      }
      for (const m of part.matchAll(CALLED)) {
        // `log('Start the app locally.')` calls `log`, not `app`.
        if (text[start + (m.index ?? 0)]) continue;
        if (m[3] != null) out.push({ key: m[2] ?? '', value: m[3], line: i + 1, blocks });
        else if (m[2] && /[."@]|\w-\w/.test(m[2])) out.push({ key: m[1] ?? '', value: m[2], line: i + 1, blocks });
      }
      start = end;
    };
    for (let c = 0; c < rest.length; c += 1) {
      const ch = rest[c] ?? '';
      if (quote) { if (ch === '\\') c += 1; else if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '{' || ch === '[' || ch === '(') {
        const before = rest.slice(start, c).trim();
        // A call keeps its first argument with it, so read past `(`.
        if (ch !== '(') flush(c + 1);
        own.push({ label: before.slice(-80), close: ch === '{' ? '}' : ch === '[' ? ']' : ')', indent });
      } else if (ch === '}' || ch === ']' || ch === ')') {
        if (ch !== ')') flush(c);
        for (let k = own.length - 1; k >= 0; k -= 1) if (own[k]?.close === ch) { own.splice(k); break; }
      }
    }
    flush(rest.length);
    stack.push(...own);
    if (language === 'end' && (/\bdo(?:\s*\|[^|]*\|)?\s*$/.test(code) || (/^(?:if|unless|case|def|class|module|begin|while)\b/.test(code) && !/\bend\s*$|\bdo:/.test(code)))) stack.push({ label: code.slice(0, 100), close: 'end', indent });
    if (language === 'py' && /:\s*(?:#.*)?$/.test(code)) stack.push({ label: code.slice(0, 100), close: 'indent', indent });
    if (stack.length > 60) stack.length = 60;
  }
  return out;
}

export function languageOf(path: string): 'py' | 'end' | 'brace' | null {
  if (/\.py$/i.test(path)) return 'py';
  if (/\.(?:rb|exs?|rake)$/i.test(path) || /(?:^|\/)(?:fastfile|capfile|appfile|matchfile|deliverfile|gemfile|podfile|rakefile)$/i.test(path)) return 'end';
  if (/\.(?:js|mjs|cjs|ts|mts|cts|php|groovy|kts?|cs|go|java|gradle|nomad|hcl|bicep(?:param)?)$/i.test(path) || /(?:^|\/)jenkinsfile[\w.-]*$/i.test(path)) return 'brace';
  return null;
}

/** Plain constants of a script: `BUCKET = "acme-site"`, `const APP = 'x'`, `$host = 'y';`. */
export function constantsIn(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const twice = new Set<string>();
  for (const m of text.matchAll(/^[ \t]*(?:export\s+)?(?:(?:const|let|var|final|static|private|def|readonly|my)\s+)*\$?([A-Za-z_]\w*)\s*(?::\s*[\w<>[\], |]+)?\s*:?=\s*([^\n]+)$/gm)) {
    const name = m[1] ?? '';
    const raw = (m[2] ?? '').trim().replace(/;$/, '');
    // `os.environ.get("APP", "acme")`, `process.env.APP || 'acme'`, `ENV.fetch("APP", "acme")`
    const plain = /^(?:f|r)?(["'`])((?:(?!\1).){1,200})\1$/.exec(raw)
      ?? /(?:environ\.get|getenv|ENV\.fetch|env)\([^,()]+,\s*(["'])((?:(?!\1).){1,200})\1\s*\)$/.exec(raw)
      ?? /(?:\|\||\?\?|\bor\b)\s*(["'`])((?:(?!\1).){1,200})\1$/.exec(raw);
    if (!plain) continue;
    if (out.has(name) && out.get(name) !== plain[2]) twice.add(name);
    out.set(name, plain[2] ?? '');
  }
  for (const name of twice) out.delete(name);
  // Constants built from other constants.
  for (let round = 0; round < 3; round += 1) for (const [k, v] of out) out.set(k, fillConstants(v, out));
  return out;
}

/** `${X}`, `{X}` (Python), `#{X}` and `$X` replaced where X is a constant. */
export function fillConstants(text: string, constants: ReadonlyMap<string, string>): string {
  return text
    .replace(/#\{\s*([A-Za-z_]\w*)\s*\}/g, (w, n: string) => constants.get(n) ?? w)
    .replace(/\$\{\s*(?:env\.|this\.|config\.)?([A-Za-z_]\w*)\s*\}/g, (w, n: string) => constants.get(n) ?? w)
    .replace(/(?<![$#\w])\{\s*(?:self\.)?([A-Za-z_]\w*)\s*\}/g, (w, n: string) => constants.get(n) ?? w)
    .replace(/\$([A-Za-z_]\w*)/g, (w, n: string) => constants.get(n) ?? w);
}

const CLI = new Set((`fly flyctl vercel netlify ntl heroku kamal cap wrangler firebase supabase serverless sls sst sam cdk terraform tofu terragrunt pulumi `
  + `kubectl helm helmfile kustomize skaffold argocd flux gcloud gsutil bq aws az azd func eb copilot chalice zappa amplify vapor dep doctl ssh scp rsync sftp railway render eas expo `
  + `fastlane neonctl pscale turso convex hasura git docker podman npm pnpm yarn bun npx make just task prisma drizzle-kit knex sequelize typeorm alembic psql mysql mongosh pg_dump `
  + `pg_restore redis-cli dbt twine cargo gem gh glab ansible-playbook ansible python python3 php rails rake bundle poetry uv mvn gradle ./gradlew ./mvnw dotnet curl nomad consul vault `
  + `dokku gigalixir scalingo clever koyeb northflank convox platform upsun shopify databricks snow snowsql prefect astro dagster-cloud modal sentry-cli rclone s3cmd aptible sanity goreleaser vsce web-ext mix sudo`).split(' '));

export interface CodeCommand { text: string; line: number }

const EXEC_CALL = /(?:\b(?:exec\w*|spawn\w*|execa\w*|sh|bash|bat|powershell|pwsh|system|run\w*|check_call|check_output|call|popen\w*|Popen|local|sudo|remote|shell\w*|command|cmd|invoke|task|upload|Exec|Run|passthru|proc_open|shell_exec|writeRemoteFile|within)|\$|%x)\s*(?:\(\s*)?(?:(?:label|script|returnStdout|returnStatus)\s*:\s*(?:true|false|["'][^"'\n]*["'])?\s*,?\s*(?:script\s*:\s*)?)*(?:f|r|rf|fr)?("""|'''|["'`])([\s\S]{3,2000}?)(?<!\\)\1/g;
const BACKTICKS = /(?<![\w$])`((?:\\.|[^`\\\n]){3,400})`/g;

/** One array element or call argument: a literal, a constant, or something unreadable. */
function wordOf(raw: string, constants: ReadonlyMap<string, string>): string | null {
  const t = raw.trim();
  const lit = /^(?:f|r|b)?(["'`])([\s\S]*)\1$/.exec(t);
  if (lit) return fillConstants(lit[2] ?? '', constants);
  if (/^[A-Za-z_$][\w.$]*$/.test(t)) {
    const name = t.replace(/^\$/, '').split('.').pop() ?? '';
    return constants.get(name) ?? `\${${name}}`;
  }
  // `"--cluster=" + CLUSTER`
  if (/\+/.test(t)) return t.split('+').map((p) => wordOf(p, constants) ?? '').join('');
  return t ? '${ARG}' : null;
}

function splitArgs(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let at = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (quote) { if (ch === '\\') i += 1; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (/[([{]/.test(ch)) depth += 1;
    else if (/[)\]}]/.test(ch)) depth -= 1;
    else if (ch === ',' && depth === 0) { out.push(text.slice(at, i)); at = i + 1; }
  }
  if (text.slice(at).trim()) out.push(text.slice(at));
  return out;
}

const quoteWord = (w: string) => (/^[\w@%+=:,./${}~-]+$/.test(w) ? w : `"${w.replace(/(["\\])/g, '\\$1')}"`);

/** Command lines a program hands to the system, whichever helper it uses to do that. */
export function commandsInCode(text: string, whole = text): CodeCommand[] {
  const constants = constantsIn(whole);
  const out: CodeCommand[] = [];
  const lineAt = (index: number) => text.slice(0, index).split('\n').length;
  const push = (raw: string, index: number) => {
    const filled = fillConstants(raw, constants)
      .replace(/#\{\s*(?:[\w.]*\.)?([A-Za-z_]\w*)\s*\}/g, '${$1}')
      .replace(/\$\{\s*(?:[\w.]*\.)?([A-Za-z_]\w*)\s*\}/g, '${$1}')
      .replace(/(?<![$#\w])\{\s*(?:[\w.]*\.)?([A-Za-z_]\w*)\s*\}/g, '${$1}')
      .replace(/\\(["'`])/g, '$1');
    filled.split('\n').forEach((part, k) => {
      const t = part.trim().replace(/\s*\\$/, '');
      const first = (/^(?:sudo\s+(?:-\w+\s+)*|npx\s+(?:--?\w+\s+)*|bunx\s+|pnpm\s+(?:dlx|exec)\s+|bundle\s+exec\s+|poetry\s+run\s+|cd\s+\S+\s*(?:&&|;)\s*|[A-Z_]+=\S+\s+)*([\w./-]+)/.exec(t)?.[1] ?? '').toLowerCase();
      if (!t || t.length > 1500 || !(CLI.has(first) || /^\.{0,2}\/?(?:[\w.-]+\/)*[\w.-]+\.(?:sh|bash|py|js|mjs|ts|rb)$/.test(first))) return;
      if (!/\s/.test(t) && !/[./]/.test(t)) return;
      if (!out.some((o) => o.text === t)) out.push({ text: t, line: lineAt(index) + k });
    });
  };
  for (const m of text.matchAll(EXEC_CALL)) push(m[2] ?? '', m.index ?? 0);
  for (const m of text.matchAll(BACKTICKS)) push(m[1] ?? '', m.index ?? 0);
  // `["aws", "ecs", "update-service", "--cluster", CLUSTER]`, `spawn("aws", ["ecs", …])`, `%w[...]`
  for (const m of text.matchAll(/(?:\(\s*(["'`])([\w./-]+)\1\s*,\s*)?\[\s*((?:[^[\]]|\[[^[\]]*\])*)\]/g)) {
    const args = splitArgs(m[3] ?? '');
    const list = args.map((a) => wordOf(a, constants)).filter((w): w is string => w != null);
    const all = m[2] ? [m[2], ...list] : list;
    if (all.length < 2 || !CLI.has((all[0] ?? '').toLowerCase())) continue;
    // The literal must be a literal: `[name, value]` is not a command.
    if (!m[2] && !/^\s*(?:f|r)?["'`]/.test(args[0] ?? '')) continue;
    push(all.map(quoteWord).join(' '), m.index ?? 0);
  }
  // `system("aws", "s3", "sync", …)`, `exec.Command("kubectl", "apply", …)`
  for (const m of text.matchAll(/(?:system|Command|spawn|execFile|execFileSync|execa|exec|run|sh)\(\s*((?:f|r)?["'`][\w./-]+["'`]\s*,\s*(?!\[)[^()\n]{2,600})\)/g)) {
    const list = splitArgs(m[1] ?? '').filter((a) => !/^\s*(?:\{|\w+\s*[=:])/.test(a)).map((a) => wordOf(a, constants)).filter((w): w is string => w != null);
    if (list.length >= 2 && CLI.has((list[0] ?? '').toLowerCase())) push(list.map(quoteWord).join(' '), m.index ?? 0);
  }
  return out.sort((a, b) => a.line - b.line).slice(0, 80);
}
