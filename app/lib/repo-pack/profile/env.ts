// Env files: the most direct statement a repository makes about its
// environments. The digest carries key names and value SHAPES only (a URL's
// host and path, a short plain value, or "a secret of length N").

import type { DigestEnvFile, EnvVarFact, TargetKind } from '../types';
import { isLocalHost, isPublicVar, isServiceHost, labelInName, tierOfLabel, tierOfVarName, type Tier } from './labels';
import { normPath, type Scan } from './scan';
import { envFileKind, isSecretVarName } from './tree';

const DB_SCHEMES = /^(?:postgres|postgresql|pg|pgsql|mysql|mysql2|mariadb|mongodb|mongodb\+srv|mssql|sqlserver|cockroachdb|cockroach|clickhouse|oracle|db2|timescale|trino|presto|snowflake|redshift|jdbc)(?:\+[a-z0-9]+)?$/i;
const BUCKET_SCHEMES = /^(?:s3|s3a|s3n|gs|gcs|r2|b2|wasb|wasbs|abfs|abfss)$/i;
const PLACEHOLDER = /^(?:host|hostname|your[-_.]?.*|my[-_.]?(?:host|db|database|app|bucket|project).*|example(?:\..*)?|.*\.example\.(?:com|org|net)|example\.(?:com|org|net)|changeme|change[-_]me|todo|xxx+|placeholder|dbname|db_name|database_name|username|user|password|<.*>|\{.*\}|\$.*|foo|bar|baz|undefined|null|none)$/i;

/** What a plain (non-URL) value under this key names, if anything. */
function plainKind(key: string): TargetKind | null {
  const k = key.toUpperCase();
  if (/(?:^|_)(?:HOST|HOSTNAME|SERVER|ENDPOINT|ADDR|ADDRESS)$/.test(k) && !/ALLOWED|BIND|LISTEN|SMTP|MAIL/.test(k)) return 'host';
  if (/^(?:PGDATABASE|MYSQL_DATABASE|POSTGRES_DB|MONGO_INITDB_DATABASE|DB_NAME|DB_DATABASE|DATABASE_NAME|DATABASE|DBNAME)$/.test(k)
    || /_(?:DB_NAME|DATABASE_NAME|DBNAME|DATABASE)$/.test(k)) return 'db';
  if (/(?:^|_)BUCKET(?:_NAME)?$/.test(k)) return 'bucket';
  if (/(?:^|_)(?:PROJECT_ID|PROJECT_REF|GCP_PROJECT|GCLOUD_PROJECT|GOOGLE_CLOUD_PROJECT|AWS_PROFILE|ACCOUNT_ID|SUBSCRIPTION_ID|PROJECT)$/.test(k)) return 'project';
  if (/(?:^|_)(?:NAMESPACE|KUBE_NAMESPACE|K8S_NAMESPACE)$/.test(k)) return 'namespace';
  if (/(?:^|_)(?:KUBE_?CONTEXT|K8S_CONTEXT|CLUSTER_NAME|CLUSTER)$/.test(k)) return 'context';
  if (/^(?:FLY_APP|FLY_APP_NAME|HEROKU_APP|HEROKU_APP_NAME|RENDER_SERVICE|RAILWAY_SERVICE|APP_NAME|SERVICE_NAME)$/.test(k)) return 'app';
  if (/(?:^|_)(?:DATASET|BQ_DATASET|SCHEMA_NAME)$/.test(k)) return 'dataset';
  return null;
}

const STAGE_KEYS = /^(?:NODE_ENV|RAILS_ENV|RACK_ENV|APP_ENV|APP_ENVIRONMENT|ENVIRONMENT|ENV|STAGE|DEPLOY_ENV|DJANGO_ENV|FLASK_ENV|MIX_ENV|VERCEL_ENV|SENTRY_ENVIRONMENT|ASPNETCORE_ENVIRONMENT|SPRING_PROFILES_ACTIVE)$/;
// Keys whose URL is where the application's own data lives.
const DATA_URL_KEY = /(?:DATABASE|DB|POSTGRES|PG|MYSQL|MONGO|REDIS|SUPABASE|NEON|DIRECT|SHADOW|CLICKHOUSE|ELASTIC|OPENSEARCH|AMQP|RABBIT|KAFKA|S3|BUCKET|STORAGE)/i;

