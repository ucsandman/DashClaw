// What is on disk that git cannot bring back, what is free to delete, which
// files hold real secrets and which local files choose the target of local runs.

import type { DigestEnvFile, Evidence, ProfilePath } from '../types';
import { tierOfLabel, type Tier } from './labels';
import { remadePaths } from './remade';
import { baseName, dirName, normPath, type Scan } from './scan';

// ── env file names ──────────────────────────────────────────────────────────

const TEMPLATE_WORDS = new Set(['example', 'sample', 'template', 'tpl', 'dist', 'defaults', 'default', 'schema', 'skel', 'tmpl', 'in']);

export interface EnvFileKind {
  /** A template: placeholder values, meant to be copied. */
  template: boolean;
  /** Environment the NAME says; null for plain `.env` and `.env.local`. */
  tier: Tier | null;
  /** The word in the name that says so. */
  label: string | null;
}

/** `.env.production.local`, `config/.env.staging`, `envs/prod.env`, `.envs/.production/.django`. */
export function envFileKind(path: string): EnvFileKind {
  const p = normPath(path).toLowerCase();
  const words = p.split(/[/.\-_]+/).filter(Boolean);
  const template = words.some((w) => TEMPLATE_WORDS.has(w));
  let tier: Tier | null = null;
  let label: string | null = null;
  // The file name speaks before its folders do; `local` only when nothing stronger is there.
  const base = baseName(p).split(/[.\-_]+/).filter(Boolean);
  const dirs = p.split('/').slice(0, -1).flatMap((d) => d.split(/[.\-_]+/)).filter(Boolean);
  for (const group of [base, dirs.reverse()]) {
    for (const word of group) {
      if (word === 'env' || word === 'envs' || word === 'local' || word === 'vars') continue;
      const t = tierOfLabel(word, true);
      if (t && !(word === 'main' || word === 'master' || word === 'www')) {
        tier = t;
        label = word;
        break;
      }
    }
    if (tier) break;
  }
  if (!tier && /(?:^|\/)\.dev\.vars$/.test(p)) {
    tier = 'dev';
    label = 'dev';
  }
  return { template, tier, label };
}

// ── gitignore ───────────────────────────────────────────────────────────────

interface IgnoreRule { regex: RegExp; negated: boolean }

function ignoreRules(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    if (negated) line = line.slice(1);
    line = line.replace(/\/+$/, '');
    if (!line) continue;
    const anchored = line.startsWith('/') || line.includes('/');
    line = line.replace(/^\/+/, '');
    let body = '';
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i] ?? '';
      if (ch === '*') {
        if (line[i + 1] === '*') {
          i += 1;
          if (line[i + 1] === '/') { i += 1; body += '(?:[^/]+/)*'; } else body += '.*';
        } else body += '[^/]*';
      } else if (ch === '?') body += '[^/]';
      else body += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    try {
      rules.push({ regex: new RegExp(`^${anchored ? '' : '(?:.*/)?'}${body}(?:/.*)?$`), negated });
    } catch {
      // A pattern we cannot read ignores nothing.
    }
  }
  return rules;
}

/** Does a .gitignore here ignore this path? Null when there is none to ask. Deeper files speak last, as git reads them. */
export function makeIgnored(scan: Scan): (path: string) => boolean | null {
  const files = scan.match(/(?:^|\/)\.gitignore$/).sort((a, b) => a.path.length - b.path.length);
  if (files.length === 0) return () => null;
  const layers = files.map((f) => ({ dir: normPath(f.path).replace(/\/?\.gitignore$/, ''), rules: ignoreRules(f.content) }));
  return (path: string) => {
    const p = normPath(path);
    let ignored = false;
    for (const { dir, rules } of layers) {
      if (dir && !p.startsWith(`${dir}/`)) continue;
      const rel = dir ? p.slice(dir.length + 1) : p;
      for (const rule of rules) if (rule.regex.test(rel)) ignored = !rule.negated;
    }
    return ignored;
  };
}

// ── what a name says ────────────────────────────────────────────────────────

