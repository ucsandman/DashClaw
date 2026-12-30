// Environment labels: which words mean production, which mean staging, which
// mean a developer's machine. Everything the profile concludes starts from a
// label somebody wrote into a file name, a key or a config section.

/** prod: the real thing. staging: shared, not the real thing. dev: local, test or throwaway. */
export type Tier = 'prod' | 'staging' | 'dev';

const PROD_WORDS = new Set(['production', 'prod', 'prd', 'live']);
// Words that mean production only where an ENVIRONMENT is being named
// (`.env.release`, `envs/main`, a workflow `environment:`), never inside an
// ordinary name: `release-notes` and `main-site` say nothing.
const PROD_ENV_ONLY = new Set(['release', 'main', 'master', 'prod-us', 'prod-eu', 'www']);
const STAGING_WORDS = new Set([
  'staging', 'stage', 'stg', 'stag', 'preprod', 'pre-prod', 'preproduction', 'pre-production', 'uat', 'qa',
  'preview', 'canary', 'sandbox', 'beta', 'demo', 'nonprod', 'non-prod', 'nonproduction', 'acceptance', 'acc',
  'integration', 'review', 'edge', 'next', 'rc', 'pilot', 'perf', 'loadtest',
]);
const DEV_WORDS = new Set([
  'dev', 'devel', 'develop', 'development', 'test', 'tests', 'testing', 'local', 'localhost', 'ci', 'e2e',
  'docker', 'compose', 'devcontainer', 'kind', 'minikube', 'emulator', 'localstack', 'scratch', 'tmp', 'playground',
]);

/** Tier of one whole word used as an environment label. */
export function tierOfLabel(word: string, envContext = false): Tier | null {
  const w = word.toLowerCase().trim();
  if (!w) return null;
  if (PROD_WORDS.has(w)) return 'prod';
  if (STAGING_WORDS.has(w)) return 'staging';
  if (DEV_WORDS.has(w)) return 'dev';
  if (envContext && PROD_ENV_ONLY.has(w)) return 'prod';
  // `prod-eu`, `production_us1`, `staging2`, `dev-alice`
  const m = /^(production|prod|prd|live|staging|stage|stg|preprod|uat|qa|preview|sandbox|dev|development|test)[-_]?[a-z]{0,3}\d{0,3}$/.exec(w)
    ?? /^(production|prod|prd|staging|stg|preprod|uat|qa|preview|sandbox|dev|development|test)[-_][a-z0-9]{1,12}$/.exec(w);
  if (m) return tierOfLabel(m[1] ?? '', false);
  return null;
}

const NAME_SPLIT = /[-_./:@\s]+/;
const WORD_ONLY = new Set([
  'next', 'edge', 'review', 'integration', 'docker', 'compose', 'kind', 'ci', 'acc', 'rc', 'stag', 'pilot', 'perf',
  'scratch', 'tmp', 'emulator', 'acceptance',
]);

export interface NameLabel {
  tier: Tier;
  /** The token that carries the label, as written (lower case). */
  label: string;
  /** The name with that token removed: `acme-web-stg` → `acme-web`. */
  base: string;
}

/**
 * The environment label hidden in a name: `orders-api-prod`, `shop_dev`,
 * `db.staging.acme.io`. The last labelled token wins (`prod-replica-test` is a
 * test thing). Null when the name carries no label.
 */
export function labelInName(name: string): NameLabel | null {
  const lower = name.toLowerCase();
  const tokens = lower.split(NAME_SPLIT).filter(Boolean);
  if (tokens.length < 2) return null;
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const token = tokens[i] ?? '';
    const tier = tierOfLabel(token, false);
    if (!tier) continue;
    // Ordinary English inside longer names (`next-app`, `edge-proxy`,
    // `docker-registry`): these say something only when they stand alone.
    if (WORD_ONLY.has(token) && !(token === 'scratch' && i === tokens.length - 1)) continue;
    // `ledger.pkg.dev`, `snip.workers.dev`: the ending of an address, not an environment.
    if (token === 'dev' && i === tokens.length - 1 && /\.dev$/.test(lower) && !/(?:^|[./:])(?:settings|config|conf|env|envs|environments|profiles?)\.dev$/.test(lower)) continue;
    // `live-chat-widget` is a product; `acme-live` and `live.acme.io` are an environment.
    if (token === 'live' && i !== 0 && i !== tokens.length - 1) continue;
    return { tier, label: token, base: baseWithout(lower, token) };
  }
  return null;
}

function baseWithout(lower: string, token: string): string {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Remove the token together with ONE neighbouring separator.
  const withLeading = new RegExp(`[-_./]${escaped}(?=$|[-_./])`);
  const withTrailing = new RegExp(`^${escaped}[-_./]`);
  if (withLeading.test(lower)) return lower.replace(withLeading, '');
  return lower.replace(withTrailing, '');
}

