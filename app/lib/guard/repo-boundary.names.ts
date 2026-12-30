// Which names a command segment uses, and in what part of speech.
//
// A name alone decides nothing: `production` after `--env` is where a command
// lands, after `--label` it is a word on an issue, and inside `FLAG=dev` it is a
// value being stored. So every word is collected with the way it was given, and
// a production name counts as FIRM (it holds whatever else is named) or SOFT (it
// gives way when the same command names a target shown to be test or staging).
//
// Used by the `repo_boundary` evaluator (repo-boundary.ts). Pure string work.

import type { CommandSegment } from './command-analysis.types';
import { spend } from './repo-boundary.globs';
import { trimSlashes } from './repo-boundary.paths';

const lc = (s: string) => s.toLowerCase();

/** How a word was given. */
export type Via =
  | 'flag'   // value of an option: `--env live`
  | 'env'    // value of an environment assignment: `STAGE=live ./x.sh`
  | 'arg'    // a plain argument
  | 'verb'   // part of the tool's own verb path: `cap production deploy`
  | 'name'   // name of the script or task being run: `migrate:prod`
  | 'here'   // the folder the command runs in
  | 'feed';  // named by a command whose output this one uses

export interface Mention {
  word: string;
  via: Via;
  /** The flag or the variable it was given to; '' otherwise. */
  key: string;
}

export type Tier = 'prod' | 'safe';

// ── environment words every repository shares ───────────────────────────────

const PROD_TOKENS = new Set(['production', 'prod', 'prd', 'mainnet']);
const SAFE_TOKENS = new Set([
  'staging', 'stage', 'stg', 'dev', 'devel', 'develop', 'development', 'sandbox', 'sbx', 'preview', 'qa', 'uat', 'preprod',
  'test', 'testing', 'local', 'localhost', 'localstack', 'minikube', 'nonprod', 'emulator', 'vagrant',
  'scratch', 'playground',
  'testnet', 'devnet', 'localnet', 'sepolia', 'holesky', 'hoodi', 'goerli', 'amoy', 'fuji',
]);
// Safe only as a whole word: folders and names carry these for other reasons.
const SAFE_WHOLE = new Set([...SAFE_TOKENS, 'tests', 'ci', 'e2e', 'docker-desktop', 'docker-for-desktop', 'rancher-desktop', 'orbstack', 'colima']);
const LOCAL_CLUSTER = /^(?:kind|k3d|k3s|minikube|microk8s)-|^(?:minikube|docker-desktop|docker-for-desktop|rancher-desktop|orbstack|colima)$/;
const PULL_REQUEST = /(?:^|[-_/])(?:pr|mr|pull|preview|review)[-_]?\d+(?:$|[-_./])/;

export interface WordTier { tier: Tier; label: string }

/** `acme-prod`, `web-staging`, `prod-eu`: the environment a name carries, the last one told wins. */
export function tierOfName(name: string): WordTier | null {
  const n = lc(name).replace(/\b(?:pre|non|not)[-_]?prod(?:uction)?\b/g, 'preprod');
  if (SAFE_WHOLE.has(n) || LOCAL_CLUSTER.test(n) || PULL_REQUEST.test(n)) return { tier: 'safe', label: n };
  const tokens = n.split(/[^a-z0-9]+/).filter(Boolean);
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    // `prod2`, `staging1`
    const t = tokens[i]!.replace(/\d{1,3}$/, '') || tokens[i]!;
    if (PROD_TOKENS.has(t)) return { tier: 'prod', label: t };
    // `live-chat` is a product; `acme-live` and `live-db` name an environment.
    if (t === 'live' && (tokens.length === 1 || i === tokens.length - 1)) return { tier: 'prod', label: t };
    if (SAFE_TOKENS.has(t)) return { tier: 'safe', label: t };
  }
  return null;
}

// 192.168.56.0/24 is the network VirtualBox and Vagrant give their machines.
export const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|::1|\[::1\]|host\.docker\.internal|.*\.localhost|.*\.local|.*\.test|192\.168\.56\.\d{1,3})$/;

/** Environment word of a variable's NAME: `$PROD_DATABASE_URL`, `$STAGING_HOST`. */
export function tierOfVariable(name: string): WordTier | null {
  const tokens = lc(name).split('_').filter(Boolean);
  for (const t of tokens) {
    if (PROD_TOKENS.has(t) || (t === 'live' && tokens.length > 1)) return { tier: 'prod', label: name };
    if (t !== 'test' && t !== 'stage' && SAFE_TOKENS.has(t)) return { tier: 'safe', label: name };
  }
  return null;
}

// ── reading one word ────────────────────────────────────────────────────────

// Data, dumps and prose: their file names say where they came from, not where a command lands.
const DATA_FILE = /\.(?:sql|dump|bak|csv|tsv|gz|tgz|tar|zip|xz|zst|md|mdx|txt|log|pdf|png|jpe?g|svg|parquet|ndjson|jsonl|xlsx?|html?|b\d{3})$/i;
const HTTP_URL = /^https?:\/\//i;