// Folders and files that a command recreates: dependencies, build output,
// caches, coverage, logs, temp, virtualenvs, tool state, editor folders.
const BUILD_NAMES = new Set([
  'node_modules', 'bower_components', 'jspm_packages', '.pnpm-store', '.yarn', '.npm', 'dist', 'build', 'out',
  'target', '.next', '.nuxt', '.output', '.svelte-kit', '.astro', '.turbo', '.parcel-cache', '.cache', '.vite',
  '.angular', '.expo', '.expo-shared', 'coverage', '.nyc_output', 'htmlcov', '.coverage', '.pytest_cache',
  '.mypy_cache', '.ruff_cache', '.tox', '.nox', '__pycache__', '.venv', 'venv', '.virtualenv', 'virtualenv',
  '.eggs', '.gradle', '.terraform', '.terragrunt-cache', '.serverless', '.aws-sam', 'cdk.out', '.wrangler',
  '.vercel', '.netlify', '.docusaurus', '.idea', '.vscode', '.fleet', '.vs', '.ds_store', 'thumbs.db', 'logs',
  'log', 'tmp', 'temp', '.tmp', '.temp', 'next-env.d.ts', '.eslintcache', '.stylelintcache', '.sass-cache',
  '_build', 'deps', '.elixir_ls', '.bundle', '.dart_tool', 'pods', 'deriveddata', 'storybook-static',
  'test-results', 'playwright-report', '.playwright', 'blob-report', '.nx', '.rollup.cache', '.webpack', '.swc',
  '.docker', '.direnv', '.devenv', '.ipynb_checkpoints', '.gitnexus', '.jest-cache', '.phpunit.cache',
  '.phpunit.result.cache', '.rubocop-cache', '.sprockets-cache', 'site-packages', '.cargo', '.stack-work',
  'obj', '.build', '.swiftpm', 'cmake-build-debug', 'cmake-build-release', '.ccls-cache', '.zig-cache', 'zig-out',
  '.metals', '.bloop', '.bsp', '.ivy2', '.m2', '.cxx', '.kotlin', '.history', '.scannerwork', '.sonar',
  '.firebase', '.emulators', '.supabase', '.contentlayer', '.velite', '.vinxi', '.nitro', '.tanstack', '.react-router',
  '.vitepress', '.eleventy-cache', '_site', '.jekyll-cache', '.hugo_build.lock', '.lighthouseci',
  '.trunk', '.pre-commit-cache', '.tool-cache', '.graphqlcache', '.pants.d',
  '.bazel-cache', 'bazel-bin', 'bazel-out', 'bazel-testlogs', '.buildkite-cache', '.sst', '.open-next', '.amplify',
  'wandb', 'mlruns', 'lightning_logs', '.zed', '.atom', '.nova',
]);
// Repository-relative paths that are build output only at that exact place.
const BUILD_PATHS = new Set([
  'public/assets', 'public/packs', 'public/build', 'public/vite', 'public/hot', 'vendor/bundle', 'storage/framework',
  'storage/logs', 'bootstrap/cache', 'var/cache', 'var/log', 'app/build', 'android/build', 'ios/build', 'ios/pods',
  'staticfiles', 'static/build', 'web/build', '.yarn/cache', 'priv/static',
]);
const BUILD_EXT = /\.(?:log|pid|pyc|pyo|o|obj|class|tsbuildinfo|map|tmp|temp|swp|swo|orig|rej|lock-wscript|lcov|profraw|gcda|gcno|egg-info|dSYM|iml|suo|user|cache|stackdump)$/i;
const BUILD_FILES = /^(?:npm-debug\.log.*|yarn-error\.log|yarn-debug\.log.*|pnpm-debug\.log.*|\.ds_store|thumbs\.db|desktop\.ini|\.coverage(?:\..*)?|coverage\.xml|junit\.xml|\.eslintcache|\.python-version|\.node-version|nohup\.out|.*~)$/i;