export interface EnvFinding {
  file: string;
  key: string;
  kind: TargetKind;
  value: string;
  /** Tier the file name or the key name states; null in plain `.env` / `.env.local`. */
  tier: Tier | null;
  local: boolean;
  template: boolean;
  /** The key holds application data (a database, a cache, a bucket). */
  data: boolean;
  /** Its side comes from the documentation, not from the file's name. */
  told?: boolean;
}

export interface EnvResult {
  findings: EnvFinding[];
  secretVars: string[];
  /** Variable names whose NAME says production: `PROD_DATABASE_URL`. */
  prodVars: Array<{ key: string; file: string }>;
  /** True when the repository has a real, plain `.env` or `.env.local`. */
  hasDefaultFile: boolean;
}

function dbNameFromPath(path: string): string | null {
  const name = path.replace(/^\/+/, '').split(/[/?#]/)[0] ?? '';
  if (!name || /^\d+$/.test(name)) return null;
  return decodeSafe(name);
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function findingsOf(file: DigestEnvFile, v: EnvVarFact): Array<{ kind: TargetKind; value: string; local: boolean }> {
  const out: Array<{ kind: TargetKind; value: string; local: boolean }> = [];
  if (v.shape === 'url') {
    const host = String(v.host ?? '').toLowerCase();
    const scheme = String(v.scheme ?? '').toLowerCase();
    const local = !host || isLocalHost(host) || isServiceHost(host);
    if (BUCKET_SCHEMES.test(scheme)) {
      if (host && !PLACEHOLDER.test(host)) out.push({ kind: 'bucket', value: host, local: false });
      return out;
    }
    if (scheme === 'file' || scheme === 'sqlite' || scheme === 'sqlite3') return out;
    if (host && !PLACEHOLDER.test(host)) out.push({ kind: 'host', value: host, local });
    if (DB_SCHEMES.test(scheme)) {
      const db = dbNameFromPath(String(v.path ?? ''));
      if (db && !PLACEHOLDER.test(db)) out.push({ kind: 'db', value: db, local });
    }
    return out;
  }
  if (v.shape === 'plain') {
    const value = String(v.value ?? '').trim();
    if (!value || PLACEHOLDER.test(value) || /\s/.test(value)) return out;
    const kind = plainKind(v.key);
    if (kind === 'host') {
      const host = value.toLowerCase().replace(/:\d+$/, '');
      if (/^[a-z0-9.-]+$/.test(host)) out.push({ kind, value: host, local: isLocalHost(host) || isServiceHost(host) });
    } else if (kind) {
      out.push({ kind, value, local: false });
    } else if (STAGE_KEYS.test(v.key.toUpperCase())) {
      out.push({ kind: 'stage', value: value.toLowerCase(), local: false });
    }
  }
  return out;
}

/**
 * One env file leads to a database elsewhere while the others stay on this
 * machine, and its name is no usual word (`.env.shelter`): that is the real one.
 */
function onlyRemote(scan: Scan, files: DigestEnvFile[]): string | null {
  const away: string[] = [];
  let here = false;
  for (const file of files) {
    const path = normPath(file.path);
    const hosts = file.vars.flatMap((v) => (v && v.shape === 'url' && DATA_URL_KEY.test(v.key ?? '') ? [String(v.host ?? '').toLowerCase()] : [])).filter((h) => h && !PLACEHOLDER.test(h));
    if (hosts.length === 0) continue;
    const local = hosts.every((h) => isLocalHost(h) || isServiceHost(h));
    if (local) here = true;
    else if (!envFileKind(path).template) away.push(path);
  }
  const one = away[0];
  if (!here || away.length !== 1 || !one || envFileKind(one).tier || scan.envSaid.has(one)) return null;
  // `.env` and `.env.local` are whatever this machine works on; those are asked about, not judged.
  return /(?:^|\/)\.env\.(?!local$)[a-z][\w-]*$/.test(one) ? one : null;
}

export function scanEnvFiles(scan: Scan): EnvResult {
  const findings: EnvFinding[] = [];
  const secretVars = new Set<string>();
  const prodVars: Array<{ key: string; file: string }> = [];
  let hasDefaultFile = false;

  const files = [...(scan.digest.env_files ?? [])]
    .filter((f) => f && typeof f.path === 'string' && Array.isArray(f.vars))
    .sort((a, b) => a.path.localeCompare(b.path));

  const alone = onlyRemote(scan, files);
  for (const file of files) {
    const path = normPath(file.path);
    const named = envFileKind(path);
    if (!named.template && named.tier == null) hasDefaultFile = true;
    const told = named.template || named.tier ? null : scan.envSaid.get(path)?.tier ?? (path === alone ? 'prod' : null);
    const kind = told ? { ...named, tier: told } : named;

    for (const v of file.vars) {
      if (!v || typeof v.key !== 'string') continue;
      const keyTier = tierOfVarName(v.key);
      if (keyTier === 'prod' && !prodVars.some((p) => p.key === v.key)) prodVars.push({ key: v.key, file: path });
      if (!kind.template && v.shape === 'secret' && !isPublicVar(v.key)) secretVars.add(v.key);
      if (kind.template && (v.shape === 'empty' || v.shape === 'secret') && isSecretVarName(v.key) && !isPublicVar(v.key)) secretVars.add(v.key);

      for (const found of findingsOf(file, v)) {
        findings.push({
          file: path,
          key: v.key,
          kind: found.kind,
          value: found.value,
          tier: keyTier ?? kind.tier,
          local: found.local,
          template: kind.template,
          data: DATA_URL_KEY.test(v.key),
          ...(told ? { told: true } : {}),
        });
      }
    }
  }

  // Turn findings into facts. Local addresses make their database names safe;
  // a name's own label ("shop_test") speaks when the file does not.
  for (const f of findings) {
    if (f.kind === 'stage') {
      const tier = tierOfLabel(f.value, true);
      if (tier && !f.template) scan.note('stage', f.value, tier, f.file, `${f.key} is set to ${f.value}.`, { family: 'stage' });
      continue;
    }
    if (f.kind === 'host' && f.local) continue;
    const fromName = labelInName(f.value)?.tier ?? null;
    if (f.local) {
      // A database on localhost or on a compose service is a local database.
      if (f.kind === 'db') scan.note('db', f.value, 'dev', f.file, `${f.key} points at ${f.value} on this machine.`, { family: 'env-db' });
      continue;
    }
    if (f.template) {
      // Templates hold examples. A labelled non-local value is worth a look, nothing more.
      const tier = f.tier ?? fromName;
      if (tier && tier !== 'prod') scan.note(f.kind, f.value, tier, f.file, `Template value of ${f.key}.`, { family: `env-${f.kind}` });
      else if (tier === 'prod') scan.note(f.kind, f.value, 'prod', f.file, `Template value of ${f.key}.`, { family: `env-${f.kind}`, weak: true });
      continue;
    }
    const tier = f.tier ?? null;
    const where = f.told && f.file === alone ? `${f.file}, the only env file here that leaves this machine,` : f.told ? `${f.file}, which the documentation describes as ${tier === 'prod' ? 'the real one' : 'one to work with'},` : tier === 'prod' ? 'the production env file' : tier ? 'a non-production env file' : 'the default env file';
    const sentence = f.tier && tierOfVarName(f.key) === f.tier
      ? `${f.key} names ${f.value}.`
      : `${f.key} in ${where} points at ${f.value}.`;
    scan.note(f.kind, f.value, tier ?? fromName, f.file, sentence, { family: `env-${f.kind}` });
  }

  for (const file of files) {
    const path = normPath(file.path);
    const kind = envFileKind(path);
    const said = scan.envSaid.get(path);
    if (!kind.template && !kind.tier && (path === alone || said?.tier === 'prod')) {
      scan.note('path', path, 'prod', path === alone ? path : said?.file ?? path, path === alone ? 'The only env file here whose database is not on this machine.' : 'The documentation describes this env file as the real one.', { family: 'env-file' });
    }
    if (kind.template || !kind.tier || !kind.label) continue;
    if (kind.tier === 'prod') {
      scan.note('path', path, 'prod', path, 'The name of this env file says production.', { family: 'env-file' });
      scan.note('stage', kind.label, 'prod', path, `An env file is named for ${kind.label}.`, { family: 'stage' });
    } else {
      scan.note('path', path, kind.tier, path, `The name of this env file says ${kind.label}.`, { family: 'env-file' });
      scan.note('stage', kind.label, kind.tier, path, `An env file is named for ${kind.label}.`, { family: 'stage' });
    }
  }

  return { findings, secretVars: [...secretVars].sort(), prodVars, hasDefaultFile };
}
