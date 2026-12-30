// What a program uses when nobody tells it otherwise. A script whose default is
// production changes production the moment it is run, and nothing on its command
// line shows it: `process.env.BUCKET ?? 'acme-media'`,
// `add_argument("--cluster", default="ward")`, `ARGV[0] || "acme-eu"`,
// `param([string]$App = "func-acme")`. This reads those defaults out of
// JavaScript, TypeScript, Python, Ruby and PHP, and the names a program holds
// outright.

export interface Fallback {
  /** The option, variable or parameter it stands in for; '' when none is written. */
  name: string;
  value: string;
  line: number;
}

const LIT = String.raw`(?:[frbu]|rb)?(?:"((?:[^"\\\n]|\\.){1,200})"|'((?:[^'\\\n]|\\.){1,200})'|` + '`([^`\\n$]{1,200})`)';

/** What reads the caller's choice, in any of the languages. */
const ASKED = String.raw`(?:process\.env(?:\.(\w+)|\[["'](\w+)["']\])|(?:os\.environ|os\.environ\.get|os\.getenv|ENV|getenv|env|Deno\.env\.get|\$_ENV|\$_SERVER)[\[(]\s*["'](\w+)["']\s*[\])]|(?:process\.|sys\.)?argv\w*\[[^\]]{1,20}\]|\bARGV(?:\[\d\]|\.shift|\.first)|\$argv\[\d\]|[A-Za-z_$][\w$]*(?:(?:\?\.|\.|->)[A-Za-z_]\w*|\[["']?[\w-]+["']?\])*(?:\(\s*["']?([\w-]*)["']?\s*\))?)`;

const RULES: Array<{ re: RegExp; name: (m: RegExpExecArray, before: string) => string; value: (m: RegExpExecArray) => string }> = [];
const lit = (m: RegExpExecArray, at: number) => m[at] ?? m[at + 1] ?? m[at + 2] ?? '';

// `x ?? 'a'`, `x || 'a'`, `x or "a"`, `x ?: 'a'`
RULES.push({
  re: new RegExp(`(${ASKED})\\s*(?:\\?\\?=?|\\|\\|=?|\\bor\\b|\\?:)\\s*${LIT}`, 'g'),
  name: (m) => m[2] ?? m[3] ?? m[4] ?? (m[5] || nameOf(m[1] ?? '')),
  value: (m) => lit(m, 6),
});
// `os.getenv("X", "a")`, `ENV.fetch("X", "a")`, `env('X', 'a')`, `config.get('x', 'a')`
RULES.push({
  re: new RegExp(`(?:os\\.environ\\.get|os\\.getenv|ENV\\.fetch|\\benv|\\bgetenv|\\.get)\\(\\s*["']([\\w.-]+)["']\\s*,\\s*${LIT}`, 'g'),
  name: (m) => m[1] ?? '',
  value: (m) => lit(m, 2),
});
// `ENV.fetch("X") { "a" }`
RULES.push({ re: new RegExp(`ENV\\.fetch\\(\\s*["'](\\w+)["']\\s*\\)\\s*\\{\\s*${LIT}`, 'g'), name: (m) => m[1] ?? '', value: (m) => lit(m, 2) });
// `default="a"`, `default: 'a'`, `defaultValue: 'a'`, `.default('a')`
RULES.push({
  re: new RegExp(`\\b(?:default|default_value|defaultValue|:default)\\s*(?:=>|=|:|\\()\\s*${LIT}`, 'g'),
  name: (_m, before) => optionBefore(before),
  value: (m) => lit(m, 1),
});
// commander: `.option('--project <id>', 'which project', 'a')`
RULES.push({
  re: new RegExp(`\\.(?:option|requiredOption|argument)\\(\\s*["'\`][^"'\`]*?--?([\\w-]+)[^"'\`]*["'\`]\\s*,\\s*(?:"[^"\\n]*"|'[^'\\n]*'|\`[^\`\\n]*\`)\\s*,\\s*${LIT}\\s*\\)`, 'g'),
  name: (m) => m[1] ?? '',
  value: (m) => lit(m, 2),
});
// Destructuring and parameter defaults: `{ project = 'a' }`, `def run(cluster="a")`, `project: str = "a"`, `typer.Option("a")`, `$app = 'a',`
RULES.push({
  re: new RegExp(`[({,]\\s*(?:\\w+\\s*:\\s*)?(?:(?:string|\\?string)\\s+)?\\$?([A-Za-z_]\\w*)\\s*(?::\\s*[\\w\\[\\]., |]+?)?\\s*=\\s*(?:typer\\.(?:Option|Argument)\\(\\s*)?${LIT}\\s*(?=[,})])`, 'g'),
  name: (m) => m[1] ?? '',
  value: (m) => lit(m, 2),
});
// `x = args[1] if len(args) > 1 else "a"`
RULES.push({
  re: new RegExp(`\\b([A-Za-z_]\\w*)\\s*=\\s*[^\\n]{1,120}\\bif\\b[^\\n]{1,120}\\belse\\s+${LIT}`, 'g'),
  name: (m) => m[1] ?? '',
  value: (m) => lit(m, 2),
});
// `const flag = argv.includes('--local') ? '--local' : '--remote'`
RULES.push({
  re: new RegExp(`(?:\\b([A-Za-z_$][\\w$]*)\\s*=\\s*|\\b([A-Za-z_]\\w*)\\s*:\\s*)?(?:argv|args|ARGV|opts|options|values|flags|process\\.env|ENV|env|params)\\b[^\\n?;]{0,80}\\?\\s*[^\\n:;]{1,80}\\s:\\s*${LIT}`, 'g'),
  name: (m) => m[1] ?? m[2] ?? '',
  value: (m) => lit(m, 3),
});
// Laravel and Symfony signatures: `{--connection=a : which one}`, `{account=a}`
RULES.push({
  re: /\{\s*(?:--)?([\w-]+)(?:\|[\w-]+)?=([^\s:}*]+)()()\s*(?::[^}\n]*)?\}/g,
  name: (m) => m[1] ?? '',
  value: (m) => m[2] ?? '',
});
// `options = { app: "a", dry_run: false }` in Ruby, before OptionParser fills it.
RULES.push({
  re: /\boptions\s*=\s*\{([^}]{1,400})\}/g,
  name: () => '\u0000',
  value: (m) => m[1] ?? '',
});