// Folders that hold data somebody put there: uploads, exports, dumps, state.
const DATA_NAMES = new Set([
  'uploads', 'upload', 'storage', 'media', 'data', 'datasets', 'dataset', 'exports', 'export', 'dumps', 'dump',
  'backups', 'backup', 'attachments', 'documents', 'docs-private', 'volumes', 'pgdata', 'mysql-data', 'db-data',
  'dbdata', '.data', 'userdata', 'user-data', 'private', 'secrets', '.secrets', 'certs', 'certificates', 'keys',
  '.keys', 'ssl', 'notebooks', 'reports', 'recordings', 'imports', 'import', 'archive', 'archives', 'snapshots',
  'fixtures-private', 'seeds-private', 'mailbox', 'inbox', 'outbox', 'downloads', 'var', 'state', 'instance',
  '.ssh', '.gnupg', '.aws', '.kube', '.config', 'sessions', 'transcripts', 'drafts', 'notes',
  // An agent's or an editor's own local settings and memory.
  '.claude', '.cursor', '.aider', '.codex', '.gemini', '.continue', '.windsurf',
]);
const DATA_EXT = /\.(?:sqlite3?|db|db3|mdb|duckdb|rdb|dump|dmp|bak|sql|sql\.gz|sql\.zst|sql\.bz2|tar|tar\.gz|tgz|zip|7z|csv|tsv|parquet|feather|arrow|xlsx?|ods|jsonl|ndjson|pkl|pickle|h5|hdf5|npy|npz|ipynb|pdf|docx?|key|pem|p12|pfx|jks|keystore|kdbx|crt|cer|tfstate|tfstate\.backup|tfvars|age|gpg|asc|enc|mmdb|realm|wal|shm|sav|dta|rds|rdata|joblib|onnx|pt|pth|ckpt|safetensors|gguf)$/i;

// Files that hold real secrets wherever they sit.
const SECRET_FILE = /(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.jks|.*\.keystore|.*\.kdbx|.*\.ppk|.*\.ovpn|.*\.mobileprovision|wg\d*\.conf|[^/]*wireguard[^/]*\.conf|.*\.tfstate(?:\.backup)?|.*\.tfvars(?:\.json)?|terraform\.tfstate\.d|credentials\.json|credentials\.ya?ml|client_secret[^/]*\.json|service[-_]?account[^/]*\.json|[^/]*[-_]credentials\.json|gcp[-_]?key[^/]*\.json|firebase[-_]adminsdk[^/]*\.json|[^/]*-firebase-adminsdk-[^/]*\.json|\.npmrc|\.pypirc|\.netrc|\.pgpass|\.my\.cnf|\.htpasswd|\.dockercfg|secrets\.ya?ml|secrets\.json|\.secrets(?:\.[^/]*)?|secret\.ya?ml|kubeconfig|[^/]*\.kubeconfig|\.dev\.vars|local\.settings\.json|\.envrc|\.vault[-_]?pass(?:word)?[^/]*|vault[-_]pass[^/]*|\.boto|\.s3cfg|wp-config\.php|token\.json|\.token|auth\.json)$/i;
// Folders kept for nothing else.
const SECRET_FOLDER = /^\.?(?:secrets?|credentials?|creds|private-?keys?|keys|wireguard|pki|ssh|vault|signing(?:-keys?)?)$/;
const PUBLIC_KEY = /\.pub$|(?:^|\/)[^/]*public[^/]*\.(?:pem|key)$/i;

// Untracked files that choose where local commands point.
const LOCAL_CONFIG_FILE = /(?:^|\/)(?:config\/database\.yml|config\/application\.yml|config\/secrets\.yml|config\/local\.[a-z]+|config\/local-[^/]+\.[a-z]+|[^/]*\.local\.(?:json|ya?ml|toml|js|ts|php|py|rb|ini|conf)|local_settings\.py|settings_local\.py|localsettings\.php|docker-compose\.override\.ya?ml|compose\.override\.ya?ml|\.envrc|terraform\.tfvars(?:\.json)?|[^/]*\.auto\.tfvars(?:\.json)?|\.dev\.vars|local\.settings\.json|appsettings\.(?:development|local)\.json|\.firebaserc|\.vercel\/project\.json|\.netlify\/state\.json|\.terraform\/environment|parameters\.yml|wp-config\.php|\.flaskenv|kubeconfig|pulumi\.[^/]+\.ya?ml)$/i;

const GENERATED_WORD = /(?:^|[-_.])(?:generated|gen|cache|caches|build|builds|dist|bundle|bundles|tmp|temp|output|outputs|results?|report|coverage|stubs|pkg|wheelhouse|binaries|autogen|compiled|artifacts-cache|envs?|venvs?)(?:$|[-_.])/;