/** Pieces a name can hide in: `-var-file=envs/production.tfvars` gives `envs`, `production.tfvars`, `production`, `tfvars`. */
export function piecesOf(word: string): string[] {
  const out = new Set<string>();
  const w = lc(word);
  out.add(w);
  for (const piece of w.split(/[/\\:@=,;"'{}[\]()]+/)) {
    if (!piece) continue;
    out.add(piece);
    if (piece.includes('.')) for (const part of piece.split('.')) if (part) out.add(part);
  }
  return [...out];
}

const PIECES = new Map<string, string[]>();
function cachedPieces(word: string): string[] {
  const hit = PIECES.get(word);
  if (hit) return hit;
  const made = piecesOf(word);
  if (PIECES.size >= 2048) PIECES.clear();
  PIECES.set(word, made);
  return made;
}

/** The path of a URL is an address inside a service, not the service. */
function urlHead(word: string): string {
  const m = /^https?:\/\/[^/?#]+/i.exec(word);
  return m ? m[0] : word;
}

/** The shared environment word in a word of a command, by the way it was given. */
export function tierOfMention(m: Mention): WordTier | null {
  const value = m.word.slice(m.word.indexOf('=') + 1) || m.word;
  if (DATA_FILE.test(value)) return null;
  // `editor@acme.test` is a person; a server is read from the segment's hosts.
  if (m.via === 'arg' && /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/.test(value) && !value.startsWith('vagrant@')) return null;
  const word = urlHead(value);
  // What a build wrote is a file, whatever the folder it sits in is called.
  if (m.via === 'arg' && /^(?:\.\/)?(?:build|dist|out|target|tmp|\.cache|node_modules|artifacts)\//.test(value)) return null;
  // `deploy`, `up`, `app sync`: a verb is an environment only when it is one word that says so.
  if (m.via === 'verb') return /^(?:production|prod|prd|live|staging|stg|dev|sandbox|qa|uat)$/.test(lc(word)) ? tierOfName(word) : null;
  const pathLike = !HTTP_URL.test(value) && /[/\\]/.test(word) && !/^[a-z0-9]+:\/\//i.test(word);
  let found: WordTier | null = null;
  for (const piece of lc(word).split(/[/\\:@,;"'{}[\]()]+/)) {
    if (!piece || /^https?$/.test(piece)) continue;
    const t = tierOfName(piece);
    if (!t) continue;
    // A `test` or `ci` folder holds test code; it does not say where a command lands.
    if (t.tier === 'safe' && (pathLike || m.via === 'here') && /^(?:tests?|testing|ci|e2e|local|develop|preview|stage|emulator)$/.test(t.label)
      && !(m.via === 'flag' && piece === t.label && t.label !== 'ci' && t.label !== 'tests')) continue;
    // A folder on the way (`apps/prod-tools/…`) is a product; `envs/prod/…` is an environment.
    if (t.tier === 'prod' && pathLike && piece !== t.label && !/[._]/.test(piece) && m.via !== 'flag' && m.via !== 'name') continue;
    found = t;
  }
  return found;
}

// ── collecting the words of a segment ───────────────────────────────────────

// Who a command runs as is not where it lands.
const USER_FLAGS = new Set(['-U', '--username', '-u', '--user', '--user-name']);
// Options whose value describes, selects or formats: never a target.
const META_FLAG = /^--(?:labels?|title|message|msg|body|body-file|body-text|notes?|notes-file|notes-start-tag|description|desc|comment|reason|author|assignees?|reviewers?|milestone|base|head|format|output|out|output-file|outfile|out-file|output-dir|outdir|out-dir|query|filter|jq|template|sort|sort-by|sort-type|since|until|after|before|tags?|image|version|app-version|log-level|loglevel|verbosity|region|zone|location|timestamp|session-name|session-token|log-file|report|platform|arch|progress|color|timeout|retries|wait|size|runtime|identity|identity-file|key|key-file|cert|certificate|cacert|private-key|kubeconfig|credentials|start-time|end-time|repo|repository|state|defer-state|cache-from|cache-dir|baseline|compare-to)$/;
const META_SHORT: Record<string, RegExp> = {
  gh: /^-(?:t|b|B|H|l|a|r|m|q|T|n|L|S|R)$/, glab: /^-(?:t|d|b|s|l|a|m|R)$/, git: /^-/, kubectl: /^-(?:o|l|L)$/, aws: /^$/, docker: /^-(?:t|v|p|l|w|u|q)$/,
  ssh: /^-(?:i|o|p|l|L|R|D|F|J|E)$/, scp: /^-(?:i|o|P|F|l)$/, rsync: /^-(?:e)$/, sftp: /^-(?:i|o|P|F|b)$/,
  psql: /^-(?:v|o|F|R|P|p)$/, mysql: /^-(?:P|p)$/,
};
const HTTP_PROGRAMS = new Set(['curl', 'wget', 'http', 'https', 'xh', 'httpie', 'invoke-webrequest', 'invoke-restmethod', 'iwr', 'irm', 'hurl', 'grpcurl', 'websocat']);
// Tools for text that people write for people. Only an environment flag names a target there.
const FORGE = new Set(['gh', 'glab']);
const TALK_NOUN = new Set(['pr', 'mr', 'issue', 'release', 'label', 'repo', 'project', 'gist', 'run', 'search', 'browse', 'milestone', 'org']);

/** Opening, reviewing and labelling pull requests and issues, and writing on them: names there are talk. */
export const isTalk = (seg: CommandSegment) => (FORGE.has(seg.program) && TALK_NOUN.has(seg.subcommand[0] ?? ''))
  || (seg.program === 'az' && /^(?:repos (?:pr|policy)|boards|devops wiki)\b/.test([...seg.subcommand, ...seg.positionals].slice(0, 2).join(' ')));

// `fly secrets set KEY=value`: what is stored, not where it is stored.
const STORES = /(?:^|:)(?:set|import|add|put|create|edit|update|unset)$/;
const STORE_NOUN = /config|secret|env|var/;
const PAYLOAD_FLAG = /^--(?:set-env-vars|update-env-vars|env-vars|environment-variables|build-arg|annotations?|labels?|metadata|payload|message-body|cli-input-json|cli-input-yaml|item|expression-attribute-(?:values|names)|attribute-definitions|environment|data|json|set-secrets|update-secrets|container-env-vars)$/;
const BOX_ENV_FLAG = new Set(['-e', '--env']);
const BOX_PROGRAMS = new Set(['docker', 'podman', 'nerdctl', 'docker-compose', 'kubectl', 'oc']);

const COPY_VERB = /^(?:cp|sync|rsync|copy|copyto|mirror)$/;
const COPY_PROGRAMS = new Set(['aws', 'gsutil', 'gcloud', 'rclone', 'azcopy', 'mc', 's5cmd', 's3cmd', 'bq', 'skopeo', 'crane', 'oras', 'regctl']);

/** Positionals that are only read from: everything but the last operand of a copy. */
function sources(seg: CommandSegment): Set<string> {
  const pos = seg.positionals;
  const none = new Set<string>();
  if (pos.length < 2) return none;
  const allButLast = () => new Set(pos.slice(0, -1).filter((p) => p !== pos[pos.length - 1]));
  if (seg.program === 'scp' || seg.program === 'rsync') return Object.hasOwn(seg.options, '--remove-source-files') ? none : allButLast();
  const last = seg.subcommand[seg.subcommand.length - 1] ?? '';
  if (COPY_PROGRAMS.has(seg.program) && COPY_VERB.test(last)) return allButLast();
  // `heroku pg:copy SOURCE TARGET`, `heroku pg:backups:restore BACKUP TARGET`
  if (seg.program === 'heroku' && /^pg:(?:copy|backups:restore)$/.test(last)) return new Set(pos.slice(0, 1));
  return none;
}

/** Variables that choose where a command lands, as opposed to tuning how it runs. */
const SELECTOR_KEY = /(?:^|_|-)(?:env|environment|stage|target|profile|project|workspace|stack|cluster|context|namespace|ns|app|account|subscription|tenant|site|settings_module|configuration|config|region|host|url|uri|dsn|database|db|dbname|bucket|dataset|server|instance|remote|inventory|limit|portal|network|branch|to|dest|destination|schema)$/i;
const BUILD_MODE_KEY = /^(?:NODE_ENV|BABEL_ENV|VITE_MODE|MODE|BUILD_ENV|NEXT_PUBLIC_ENV|WEBPACK_MODE|CARGO_PROFILE|BUILD_TYPE|CMAKE_BUILD_TYPE|JEKYLL_ENV|HUGO_ENV|HUGO_ENVIRONMENT|ELEVENTY_ENV|GATSBY_ACTIVE_ENV|MIX_ENV_BUILD)$/i;
export const isSelectorKey = (key: string) => SELECTOR_KEY.test(key.replace(/^-+/, ''));
export const isBuildModeKey = (key: string) => BUILD_MODE_KEY.test(key);

export interface Collected {
  mentions: Mention[];
  /** Words left out on purpose, by what they are: read from, stored, or written for people. */
  payload: string[];
  sources: Set<string>;
  /** Atoms (quoted arguments included) that do not come only from words left out. */
  atoms: Set<string>;
}

const ATOM = /[A-Za-z0-9_.-]+/g;
export const atomsIn = (word: string) => (word.match(ATOM) ?? []).map((a) => lc(a));
const COLLECTED = new WeakMap<CommandSegment, Collected>();

/** `wp search-replace https://shop.example http://localhost`: what to look for and what to write, not where. */
export const swapsText = (seg: CommandSegment): boolean => seg.program === 'wp' && seg.subcommand[0] === 'search-replace';

/** Every word of a segment that could say where it lands. `script` is the file it runs, `tasks` the scripts and tasks by name. */
export function collect(seg: CommandSegment, script: string | null, tasks: string[]): Collected {
  const hit = COLLECTED.get(seg);
  if (hit) return hit;
  const mentions: Mention[] = [];
  const payload: string[] = [];
  const from = sources(seg);
  const program = seg.program;
  const http = HTTP_PROGRAMS.has(program);
  const forge = FORGE.has(program);
  const talk = isTalk(seg);
  const stores = seg.effect !== 'run' && seg.subcommand.some((w) => STORES.test(w)) && seg.subcommand.some((w) => STORE_NOUN.test(w));
  const dropped = new Set<string>();
  const drop = (word: string, stored = false) => { if (stored) payload.push(word); for (const a of atomsIn(word)) dropped.add(a); };

  for (const [flag, values] of Object.entries(seg.options)) {
    const boxEnv = BOX_ENV_FLAG.has(flag) && BOX_PROGRAMS.has(program);
    for (const word of values) {
      if (!word) continue;
      if (USER_FLAGS.has(flag) || flag === '<' || META_FLAG.test(flag) || META_SHORT[program]?.test(flag) || (talk && flag !== '--env' && flag !== '-e')) { drop(word); continue; }
      if (http && flag !== '--url') { drop(word, true); continue; }
      if (boxEnv || PAYLOAD_FLAG.test(flag) && /^[{[]|=/.test(word)) { drop(word, true); continue; }
      if (/\s/.test(word)) continue;
      mentions.push({ word, via: 'flag', key: flag });
    }
  }
  for (const [key, word] of Object.entries(seg.env)) if (word && !/\s/.test(word)) mentions.push({ word, via: 'env', key });

  // Unknown programs: the analyzer cannot pair `-n live`, so look at the word before.
  const before = new Map<string, string>();
  for (let i = 1; i < seg.words.length; i += 1) {
    const flag = seg.words[i - 1]!;
    if (flag.startsWith('-') && !flag.includes('=') && Object.hasOwn(seg.options, flag) && seg.options[flag]!.length === 0) before.set(seg.words[i]!, flag);
  }
  let scriptSeen = false;
  const swapped = swapsText(seg) ? new Set(seg.positionals.slice(0, 2)) : null;
  // `make deploy-prod`, `just up monitoring`: the first word is the task; for make they all are.
  const named = new Set(script ? [] : seg.program === 'make' || seg.program === 'gmake' || seg.program === 'rake' ? tasks : tasks.slice(0, 1));
  for (const word of seg.positionals) {
    if (!word) continue;
    if (!scriptSeen && script && word === script) { scriptSeen = true; continue; }
    if (from.has(word) || talk || swapped?.has(word)) { drop(word); continue; }
    if (named.has(word)) continue;
    // `npm run ship -- --stage lark`: the flag says what `lark` is and names nothing itself.
    if (word.startsWith('-') && (seg.options[word.replace(/=.*$/s, '')]?.length ?? 0) > 0) continue;
    const assignment = /^([A-Za-z_][\w.-]*)=(.*)$/s.exec(word);
    if (stores && assignment) { drop(word, true); continue; }
    if (/\s/.test(word)) continue;
    // `gh api repos/acme/web/issues/3/comments` names the repository, then what it touches in it.
    if (forge && /^\/?(?:repos|projects)\//.test(word)) {
      const rest = word.replace(/^\/?(?:repos\/[^/]+\/[^/]+|projects\/[^/]+)\/?/, '');
      if (rest) mentions.push({ word: rest, via: 'arg', key: '' });
      drop(word);
      continue;
    }
    const flag = before.get(word) ?? '';
    if (flag && META_FLAG.test(flag)) { drop(word); continue; }
    if (assignment && assignment[2] && !/[/\\]/.test(assignment[1] ?? '')) {
      mentions.push({ word: assignment[2], via: 'env', key: assignment[1] ?? '' });
      continue;
    }
    mentions.push(flag ? { word, via: 'flag', key: flag } : { word, via: 'arg', key: '' });
  }
  for (const word of seg.subcommand) if (!named.has(word)) mentions.push({ word, via: 'verb', key: '' });
  if (script) mentions.push({ word: script.split(/[/\\]/).pop() ?? script, via: 'name', key: '' });
  for (const word of named) mentions.push({ word, via: 'name', key: '' });

  const kept = new Set<string>();
  for (const m of mentions) for (const a of atomsIn(m.word)) kept.add(a);
  const atoms = new Set(seg.atoms.filter((a) => !talk && (kept.has(a) || !dropped.has(a))));
  const made = { mentions, payload, sources: from, atoms };
  COLLECTED.set(seg, made);
  return made;
}

// ── matching a name a rule lists ────────────────────────────────────────────

/** A name specific enough to trust wherever it appears in a segment. */
export function distinctive(value: string): boolean {
  return value.length >= 5 && /[-_.\d]/.test(value);
}

const pieceOf = (m: Mention, v: string) => cachedPieces(urlHead(m.word)).includes(v);
const anyPiece = (m: Mention, v: string) => cachedPieces(m.word).includes(v);

/** The whole word, `key=word`, one of `a,b`, or `deploy/web`. */
export function wholeWord(m: Mention, v: string): boolean {
  const w = lc(m.word);
  return w === v || w.slice(w.lastIndexOf('=') + 1) === v || (/^[a-z]+\/[^/]+$/.test(w) && w.endsWith(`/${v}`)) || w.split(',').includes(v);
}

// Flags and variables that name each kind, for names too plain to trust elsewhere.
const OWN_KEY: Record<string, RegExp> = {
  namespace: /^(?:-n|--namespaces?|--ns)$|(?:^|_)(?:NAMESPACE|NS)$/i,
  app: /^(?:-a|--apps?|--app-name|--application(?:-name)?|--function(?:-name)?|--services?|--service-name|--site|--name|--project-name|--script-name|--deployment)$|(?:^|_)(?:APP|APP_NAME|SERVICE|SITE|FUNCTION)$/i,
  project: /^(?:-p|-P|--projects?|--project[-_]id|--project-ref|--profile|--aws-profile|--account|--account-id|--subscription|--org|--organization|--portal|--tenant|-c|--connection)$|(?:^|_)(?:PROJECT|PROJECT_ID|PROFILE|ACCOUNT|SUBSCRIPTION|PORTAL|TENANT)$/i,
  context: /^(?:--context|--kube-context|--cluster|--cluster-name|-c|-H)$|(?:^|_)(?:CONTEXT|CLUSTER)$/i,
  db: /^(?:-d|-D|--dbname|--database(?:-name)?|--db|--db-name)$|(?:^|_)(?:DB|DATABASE|DB_NAME|DATABASE_NAME|PGDATABASE)$/i,
  dataset: /^(?:-d|--dataset(?:_id|-id)?|--schema|--target)$|(?:^|_)(?:DATASET|SCHEMA)$/i,
};
const DB_PROGRAMS = new Set(['psql', 'mysql', 'mariadb', 'pg_restore', 'mongosh', 'mongorestore', 'mongoimport', 'createdb', 'dropdb', 'sqlcmd', 'clickhouse-client', 'pgcli', 'mycli', 'usql', 'cockroach', 'mysqladmin', 'mysqlimport', 'wrangler', 'turso', 'pscale', 'neonctl']);
const IMAGE_PROGRAMS = new Set(['docker', 'podman', 'nerdctl', 'skopeo', 'crane', 'buildah']);
// An environment called `main` or `web` counts only as a word of its own.
const PLAIN_STAGE = /^(?:main|master|release|next|edge|www|web|api|app|default|public|core|east|west|base|common|all)$/;

/** 2: holds whatever else is named. 1: gives way to a safe target. 0: not named. */
export type Strength = 0 | 1 | 2;

export interface Site {
  seg: CommandSegment;
  mentions: Mention[];
  atoms: Set<string>;
  /** Upper case variable names the segment expands or was given earlier in the command. */
  vars: Set<string>;
  payload: string[];
  /** Folder name of the checkout: its own name in a command is the repository, not a target. */
  repoName?: string;
}

/** Host as a rule may write it: `https://db.acme.io:5432/x` is `db.acme.io`. */
export const bareHost = (value: string) => lc(value).replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^[^@/]*@/, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '');

const DSN = /\b(?:postgres(?:ql)?|mysql2?|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|sqlserver|clickhouse|jdbc:[a-z]+):\/\//i;

function hostStrength(site: Site, value: string): Strength {
  const v = bareHost(value);
  if (!v) return 0;
  const { seg } = site;
  let best: Strength = 0;
  for (const h of seg.hosts) {
    // A Vagrant box can share its address with nothing else that matters.
    if (site.mentions.some((m) => lc(m.word).startsWith(`vagrant@${h}`))) continue;
    if (h === v) return 2;
    if (h.endsWith(`.${v}`)) { if (tierOfName(h.slice(0, -v.length - 1))?.tier !== 'safe') best = 1; }
    // `ssh web-1` for web-1.prod.acme.io, and the other way round.
    if ((!h.includes('.') && distinctive(h) && v.startsWith(`${h}.`)) || (!v.includes('.') && distinctive(v) && h.startsWith(`${v}.`))) return 2;
  }
  if (best) return best;
  if (site.payload.some((p) => DSN.test(p) && atomsIn(p).includes(v))) return 2;
  for (const m of site.mentions) {
    // `dev@acme.com` is a person.
    if (/^[\w.+-]+@[\w.-]+$/.test(m.word) && lc(m.word).endsWith(`@${v}`)) continue;
    if (cachedPieces(m.word).includes(v)) return m.via === 'feed' ? 1 : 2;
  }
  // `--account cosmos-meter-weu` for cosmos-meter-weu.documents.azure.com
  const label = v.split('.')[0]!;
  if (label !== v && /-/.test(label) && label.length >= 8 && site.mentions.some((m) => (m.via === 'flag' || m.via === 'env') && lc(m.word) === label)) return 2;
  if (HTTP_PROGRAMS.has(seg.program) || !site.atoms.has(v)) return 0;
  const raw = lc(seg.raw);
  for (let at = raw.indexOf(v); at >= 0; at = raw.indexOf(v, at + v.length)) if (raw[at - 1] !== '@' || /:[^@\s/]*$/.test(raw.slice(Math.max(0, at - 80), at - 1))) return 2;
  return 0;
}

function pathNamed(word: string, value: string): boolean {
  const v = trimSlashes(lc(value.replace(/\\/g, '/')).replace(/^\.\//, ''));
  if (!v) return false;
  const w = trimSlashes(lc(word.replace(/\\/g, '/')).replace(/^\.\//, ''));
  if (w === v || w.startsWith(`${v}/`) || w.endsWith(`/${v}`) || w.includes(`/${v}/`)) return true;
  // `-var-file=envs/production.tfvars`, `file=@.env.production`
  const tail = w.split(/[=@:]/).pop() ?? '';
  return tail !== w && (tail === v || tail.startsWith(`${v}/`) || tail.endsWith(`/${v}`));
}

const best = (site: Site, f: (m: Mention) => Strength): Strength => {
  let out: Strength = 0;
  if (!spend(site.mentions.length * 5)) return 0; // the caller holds the call when the work runs out
  for (const m of site.mentions) {
    const s = f(m);
    if (s > out) out = (m.via === 'feed' || m.via === 'here') ? 1 : s;
    if (out === 2) break;
  }
  return out;
};

function isOwnName(v: string, repoName: string | undefined): boolean {
  if (!repoName) return false;
  const name = lc(repoName);
  return v === name || name.split(/[-_.]/).includes(v);
}

/** How strongly a segment names one listed value. */
export function strengthOf(site: Site, kind: string, value: string): Strength {
  const v = lc(value);
  if (!v) return 0;
  const { seg } = site;
  const own = OWN_KEY[kind];
  // `claims-spring`, `claims` in a checkout called claims-spring: the repository
  // itself, unless the command takes a target of that kind there.
  const itself = own != null && isOwnName(v, site.repoName);
  const wide = distinctive(v) && !itself;
  const inAtoms = site.atoms.has(v);
  switch (kind) {
    case 'host': return hostStrength(site, value);
    case 'bucket':
      if (seg.hosts.some((h) => h.startsWith(`${v}.`))) return 2;
      return best(site, (m) => (anyPiece(m, v) ? 2 : 0)) || (wide && inAtoms ? 2 : 0);
    case 'var': {
      const up = value.toUpperCase();
      return site.vars.has(up) ? 2 : 0;
    }
    case 'remote':
      return seg.program === 'git' && seg.subcommand[0] === 'push' && lc(seg.positionals[0] ?? '') === v ? 2 : 0;
    case 'path': {
      const named = best(site, (m) => (pathNamed(m.word, value) ? 2 : 0));
      if (named) return named;
      // Inside a substitution (`env $(grep -v '^#' .env.eu | xargs) …`): a dot file's own name.
      const base = v.split('/').pop() ?? '';
      return base.startsWith('.') && base.length >= 5 && inAtoms ? 2 : 0;
    }
    case 'stage': {
      const plain = PLAIN_STAGE.test(v);
      return best(site, (m) => {
        if (m.via === 'name') return 0;
        if (wholeWord(m, v)) return m.via === 'arg' && plain ? 1 : 2;
        if (plain || m.via === 'verb' || DATA_FILE.test(m.word)) return 0;
        return pieceOf(m, v) ? 2 : 0;
      }) || (wide && inAtoms ? 1 : 0);
    }
    case 'namespace': {
      const given = best(site, (m) => ((own!.test(m.key) && wholeWord(m, v)) || (m.via === 'arg' && new RegExp(`^(?:ns|namespaces?)/`, 'i').test(m.word) && lc(m.word).endsWith(`/${v}`)) ? 2 : 0));
      if (given) return given;
      if (seg.positionals.some((p) => /^(?:ns|namespaces?)$/i.test(p)) || seg.program === 'kubens') return best(site, (m) => (m.via === 'arg' && wholeWord(m, v) ? 2 : 0));
      if (seg.hosts.some((h) => h.includes(`.${v}.svc`))) return 2;
      return wide ? best(site, (m) => (pieceOf(m, v) ? 2 : 0)) || (inAtoms ? 1 : 0) : 0;
    }
    case 'db': {
      if (wide) return best(site, (m) => (anyPiece(m, v) ? 2 : 0)) || (inAtoms ? 2 : 0);
      if (new RegExp(`\\bdbname=['"]?${v.replace(/[^a-z0-9_]/g, '\\$&')}(?![\\w-])`).test(lc(seg.raw))) return 1;
      return best(site, (m) => {
        if (own!.test(m.key) && wholeWord(m, v)) return 1;
        if (DSN.test(m.word) && lc(m.word).replace(/[?#].*$/, '').endsWith(`/${v}`)) return 1;
        return m.via === 'arg' && DB_PROGRAMS.has(seg.program) && wholeWord(m, v) ? 1 : 0;
      });
    }
    case 'dataset':
      if (wide) return best(site, (m) => (anyPiece(m, v) ? 2 : 0)) || (inAtoms || [...site.atoms].some((a) => a.startsWith(`${v}.`)) ? 2 : 0);
      return best(site, (m) => ((own!.test(m.key) && wholeWord(m, v)) || new RegExp(`[:.]${v.replace(/[^a-z0-9_]/g, '\\$&')}[.$]`).test(lc(m.word)) ? 1 : 0));
    default:
      // app, project, context. An image name is a name of a build, not of the app it becomes.
      if (kind === 'app' && IMAGE_PROGRAMS.has(seg.program)) return 0;
      if (wide) return best(site, (m) => (anyPiece(m, v) ? 2 : 0)) || (inAtoms ? 2 : 0);
      // A plain word is a target where the tool takes one, or as the thing a
      // command acts on (`fly apps destroy web`, `deploy/web`); never as free text.
      return best(site, (m) => {
        if (m.via === 'name' || m.via === 'verb' || !wholeWord(m, v)) return 0;
        if (own!.test(m.key)) return 2;
        if (kind !== 'app' || m.via !== 'arg' || (itself && lc(m.word) !== v)) return 0;
        return distinctive(v) ? 2 : 1;
      });
  }
}

// Flags that name a whole account, cluster or machine: what is named inside a safe one is safe.
const WIDE_KEY = /^(?:--context|--kube-context|--cluster|--project|--project-id|--profile|--aws-profile|--account|--subscription|--host|-h|-H|--endpoint-url|--inventory|-i)$|(?:^|_)(?:AWS_PROFILE|KUBE_CONTEXT|PROJECT|DOCKER_HOST|DOCKER_CONTEXT|PGHOST)$/;
export const isWideKey = (key: string) => WIDE_KEY.test(key);

// ── does a command say which target it means? ──────────────────────────────

export interface NamedTarget { kind: string; word: string }

// What each option or variable names, whatever the tool.
const GIVES: Array<[string, RegExp]> = [
  ['context', /^--(?:kube-)?(?:context|cluster)(?:-name)?$|(?:^|_)(?:KUBE_?CONTEXT|CLUSTER|DOCKER_CONTEXT)$/i],
  ['namespace', /^--(?:namespace|ns|namespace-name)$|(?:^|_)NAMESPACE$/i],
  ['project', /^--(?:projects?|project[-_]id|project-ref|(?:aws-)?profile|account|account-id|subscription|org|organization|resource-group|resource-group-name|tenant|portal|connection|team)$|(?:^|_)(?:PROJECT|PROJECT_ID|AWS_PROFILE|ACCOUNT|SUBSCRIPTION|RESOURCE_GROUP|PORTAL|TENANT)$/i],
  ['stage', /^--?(?:env|environment|stage|stack|tier|destination|target-env|ring)$|(?:^|_)(?:APP_ENV|ENV|ENVIRONMENT|STAGE|STACK|TIER)$/i],
  ['db', /^--(?:db|database|dbname|database-name|db-name|db-(?:instance|cluster)-identifier|branch-id)$|(?:^|_)(?:DB|DATABASE|DB_NAME|DATABASE_NAME|PGDATABASE)$/i],
  ['host', /^--(?:host|hostname|server|endpoint-url|inventory|limit)$|(?:^|_)(?:HOST|HOSTNAME|PGHOST|DOCKER_HOST|SERVER)$/i],
  ['app', /^--apps?$|^--(?:app-name|application|application-name)$|(?:^|_)(?:APP|APP_NAME)$/i],
];
// Names of one thing inside an account. A tool is told them; a script's
// `--table readings` still works on whatever its default is.
const GIVES_TOOL: Array<[string, RegExp]> = [
  ['bucket', /^--(?:bucket|bucket-name|container-name|account-name)$/],
  ['queue', /^--(?:queue|queue-url|queue-name|topic|topic-arn|topic-name|topic-id|stream|stream-name|subscription-name|event-bus-name)$/],
  ['db', /^--(?:table|table-name|instance|dataset|dataset_id|cache-cluster-id|replication-group-id)$/],
  ['app', /^--(?:name|function|function-name|services?|service-name|site|project-name|script-name|stack-name|repository-name|vault-name|registry|workspace-name|release|machine-name|domain-name|state-machine-arn)$/],
];
const GIVES_SHORT: Record<string, Record<string, string>> = {
  fly: { '-a': 'app' }, heroku: { '-a': 'app' }, az: { '-n': 'app', '-g': 'project' }, azd: { '-e': 'stage' }, wrangler: { '-e': 'stage' }, firebase: { '-P': 'project' },
  netlify: { '-s': 'app' }, railway: { '-s': 'app', '-e': 'stage' }, kamal: { '-d': 'stage' }, copilot: { '-a': 'app', '-e': 'stage' }, modal: { '-e': 'stage' }, pulumi: { '-s': 'stage' },
  serverless: { '-s': 'stage' }, databricks: { '-p': 'project', '-t': 'stage' }, snow: { '-c': 'project' }, cf: { '-o': 'project', '-s': 'stage' }, helmfile: { '-e': 'stage', '-n': 'namespace' },
  ansible: { '-i': 'host', '-l': 'host' }, 'ansible-playbook': { '-i': 'host', '-l': 'host' }, dep: {}, doctl: { '-t': '' }, eb: {},
  ...Object.fromEntries(['kubectl', 'oc', 'helm', 'kustomize', 'argocd', 'flux', 'istioctl', 'velero', 'linkerd', 'k9s', 'stern'].map((p) => [p, { '-n': 'namespace' }])),
};
// Sub commands that take a name, read from the tool's own words up to it.
const GIVES_AT: Record<string, Array<[string, RegExp]>> = {
  fly: [['app', /^(?:apps?|app) (?:destroy|delete|restart|suspend|resume) (\S+)/], ['db', /^(?:postgres|pg|mpg|redis) (?:destroy|delete|update|restart) (\S+)/]],
  gcloud: [
    ['app', /^(?:(?:beta|alpha) )?(?:run (?:deploy|services \S+|jobs \S+)|functions (?:deploy|delete|call)|scheduler jobs \S+|app services \S+) (\S+)/],
    ['db', /^(?:(?:beta|alpha) )?(?:sql instances|spanner instances|redis instances|firestore databases) \S+ (\S+)/], ['context', /^(?:(?:beta|alpha) )?container (?:clusters|node-pools) \S+ (\S+)/],
    ['queue', /^(?:pubsub (?:topics|subscriptions)|tasks queues) \S+ (\S+)/], ['host', /^(?:(?:beta|alpha) )?compute (?:instances \S+|ssh|scp) (\S+)/],
  ],
  kubectl: [['namespace', /^(?:delete|create|apply|label|annotate|patch) (?:ns|namespaces?)[ /](\S+)/]],
  argocd: [['app', /^app (?:actions run|\S+) (\S+)/]],
  terraform: [['stage', /^workspace (?:select|delete) (\S+)/]], pulumi: [['stage', /^stack (?:select|rm) (\S+)/]], azd: [['stage', /^env select (\S+)/]],
  wrangler: [['db', /^d1 (?:execute|delete|export|migrations apply|time-travel restore) (\S+)/], ['bucket', /^r2 (?:bucket \S+|object \S+) (\S+)/], ['queue', /^queues (?:consumer \S+|\S+) (\S+)/]],
  vercel: [['stage', /^env (?:add|rm|remove|update) \S+ (\S+)/]], pscale: [['db', /^(?:branch|deploy-request|database|password|backup) \S+ (\S+)/]], turso: [['db', /^db \S+ (\S+)/]], neonctl: [['db', /^branches \S+ (\S+)/]],
  bq: [['db', /^(?:rm|load|mk|cp|update|insert|truncate) (\S+[.:]\S+)/]], hcloud: [['host', /^(?:server|volume|network|load-balancer|firewall|snapshot) \S+ (\S+)/]],
  cap: [['stage', /^(\S+) \S+/]], eb: [['stage', /^(?:deploy|terminate|restart|rebuild|scale|setenv|config|swap) (\S+)/]], dokku: [['app', /^\S+:\S+ (\S+)/]],
  modal: [['app', /^(?:app|volume|secret|environment) (?:stop|delete|rm|put|rollback) (\S+)/]], doctl: [['app', /^(?:projects|registry) delete (\S+)/]],
};
const BUCKET_URL = /^(?:s3|gs|r2|az|b2|abfss?|wasbs?):\/\/([^/]+)/i;
// `envs/lab/main.tf`, `overlays/lab`, `inventories/lab/hosts.yml`: a folder of environments and the one meant.
const ONE_OF_MANY = /(?:^|\/)(?:envs?|environments?|overlays?|stages?|clusters?|inventor(?:y|ies)|accounts?|tenants?)\/([\w-]+)/i;
// `fly.lab.toml`, `values-lab.yaml`, `lab.tfvars`, `.env.lab`
const ONE_OF_FILES = /(?:^|\/)(?:(?:fly|wrangler|values|hosts|inventory|app|deploy|config|settings|main|\.env|samconfig|firebase|vercel|railway|netlify)[.-]([\w-]+)(?:\.(?:toml|ya?ml|json|ini|tfvars|bicepparam))?|([\w-]+)(?:\.auto)?\.(?:tfvars|bicepparam))$/i;
export const FILE_FLAG = /^(?:-c|--config|--config-file|--config-env|--kubeconfig|-var-file|--var-file|-chdir|--chdir|--env-file|-i|--inventory|-k|--kustomize|-f|--file|--filename|--values|-p|--parameters|--template-file|--workspace-dir)$/;
// Says no more than the default does.
const SAYS_NOTHING = /^(?:\*|\.{1,2}|-|all|any|default|current|latest|self|none|null|common|base|shared|global|terraform|main|local-config|toml|ya?ml|json|yml)$/i;
/** `srv-c8f2ab91d0`, `E2QWRUHAPOMQZL`: a number, not a name. It could be anything. */
const OPAQUE = /^(?:[a-z]+[-_])?(?=[a-z0-9]*\d)[a-z0-9]{8,}$|^(?=[A-Z0-9]*\d)[A-Z0-9]{8,}$|^[0-9a-f]{8}-[0-9a-f-]{20,}$|^\d+$/;

/**
 * The target a command names in a place where such a tool takes one, known or
 * not. Files, statements, versions, messages and values are not targets, a
 * variable nobody has filled in says nothing, and neither does the
 * repository's own name: that is what the default is usually called.
 * `script`: the segment runs something of the repository's own.
 */
export function namesTarget(site: Site, script: boolean): NamedTarget | null {
  const { seg } = site;
  const program = seg.program === 'flyctl' ? 'fly' : seg.program === 'tofu' ? 'terraform' : seg.program;
  const says = (word: string): boolean => {
    const w = trimSlashes(word);
    return w.length > 0 && w.length <= 300 && !/[\s$`<>{}()]/.test(w) && !w.startsWith('-') && !SAYS_NOTHING.test(w) && !isOwnName(lc(w), site.repoName);
  };
  const file = (word: string): NamedTarget | null => {
    const path = word.replace(/\\/g, '/').replace(/^@/, '');
    const one = ONE_OF_MANY.exec(path)?.[1] ?? (() => { const m = ONE_OF_FILES.exec(path); return m?.[1] ?? m?.[2]; })();
    return one && says(one) ? { kind: 'stage', word: one } : null;
  };
  const given: Array<[string, string, boolean]> = [
    ...Object.entries(seg.options).flatMap(([key, values]) => values.map((v): [string, string, boolean] => [key, v, true])),
    ...Object.entries(seg.env).map(([key, v]): [string, string, boolean] => [key, v, false]),
    ...site.mentions.filter((m) => m.via === 'env' || m.via === 'flag').map((m): [string, string, boolean] => [m.key, m.word, m.via === 'flag']),
  ];
  for (const [key, value, flag] of given) {
    if (!value || isBuildModeKey(key)) continue;
    if (flag && FILE_FLAG.test(key)) {
      const found = file(value);
      if (found) return found;
      if (key !== '-i' && key !== '--inventory' && !GIVES_SHORT[program]?.[key]) continue;
    }
    if (key === 'KUBECONFIG' || key === 'TF_VAR_file') { const found = file(value); if (found) return found; continue; }
    // `az group delete -n rg-x`: a whole resource group, not one app in it.
    const kind = program === 'az' && seg.subcommand[0] === 'group' && /^(?:-n|-g|--name|--resource-group)$/.test(key) ? 'group' : GIVES.find(([, re]) => re.test(key))?.[0] ?? (script ? undefined : (GIVES_TOOL.find(([, re]) => re.test(key))?.[0] ?? (flag ? GIVES_SHORT[program]?.[key] : undefined)));
    if (!kind) continue;
    const word = kind === 'queue' || kind === 'host' ? trimSlashes(value).split('/').pop() ?? value : value;
    // `-l all`, `-i hosts.ini`: everything there is.
    if (kind === 'host' && /\.(?:ini|ya?ml|cfg)$|^hosts$/.test(word)) continue;
    if (says(word)) return { kind, word };
  }
  for (const m of site.mentions) if (m.via === 'here') { const one = ONE_OF_MANY.exec(m.word)?.[1]; if (one && says(one)) return { kind: 'stage', word: one }; }
  if (script) return null;
  for (const word of seg.positionals) {
    const bucket = BUCKET_URL.exec(word)?.[1];
    if (bucket && says(bucket) && !collect(seg, null, []).sources.has(word)) return { kind: 'bucket', word: bucket };
  }
  const line = [...seg.subcommand, ...seg.positionals].slice(0, 8).join(' ');
  for (const [kind, re] of GIVES_AT[program] ?? []) {
    const word = re.exec(line)?.[1];
    if (word && says(word) && !OPAQUE.test(word)) return { kind, word };
  }
  return null;
}

// ── environment words this repository made up itself ────────────────────────

export interface EnvWords { prod: Set<string>; safe: Set<string> }
type Names = Record<string, unknown> | undefined;
const NO_WORDS: EnvWords = { prod: new Set(), safe: new Set() };
const LEARNED = new WeakMap<object, EnvWords>();
// Parts of names that say what a thing is, not where it is.
const NOUN = /^(?:\d+|web|www|api|app|apps|db|database|data|server|service|worker|jobs?|admin|core|cache|redis|queue|files|uploads|assets|exports|logs|site|com|net|org|io|internal|example)$/;

/**
 * `atlas-core-euc1` is production here and `atlas-lab-euc1` is not, so `core`
 * and `lab` are this repository's words for the two. A word that several safe
 * names share, and no production name has, is one for the safe side as well:
 * `bench-app`, `bench-db`.
 */
export function envWords(rules: { targets?: unknown; safe?: unknown; _repo_name?: string }): EnvWords {
  const targets = rules.targets as Names;
  const safe = rules.safe as Names;
  if (!targets || !safe || typeof safe !== 'object') return NO_WORDS;
  const hit = LEARNED.get(safe);
  if (hit) return hit;
  const listOf = (set: Names, kind: string) => { const v = set?.[kind]; return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 60).map(lc) : []; };
  const partsOf = (name: string) => name.split(/[^a-z0-9]+/).filter(Boolean);
  const KINDS = ['host', 'db', 'context', 'app', 'project', 'bucket', 'namespace'];
  const made: EnvWords = { prod: new Set(), safe: new Set() };
  const inTargets = new Set(Object.keys(targets).flatMap((kind) => listOf(targets, kind)).flatMap(partsOf));
  const own = new Set(partsOf(lc(rules._repo_name ?? '')));
  const counts = new Map<string, number>();
  for (const kind of KINDS) {
    const production = listOf(targets, kind).map(partsOf);
    for (const name of new Set(listOf(safe, kind))) {
      const parts = partsOf(name);
      for (const part of new Set(parts)) counts.set(part, (counts.get(part) ?? 0) + 1);
      for (const other of production) {
        if (other.length !== parts.length || parts.length < 2) continue;
        const at = parts.findIndex((part, i) => part !== other[i]);
        if (at < 0 || parts.some((part, i) => i !== at && part !== other[i])) continue;
        const [mine, theirs] = [parts[at]!, other[at]!];
        if (/^[a-z][a-z0-9]{1,14}$/.test(mine) && /^[a-z][a-z0-9]{1,14}$/.test(theirs)) { made.safe.add(mine); made.prod.add(theirs); }
      }
    }
  }
  for (const [part, count] of counts) if (count > 1 && part.length > 2 && !NOUN.test(part) && !inTargets.has(part) && !own.has(part)) made.safe.add(part);
  // A stage the repository calls a test one is such a word wherever its names carry it: `Ledgerbird-nest-entries`.
  for (const stage of listOf(safe, 'stage')) if (/^[a-z][a-z0-9]{2,14}$/.test(stage) && !NOUN.test(stage) && !SAYS_NOTHING.test(stage) && !own.has(stage)) made.safe.add(stage);
  // A word told both ways says nothing.
  for (const word of made.prod) if (made.safe.has(word)) { made.safe.delete(word); made.prod.delete(word); }
  for (const word of made.safe) if (inTargets.has(word) || PROD_TOKENS.has(word)) made.safe.delete(word);
  LEARNED.set(safe, made);
  return made;
}