function nameOf(expr: string): string {
  return /([A-Za-z_]\w*)\W*$/.exec(expr.replace(/\(.*$/, ''))?.[1] ?? '';
}

/** The option a `default=` belongs to: the nearest flag, quoted word or key written before it. */
function optionBefore(before: string): string {
  const flag = [...before.matchAll(/["'`][^"'`\n]*?--?([A-Za-z][\w-]*)[^"'`\n]*["'`]|["'`]([A-Za-z][\w-]*)["'`]\s*[,:]|\b([A-Za-z_]\w*)\s*:\s*(?:\{|z\.|t\.|str\b|string\b)|\b([A-Za-z_]\w*)\s*=\s*(?:Field|typer|click)/g)].pop();
  return flag ? flag[1] ?? flag[2] ?? flag[3] ?? flag[4] ?? '' : '';
}

const COMMENT = /^\s*(?:\/\/|#(?!\{)|\*|\/\*)/;

/** Every default a program's own text gives, in the order written. */
export function fallbacksIn(content: string): Fallback[] {
  const text = content.length > 120_000 ? content.slice(0, 120_000) : content;
  const lines = text.split('\n');
  const starts: number[] = [];
  let at = 0;
  for (const l of lines) { starts.push(at); at += l.length + 1; }
  const lineAt = (index: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if ((starts[mid] ?? 0) <= index) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
  const out: Fallback[] = [];
  const seen = new Set<string>();
  const add = (name: string, value: string, line: number) => {
    const v = value.trim();
    const key = `${name}\u0000${v}`;
    if (!v || v.length > 200 || seen.has(key) || COMMENT.test(lines[line - 1] ?? '')) return;
    seen.add(key);
    out.push({ name, value: v, line });
  };
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = rule.re.exec(text)) && guard < 400) {
      guard += 1;
      const line = lineAt(m.index + (m[0].length - m[0].trimStart().length));
      const name = rule.name(m, text.slice(Math.max(0, m.index - 220), m.index));
      if (name === '\u0000') {
        for (const pair of rule.value(m).matchAll(/:?(\w+)(?:\s*=>|:)\s*["']([^"'\n]+)["']/g)) add(pair[1] ?? '', pair[2] ?? '', line);
        continue;
      }
      add(name, rule.value(m), line);
    }
  }
  return out;
}

/** Names a program holds outright: constants, client arguments, addresses. */
export function literalsIn(content: string): Fallback[] {
  const out: Fallback[] = [];
  const seen = new Set<string>();
  content.split('\n').slice(0, 1500).forEach((l, i) => {
    if (COMMENT.test(l) || /^\s*(?:import|from|require|use)\b/.test(l)) return;
    for (const m of l.matchAll(/(?:([A-Za-z_][\w-]*)["']?\s*(?:=>|[:=(,])\s*)?(?:"([^"\\\n]{2,160})"|'([^'\\\n]{2,160})'|`([^`\n]{2,160})`)/g)) {
      const value = m[2] ?? m[3] ?? m[4] ?? '';
      if (/\s/.test(value) || seen.has(value)) continue;
      seen.add(value);
      out.push({ name: m[1] ?? '', value, line: i + 1 });
    }
  });
  return out.slice(0, 400);
}

/** Does it change something somewhere else when it runs? Client libraries, web requests that write, commands it starts. */
export const REACHES_OUT = new RegExp([
  // clouds and platforms
  String.raw`@aws-sdk\/|\baws-sdk\b|\bboto3\b|\baws_sdk\b|Aws::|google[-.]cloud|@google-cloud\/|\bgoogleapis\b|googleapiclient|firebase-admin|firebase_admin|@azure\/|\bazure\.\w+|Azure\.|cloudflare|\bkubernetes\b|@kubernetes\/client-node|\bparamiko\b|\bfabric\b|Net::SSH|digitalocean|\boctokit\b|PyGithub`,
  // databases
  String.raw`@prisma\/client|PrismaClient|drizzle-orm|\bknex\b|\bsequelize\b|\btypeorm\b|\bkysely\b|\bmongoose\b|\bmongodb\b|from ['"]pg['"]|require\(['"]pg['"]\)|pg-promise|\bmysql2?\b|\bmssql\b|\bioredis\b|\bredis\b|@supabase\/|create_client|\bpsycopg[2-3]?\b|\bsqlalchemy\b|\bpymongo\b|\bpymysql\b|django\.setup|ActiveRecord|\bSequel\b|PG\.connect|@neondatabase\/|@vercel\/|@planetscale\/|@libsql\/|@upstash\/|\basyncpg\b|\bclickhouse\w*\b|\bsnowflake\b|\bbigquery\b|\bdatabricks\b|\belasticsearch\b|opensearch|algoliasearch|meilisearch|typesense|\bpostgres\(|new PDO|DB::|\bEloquent\b`,
  // services with an account behind them
  String.raw`from ['"]stripe['"]|require\(['"]stripe['"]\)|\bimport stripe\b|Stripe::|hubspot|salesforce|jsforce|\bsendgrid\b|\btwilio\b|\bpostmark\b|\bmailchimp\b|\bshopify\w*\b|\bcontentful\b|@sanity\/|\bairtable\b|\bgspread\b|\bnotion\w*\b|slack_sdk|@slack\/|launchdarkly|@convex|\bzendesk\b|\bintercom\b|\bsegment\b|\bkafka\w*\b|\bnats\b|\bamqp\w*\b|\bpika\b|\bbullmq\b|\bcelery\b`,
  // places models, mail and files go
  String.raw`\bsagemaker\b|\bskypilot\b|\bimport sky\b|\bmlflow\b|\bhuggingface_hub\b|\bimport modal\b|\bvertexai\b|\baiplatform\b|\brunpod\b|\breplicate\b|\bcomet_ml\b|\bpinecone\b|\bweaviate\b|\bqdrant\w*\b|\bsmtplib\b|\bnodemailer\b|ActionMailer|\bPHPMailer\b|\bmailgun\b|\bftplib\b|\bpysftp\b|\basyncssh\b|from ['"]ssh2['"]|\bphpseclib\b|\blibcloud\b|\bhcloud\b|\blinode\w*\b|\bprefect\b|\bdagster\b`,
  // web requests that write
  String.raw`method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)['"]|(?:requests|httpx|session|client|axios|http|got|ky|ofetch|Http|HTTParty|Faraday)(?:\.|::|->)(?:post|put|patch|delete)\b|urllib\.request|Net::HTTP|HttpClient|GuzzleHttp|curl_exec`,
].join('|'), 'i');

/** Opens a database with whatever address the environment gives. */
export const OPENS_DATA = /\bnew (?:PrismaClient|Pool|Client|MongoClient|Sequelize|DataSource|Kysely|Redis)\s*\(|\b(?:drizzle|knex|postgres|neon)\s*\(\s*(?:process\.env|\{|env\b)|mongoose\.connect|psycopg2?\.connect|create_(?:async_)?engine\(|asyncpg\.(?:connect|create_pool)|MySQLdb\.connect|pymysql\.connect|\bPG\.connect|Mysql2::Client\.new|ActiveRecord::Base\.establish_connection|new PDO\(|\bmysqli_connect|sql\.Open\(|pgx(?:pool)?\.(?:Connect|New)/;
export const FOLLOWS_ENV = /process\.env\b|os\.environ|os\.getenv|ENV\[|ENV\.fetch|dotenv|import\.meta\.env|Deno\.env|argv|sys\.argv|ARGV|argparse|\bclick\b|\btyper\b|commander|yargs|minimist|parseArgs|getenv|OptionParser|->option\(|->argument\(/;