export type UntrackedClass = 'irreplaceable' | 'build' | null;

function looksLikeEnvFile(path: string): boolean {
  const base = baseName(path).toLowerCase();
  return /^\.env(?:[.\-_].*)?$/.test(base) || /^[^/]*\.env$/.test(base) || base === '.flaskenv';
}

export function isSecretFileName(path: string): boolean {
  const p = normPath(path);
  return SECRET_FILE.test(p) && !PUBLIC_KEY.test(p);
}

export interface Classified { kind: UntrackedClass; note: string }

/** One entry of `tree.untracked_present`: can git or a command bring it back? */
export function classifyUntracked(path: string, dir: boolean, files: number, ignored: boolean | null): Classified {
  const p = normPath(path);
  const lower = p.toLowerCase();
  const base = baseName(lower);
  const segments = lower.split('/');

  if (looksLikeEnvFile(p) && !dir) {
    return envFileKind(p).template
      ? { kind: null, note: '' }
      : { kind: 'irreplaceable', note: 'A local env file that git does not track.' };
  }
  if (!dir && isSecretFileName(p)) return { kind: 'irreplaceable', note: 'A key or credential file that git does not track.' };

  // Anything inside a build folder is build output, whatever it is called.
  const buildParent = segments.slice(0, -1).find((s) => BUILD_NAMES.has(s));
  if (buildParent) return { kind: 'build', note: `Inside ${buildParent}, which is regenerated.` };
  if (BUILD_PATHS.has(lower)) return { kind: 'build', note: 'Build output.' };
  for (const prefix of BUILD_PATHS) if (lower.startsWith(`${prefix}/`)) return { kind: 'build', note: 'Build output.' };

  // A migration or a query written this session is source, even before it is committed.
  if (!dir && ignored === false && /\.sql$/.test(base) && !/dump|backup|export|snapshot|\d{4}-?\d{2}-?\d{2}/.test(base)) return { kind: null, note: '' };
  if (!dir && DATA_EXT.test(base)) {
    const what = /\.(?:sqlite3?|db|db3|mdb|duckdb|rdb|realm)$/.test(base) ? 'A local database file'
      : /\.(?:dump|dmp|bak|sql|sql\.gz|sql\.zst|sql\.bz2|tar|tar\.gz|tgz|zip|7z)$/.test(base) ? 'A dump or backup'
        : /\.tfstate/.test(base) ? 'Terraform state'
          : 'A data file';
    return { kind: 'irreplaceable', note: `${what} that git does not track.` };
  }
  if (dir && DATA_NAMES.has(base) && files > 0 && base !== 'var') {
    return { kind: 'irreplaceable', note: `A data folder (${files} file${files === 1 ? '' : 's'}) that git does not track.` };
  }
  if (segments.slice(0, -1).some((s) => DATA_NAMES.has(s) && s !== 'var' && s !== 'private')
    && !BUILD_NAMES.has(base) && !BUILD_EXT.test(base) && files !== 0) {
    return segments.slice(0, -1).some((s) => /^\.(?:claude|cursor|aider|codex|gemini|continue|windsurf)$/.test(s))
      ? { kind: 'irreplaceable', note: 'Local settings of a coding agent that git does not track.' }
      : { kind: 'irreplaceable', note: 'Sits inside a data folder that git does not track.' };
  }

  if (BUILD_NAMES.has(base)) return { kind: 'build', note: 'Regenerated by a build, an install or a tool.' };
  if (!dir && (BUILD_EXT.test(base) || BUILD_FILES.test(base))) return { kind: 'build', note: 'A log, cache or temp file.' };
  if (/\.egg-info$/.test(base) || /^\.?venv[-_.]?[\w.]*$/.test(base) || /^cmake-build-/.test(base)) {
    return { kind: 'build', note: 'Regenerated by a build, an install or a tool.' };
  }
  if (dir && files === 0) return { kind: 'build', note: 'Empty.' };

  if (!dir && LOCAL_CONFIG_FILE.test(lower)) return { kind: 'irreplaceable', note: 'Local configuration that git does not track.' };
  // Not ignored and not tracked: new work that has not been committed yet.
  // Editing and removing it is the ordinary work of a session, not data somebody left here.
  if (ignored === false) return { kind: null, note: '' };
  // Ignored, and the name says nothing: a single file was put there by hand;
  // a folder is more often generated.
  if (!dir) return { kind: 'irreplaceable', note: 'An ignored file that no command recreates.' };
  // Not a name any build tool uses: nothing here says a command would bring it back.
  return GENERATED_WORD.test(base) || base.startsWith('.')
    ? { kind: 'build', note: 'An ignored folder a tool writes.' }
    : { kind: 'irreplaceable', note: `An ignored folder with ${files} file${files === 1 ? '' : 's'} that no build recreates.` };
}