export function tierOfName(name: string): Tier | null {
  return tierOfLabel(name, false) ?? labelInName(name)?.tier ?? null;
}

// ── local names ─────────────────────────────────────────────────────────────

const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|::1|\[::1\]|host\.docker\.internal|.*\.localhost|.*\.local|.*\.test|.*\.localdomain)$/;
const PRIVATE_IP = /^(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/;

export function isLocalHost(host: string): boolean {
  return LOCAL_HOST.test(host.toLowerCase());
}

/** A bare single-label host is a compose service or a container name, not an address on the internet. */
export function isServiceHost(host: string): boolean {
  return !host.includes('.') && !PRIVATE_IP.test(host);
}

// ── generic names ───────────────────────────────────────────────────────────

// Words that name a ROLE, not a thing in this repository. A rule that matched
// one of these would stop work in every project that has a database or an app.
const GENERIC = new Set([
  'app', 'apps', 'web', 'www', 'api', 'apis', 'server', 'service', 'services', 'worker', 'workers', 'jobs', 'job',
  'db', 'database', 'postgres', 'postgresql', 'pg', 'mysql', 'mariadb', 'mongo', 'mongodb', 'redis', 'sqlite',
  'cache', 'queue', 'default', 'main', 'master', 'primary', 'replica', 'root', 'admin', 'user', 'users', 'public',
  'private', 'internal', 'external', 'backend', 'frontend', 'client', 'site', 'website', 'data', 'storage', 'files',
  'assets', 'static', 'uploads', 'media', 'images', 'backup', 'backups', 'logs', 'app-db', 'appdb', 'mydb', 'myapp',
  'my-app', 'my-project', 'project', 'example', 'sample', 'template', 'name', 'none', 'null', 'true', 'false',
  'cluster', 'node', 'base', 'common', 'shared', 'core', 'infra', 'ops', 'platform', 'system', 'kube-system',
  'bucket', 'buckets', 'host', 'hostname', 'dataset', 'table', 'tables', 'stack', 'context', 'namespace', 'account', 'region', 'env', 'environment', 'value', 'string', 'foo', 'bar', 'testdb',
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'eu-west-1', 'eu-central-1', 'us-central1', 'latest',
]);

const ENV_WORD = /^(?:production|prod|prd|live|staging|stage|stg|preprod|uat|qa|preview|canary|sandbox|dev|develop|development|test|testing|local)$/;

/**
 * Is this value too ordinary to be matched as the given kind? Environment
 * words belong in `stage`; everything else must be specific to the repository.
 */
export function isGenericName(kind: string, value: string): boolean {
  const v = value.toLowerCase().trim();
  if (!v || v.includes('redacted')) return true;
  if (kind === 'stage' || kind === 'path' || kind === 'var' || kind === 'remote') return false;
  if (/[\s"'`$<>{}()*?[\]|\\,;]/.test(v)) return true;
  if (GENERIC.has(v)) return true;
  if (kind === 'namespace' || kind === 'context') return v.length < 2;
  if (ENV_WORD.test(v)) return true;
  if (kind === 'host') return isLocalHost(v) || isServiceHost(v) || v.length < 4;
  if (v.length < 3) return true;
  if (/^\d+$/.test(v) && v.length < 6) return true;
  return false;
}

// ── variable names ──────────────────────────────────────────────────────────

const VAR_PROD = /(?:^|_)(?:PROD|PRODUCTION|PRD|LIVE)(?:_|$)/;
const VAR_STAGING = /(?:^|_)(?:STAGING|STAGE|STG|PREPROD|UAT|QA|PREVIEW|SANDBOX)(?:_|$)/;
const VAR_DEV = /(?:^|_)(?:DEV|DEVELOPMENT|TEST|TESTING|LOCAL|CI|E2E)(?:_|$)/;

/** Tier named inside an environment variable NAME: `PROD_DATABASE_URL`, `DATABASE_URL_STAGING`. */
export function tierOfVarName(key: string): Tier | null {
  const k = key.toUpperCase();
  // What a CI service sets itself says where a build runs, not what it is for.
  if (/^(?:CI_(?:COMMIT|PIPELINE|JOB|PROJECT|REGISTRY|SERVER|DEFAULT|MERGE|ENVIRONMENT|API|NODE|RUNNER|REPOSITORY)|GITHUB_|GITLAB_|CIRCLE_|BUILDKITE_|DRONE_|TRAVIS_|BITBUCKET_|BUILD_(?:BUILD|SOURCE))/.test(k)) return null;
  if (VAR_PROD.test(k)) return 'prod';
  if (VAR_STAGING.test(k)) return 'staging';
  if (VAR_DEV.test(k)) return 'dev';
  return null;
}

/** Variable names whose value is public by construction (shipped to browsers). */
export function isPublicVar(key: string): boolean {
  return /^(?:NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_|EXPO_PUBLIC_|NUXT_PUBLIC_|GATSBY_)/.test(key);
}