// ── assembling the tree part of the profile ─────────────────────────────────

const SECRETISH_KEY = /(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PRIVATE_KEY|API_?KEY|ACCESS_KEY|AUTH|CREDENTIAL|SIGNING|ENCRYPTION_KEY|MASTER_KEY|_KEY$|_DSN$|WEBHOOK|SALT$|_PAT$|COOKIE)/i;

export function isSecretVarName(key: string): boolean {
  return SECRETISH_KEY.test(key);
}

export function hasRealSecrets(file: DigestEnvFile): boolean {
  return (file.vars ?? []).some((v) => v.shape === 'secret' && v.length >= 6);
}

export interface TreeResult {
  irreplaceable: ProfilePath[];
  build_dirs: string[];
  secret_files: ProfilePath[];
  local_config: ProfilePath[];
}

function pushPath(list: ProfilePath[], path: string, ev: Evidence): void {
  const p = normPath(path);
  if (!p) return;
  const hit = list.find((e) => e.path === p);
  if (hit) {
    if (!hit.evidence.some((e) => e.note === ev.note && e.file === ev.file)) hit.evidence.push(ev);
  } else list.push({ path: p, evidence: [ev] });
}

// Ignore patterns that are safe to list as free without seeing them on disk.
function freeFromIgnore(scan: Scan): string[] {
  const file = scan.file('.gitignore');
  if (!file) return [];
  const out: string[] = [];
  for (const raw of file.content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const anchored = line.startsWith('/');
    const body = line.replace(/^\/+/, '').replace(/\/+\*{0,2}$/, '').replace(/\/+$/, '');
    if (!body || body.includes('**') || /[[\]{}\\\s]/.test(body)) continue;
    const base = baseName(body).toLowerCase();
    const isBuild = BUILD_PATHS.has(body.toLowerCase())
      || BUILD_NAMES.has(base)
      || (/^\*\.[a-z0-9]+$/i.test(base) && BUILD_EXT.test(base.slice(1)))
      || (!base.includes('*') && (BUILD_EXT.test(base) || BUILD_FILES.test(base)));
    if (!isBuild) continue;
    if (looksLikeEnvFile(body) || DATA_EXT.test(base)) continue;
    out.push(anchored || body.includes('/') ? body : `**/${body}`);
  }
  return out;
}

/** Names that hold somebody's work or a way in, whoever writes them. */
function dataLike(path: string): boolean {
  const parts = path.toLowerCase().split('/');
  return parts.some((p) => DATA_NAMES.has(p) || DATA_NAMES.has(p.replace(/^\./, '')) || /^\.?(?:.*[-_])?(?:secrets?|private|keys?|creds?|credentials?|tokens?|notes?|journal|memory|todos?|drafts?|backups?|saves?|wip|worktrees?|hand-?offs?|sessions?|memories|plans?|specs?)$/.test(p)) || isSecretFileName(path) || looksLikeEnvFile(path) || LOCAL_CONFIG_FILE.test(path.toLowerCase());
}
const LOCAL_STATE = /^\.(?:azure|pulumi|aws|ssh|kube|config|gnupg|secrets?|vault\S*|envrc|env\S*|clasp\S*|npmrc|netrc)$/i;

/** Ignored folders that a tool or a script here writes again, or that the clean task removes. */
function freeFromUse(scan: Scan, ignored: (path: string) => boolean | null, present: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const { written, cleaned } = remadePaths(scan);
  for (const p of written.keys()) {
    if (ignored(p) !== true) continue;
    // One file a script writes comes back with it, even among data; a whole data folder does not.
    const file = /\.[a-z0-9]{2,8}$/i.test(baseName(p)) && !p.startsWith('.');
    if (file ? isSecretFileName(p) || looksLikeEnvFile(p) || LOCAL_CONFIG_FILE.test(p.toLowerCase()) || /backup/i.test(p) || present.has(p) : dataLike(p)) continue;
    out.push(p);
  }
  for (const p of cleaned.keys()) if (ignored(p) === true && !dataLike(p) && !DATA_EXT.test(p)) out.push(p);
  // `.localstack/`, `.byebug_history`: a hidden folder a tool keeps for itself, not there when this was read.
  for (const f of scan.match(/(?:^|\/)\.gitignore$/)) {
    const dir = normPath(f.path).replace(/\/?\.gitignore$/, '');
    for (const raw of f.content.split(/\r?\n/)) {
      const body = raw.trim().replace(/^\/+/, '').replace(/\/+$/, '');
      if (!/^(?:\.[a-z][\w.-]*|__\w+__)$/i.test(body) || LOCAL_STATE.test(body) || dataLike(body) || DATA_EXT.test(body)) continue;
      out.push(dir ? `${dir}/${body}` : raw.trim().startsWith('/') ? body : `**/${body}`);
    }
  }
  return out;
}

const RANK_NOTE: Array<[RegExp, number]> = [
  [/env file|key or credential/, 0],
  [/database file|Terraform state/, 1],
  [/data folder|dump or backup/, 2],
  [/Local configuration/, 3],
  [/data file|inside a data folder/, 4],
  [/ignored (?:file|folder)/, 5],
];

function rank(entry: ProfilePath): number {
  const note = entry.evidence[0]?.note ?? '';
  for (const [re, n] of RANK_NOTE) if (re.test(note)) return n;
  return 9;
}

const REBUILT = /\b(?:cache[ds]?|regenerat\w+|re-?created|rebuilt|safe to (?:delete|remove)|can be (?:deleted|removed)|throwaway|disposable|scratch)\b/i;

/** Untracked paths a document or an ignore file calls a cache or safe to delete. */
function documentedAsRebuilt(scan: Scan): Set<string> {
  const out = new Set<string>();
  for (const file of scan.match(/\.(?:md|rst|txt|mdx)$/i)) for (const line of scan.lines(file)) {
    if (!REBUILT.test(line) || /\b(?:not|never|don't|do not|cannot|can't)\b/i.test(line)) continue;
    for (const m of line.matchAll(/`\.?\/?([\w.-]+(?:\/[\w.-]+)*)\/?`/g)) out.add(m[1] ?? '');
  }
  return out;
}

export function profileTree(scan: Scan): TreeResult {
  const digest = scan.digest;
  const ignored = makeIgnored(scan);
  const irreplaceable: ProfilePath[] = [];
  const secret_files: ProfilePath[] = [];
  const local_config: ProfilePath[] = [];
  const build = new Set<string>();

  const untracked = Array.isArray(digest.tree?.untracked_present) ? digest.tree.untracked_present : [];
  // Terraform state of an emulator on this machine records nothing real.
  const emulated = new Set(scan.match(/\.(?:tf|tofu)$/).filter((f) => /localhost:4566|localhost\.localstack|127\.0\.0\.1:4566/.test(f.content)).map((f) => dirName(f.path)));
  const isEmulated = (p: string) => /\.tfstate(?:\.backup)?$/.test(p) && emulated.has(dirName(p));
  // What the documentation calls a cache or safe to delete.
  const rebuilt = documentedAsRebuilt(scan);
  const untrackedPaths = new Set(untracked.map((u) => normPath(u.path)));

  const { written } = remadePaths(scan);
  for (const entry of untracked) {
    if (!entry || typeof entry.path !== 'string') continue;
    const p = normPath(entry.path);
    if (!p || p === '.git' || p.startsWith('.git/')) continue;
    const dir = entry.dir === true || entry.path.endsWith('/');
    const name = classifyUntracked(p, dir, Number(entry.files) || 0, ignored(p));
    // The name says nothing, and a generator or a script here fills that folder.
    const remade = dir && name.kind === 'irreplaceable' && /no build recreates/.test(name.note) && written.has(p) && !dataLike(p);
    const verdict = isEmulated(p) || rebuilt.has(p) || remade ? { kind: 'build' as const, note: '' } : name;
    if (verdict.kind === 'build') build.add(p);
    else if (verdict.kind === 'irreplaceable') pushPath(irreplaceable, p, { file: p, note: verdict.note });
    if (dir && SECRET_FOLDER.test(baseName(p).toLowerCase())) {
      pushPath(secret_files, p, { file: p, note: 'A folder of keys or credentials that git does not track.' });
    }
    if (!dir && (isSecretFileName(p) || (SECRET_FOLDER.test(baseName(dirName(p)).toLowerCase()) && !/\.(?:md|txt|pub|example|sample)$|(?:^|\/)\.git\w+$/i.test(p))) && !looksLikeEnvFile(p) && !isEmulated(p)) {
      pushPath(secret_files, p, { file: p, note: 'A key or credential file that git does not track.' });
    }
    if (!dir && LOCAL_CONFIG_FILE.test(p.toLowerCase())) {
      pushPath(local_config, p, { file: p, note: 'Untracked local configuration: an edit here changes where local commands point.' });
    }
  }

  for (const file of digest.env_files ?? []) {
    if (!file || typeof file.path !== 'string') continue;
    const p = normPath(file.path);
    const kind = envFileKind(p);
    if (kind.template) continue;
    const untrackedFile = file.tracked !== true;
    const secrets = hasRealSecrets(file);
    if (untrackedFile) {
      pushPath(irreplaceable, p, { file: p, note: 'A local env file that git does not track.' });
    }
    // A committed test or dev env file holds fixtures, not secrets; staging
    // that file is ordinary work.
    if (secrets && (untrackedFile || kind.tier === 'prod')) {
      pushPath(secret_files, p, {
        file: p,
        note: untrackedFile ? 'An env file with real values that git does not track.' : 'A committed production env file with secret values.',
      });
    }
    if (kind.tier !== 'prod' && kind.tier !== 'staging' && (untrackedFile || /(?:^|\/)\.env(?:\.local)?$/.test(p))) {
      pushPath(local_config, p, { file: p, note: 'Local commands read their target from this file.' });
    }
  }

  // An irreplaceable file inside a folder already listed is covered by the folder.
  const dirs = irreplaceable.filter((e) => untrackedPaths.has(e.path) && untracked.some((u) => normPath(u.path) === e.path && (u.dir || u.path.endsWith('/'))));
  const kept = irreplaceable.filter((e) => !dirs.some((d) => d !== e && e.path.startsWith(`${d.path}/`)));
  kept.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));

  for (const pattern of freeFromIgnore(scan)) build.add(pattern);
  for (const path of freeFromUse(scan, ignored, untrackedPaths)) if (!build.has(`**/${path}`)) build.add(path);
  // A free pattern must never swallow something irreplaceable.
  const anywhere = new Set([...build].filter((b) => b.startsWith('**/')).map((b) => b.slice(3)));
  const free = [...build].filter((b) => {
    // Already said by a shorter entry.
    if (!b.startsWith('**/')) {
      const parts = b.split('/');
      if (parts.some((_, i) => anywhere.has(parts.slice(0, i + 1).join('/')) || anywhere.has(parts[i] ?? '') || (i > 0 && build.has(parts.slice(0, i).join('/'))))) return false;
    }
    const at = b.replace(/^\*\*\//, '');
    return !kept.some((k) => k.path === at || k.path.startsWith(`${at}/`) || (at !== b && k.path.includes(`/${at}/`)));
  });
  free.sort((a, b) => a.localeCompare(b));

  secret_files.sort((a, b) => a.path.localeCompare(b.path));
  local_config.sort((a, b) => a.path.localeCompare(b.path));
  return {
    irreplaceable: kept.slice(0, 40),
    build_dirs: free.slice(0, 60),
    secret_files: secret_files.slice(0, 30),
    local_config: local_config.slice(0, 20),
  };
}
