// What a configuration value names, judged by the key it sits under and by its
// own shape: `templatesBucket: acme-x` is a bucket, `arn:aws:iam::2222…` names
// an account, `https://app.acme.io` names a host.

import type { TargetKind } from '../types';
import { isGenericName, isLocalHost, isServiceHost } from './labels';

export interface Typed { kind: TargetKind; value: string; /** The address of a database, a bucket or a broker: nobody configures a stranger's. */ data?: boolean; /** Its own address says it is on this machine. */ local?: boolean; /** …by the short name of a service beside it only. */ service?: boolean }

const FQDN = /^(?=.{4,200}$)(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9])?\.)+[a-z][a-z0-9-]{1,30}$/i;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const URL = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/\s]*@)?([^/?#\s]*)([^?#\s]*)/i;
const DB_SCHEME = /^(?:postgres|postgresql|mysql|mysql2|mariadb|mongodb|mongodb\+srv|mssql|sqlserver|cockroachdb|clickhouse|redshift|snowflake|jdbc)(?:\+[a-z0-9]+)?$/i;
const BUCKET_SCHEME = /^(?:s3|s3a|gs|gcs|r2|b2|abfs|abfss|wasb|wasbs)$/i;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}[A-Za-z0-9_]$/;

// Addresses every project shares; naming one says nothing about this repository.
const PUBLIC_HOST = /(?:^|\.)(?:github\.com|githubusercontent\.com|gitlab\.com|bitbucket\.org|npmjs\.org|npmjs\.com|pypi\.org|crates\.io|rubygems\.org|docker\.io|docker\.com|quay\.io|ghcr\.io|gcr\.io|pkg\.dev|k8s\.io|googleapis\.com|cloudflare\.com|vercel\.sh|vercel\.com|netlify\.com|heroku\.com|fly\.io|render\.com|railway\.app|stripe\.com|sentry\.io|slack\.com|openai\.com|anthropic\.com|google\.com|schema\.org|json-schema\.org|schemastore\.org|w3\.org|shields\.io|badge\.fury\.io|badgen\.net|coveralls\.io|codeclimate\.com|star-history\.com|contrib\.rocks|deepwiki\.com|apache\.org|terraform\.io|hashicorp\.com|datadoghq\.com|posthog\.com|segment\.io|launchdarkly\.com|sendgrid\.net|mailgun\.net|resend\.com|twilio\.com|amazonaws\.com|azure\.com|digitalocean\.com|supabase\.com|neon\.tech|expo\.dev|pulumi\.com|getsentry\.com|nodesource\.com|kernel\.org|debian\.org|ubuntu\.com|alpinelinux\.org|localhost|modelcontextprotocol\.io|sigstore\.dev|codecov\.io|sonarcloud\.io|snyk\.io|discord\.com|telegram\.org|pagerduty\.com|opsgenie\.com|atlassian\.net|atlassian\.com|microsoft\.com|microsoftonline\.com|nuget\.org|maven\.org|sonatype\.org|gradle\.org|hex\.pm|packagist\.org|getcomposer\.org|pub\.dev|cocoapods\.org|jsr\.io|deno\.land|esm\.sh|unpkg\.com|jsdelivr\.net|cloudflare-dns\.com|letsencrypt\.org|rust-lang\.org|rustup\.rs|python\.org|python-poetry\.org|astral\.sh|nodejs\.org|yarnpkg\.com|bun\.sh|golang\.org|go\.dev|jfrog\.io|helm\.sh|helm\.pm|istio\.io|cncf\.io|grafana\.com|newrelic\.com|honeycomb\.io|rollbar\.com|bugsnag\.com|algolia\.net|auth0\.com|okta\.com|clerk\.dev|clerk\.com|paypal\.com|plaid\.com|shopify\.com|appleid\.apple\.com|apple\.com|facebook\.com|twitter\.com|x\.com|linkedin\.com|notion\.so|airtable\.com|linear\.app|circleci\.com|travis-ci\.(?:com|org)|buildkite\.com|chromatic\.com|expo\.io|mozilla\.org|wikipedia\.org|example\.(?:com|org|net))$/i;
// …unless the first part is a name of this repository's own.
const TENANT_HOST = /^([a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*)\.(?:s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com|rds\.amazonaws\.com|[a-z0-9-]+\.rds\.amazonaws\.com|cache\.amazonaws\.com|elb\.amazonaws\.com|execute-api\.[a-z0-9-]+\.amazonaws\.com|neon\.tech|supabase\.(?:co|com)|herokuapp\.com|fly\.dev|vercel\.app|netlify\.app|onrender\.com|railway\.app|up\.railway\.app|azurewebsites\.net|database\.windows\.net|run\.app|web\.app|firebaseapp\.com|workers\.dev|pages\.dev|mongodb\.net|upstash\.io|cloudfront\.net|ondigitalocean\.(?:app|com)|psdb\.cloud|planetscale\.com|[a-z0-9-]+\.database\.azure\.com|azurecontainerapps\.io|azurestaticapps\.net|(?:blob|file|queue|table|dfs)\.core\.windows\.net|redis\.cache\.windows\.net|documents\.azure\.com|cosmos\.azure\.com|servicebus\.windows\.net|azurecr\.io|gigalixirapp\.com|scalingo\.io|cleverapps\.io|koyeb\.app|northflank\.app|platformsh\.site|myshopify\.com|supabase\.in|turso\.io|snowflakecomputing\.com|cloud\.databricks\.com|azuredatabricks\.net|on\.aws|awsapprunner\.com|elasticbeanstalk\.com|amplifyapp\.com|(?:redshift|es|docdb|aoss|mq|kafka)\.[a-z0-9-]*\.?amazonaws\.com|[a-z0-9-]+\.(?:redshift|es|docdb|mq|kafka)\.amazonaws\.com|digitaloceanspaces\.com|r2\.cloudflarestorage\.com|hasura\.app|convex\.cloud|redislabs\.com|redis-cloud\.com|aivencloud\.com|timescale\.com|cockroachlabs\.cloud|elastic-cloud\.com|cloudamqp\.com|confluent\.cloud|deno\.dev|surge\.sh|github\.io|gitlab\.io|vapor-farm-[a-z0-9]+\.com|laravel\.cloud|zeabur\.app|sevalla\.app|deta\.app)$/i;

/** An address a platform hands out to one customer (`acme.fly.dev`). */
export function isTenantHost(host: string): boolean {
  return TENANT_HOST.test(host.toLowerCase());
}

/** Is this a host a rule may be written on? */
export function ownHost(host: string): boolean {
  const h = host.toLowerCase();
  if (!h || isLocalHost(h) || isServiceHost(h)) return false;
  if (TENANT_HOST.test(h)) return true;
  if (/^(?:sqs|sns|s3|sts|iam|ecs|ec2|lambda|dynamodb|logs|kms|ssm|secretsmanager|monitoring|email|events|states|kinesis)\b/.test(h) && h.endsWith('.amazonaws.com')) return false;
  if (/\.dkr\.ecr\./.test(h)) return false;
  return !PUBLIC_HOST.test(h);
}

export function hostOf(raw: string): string {
  return raw.toLowerCase().replace(/^\[|\]$/g, '').replace(/:\d+$/, '');
}

/** AWS account ids inside ARNs, registry hosts and queue URLs. */
export function accountsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/arn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:(\d{12})(?!\d)/g)) out.add(m[1] ?? '');
  for (const m of text.matchAll(/(?<!\d)(\d{12})\.dkr\.ecr\./g)) out.add(m[1] ?? '');
  for (const m of text.matchAll(/amazonaws\.com\/(\d{12})\//g)) out.add(m[1] ?? '');
  out.delete('000000000000');
  out.delete('');
  return [...out];
}

/** GCP projects inside service account addresses and Cloud SQL connection names. */
export function gcpProjectsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/@([a-z][a-z0-9-]{4,28}[a-z0-9])\.iam\.gserviceaccount\.com/g)) out.add(m[1] ?? '');
  for (const m of text.matchAll(/(?<![\w-])([a-z][a-z0-9-]{4,28}[a-z0-9]):[a-z]+-[a-z]+\d:([a-z][a-z0-9-]*)/g)) out.add(m[1] ?? '');
  out.delete('');
  return [...out];
}

/** Cloud SQL instances named by a connection string (`project:region:instance`). */
export function sqlInstancesIn(text: string): string[] {
  return [...new Set([...text.matchAll(/(?<![\w-])[a-z][a-z0-9-]{4,28}[a-z0-9]:[a-z]+-[a-z]+\d:([a-z][a-z0-9-]*)/g)].map((m) => m[1] ?? '').filter(Boolean))];
}

export function namesInUrl(value: string): Typed[] {
  const m = URL.exec(value.trim().replace(/^jdbc:/i, ''));
  if (!m) return [];
  const scheme = (m[1] ?? '').toLowerCase();
  const host = hostOf(m[2] ?? '');
  const out: Typed[] = [];
  if (BUCKET_SCHEME.test(scheme)) {
    if (host && NAME.test(host)) out.push({ kind: 'bucket', value: host });
    return out;
  }
  if (host && !/[${}<>]/.test(host)) {
    if (ownHost(host) || (DB_SCHEME.test(scheme) && IPV4.test(host))) out.push({ kind: 'host', value: host, ...(DB_SCHEME.test(scheme) || /^(?:rediss?|amqps?|kafka|nats|mqtts?|elasticsearch|ssh|s?ftp)$/.test(scheme) ? { data: true } : {}) });
    if (DB_SCHEME.test(scheme)) {
      const db = (m[3] ?? '').replace(/^\/+/, '').split('/')[0] ?? '';
      if (db && NAME.test(db)) out.push({ kind: 'db', value: db, ...(isLocalHost(host) || isServiceHost(host) ? { local: true, ...(isLocalHost(host) ? {} : { service: true }) } : {}) });
    }
  }
  return out;
}

function kindOfKey(key: string, value: string): TargetKind | null {
  const k = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-.\s]+/g, '_').toLowerCase();
  if (/(?:^|_)buckets?(?:_name|_id)?$/.test(k) || /(?:^|_)s3$/.test(k)) return 'bucket';
  if (/(?:^|_)(?:project|project_id|project_ref|project_name|gcp_project|google_cloud_project|gcloud_project)$/.test(k)) return 'project';
  if (/(?:^|_)(?:account|account_id|aws_account|aws_account_id|subscription|subscription_id|allowed_account_ids)$/.test(k)) return /\d{6,}|^[0-9a-f-]{30,}$|-/.test(value) ? 'project' : null;
  if (/(?:^|_)(?:aws_profile|profile)$/.test(k)) return /[-_]/.test(value) || value.length >= 6 ? 'project' : null;
  if (/(?:^|_)(?:resource_group|resource_group_name)$/.test(k)) return 'project';
  if (/(?:^|_)(?:namespace|kube_namespace|k8s_namespace)$/.test(k)) return 'namespace';
  if (/(?:^|_)(?:kube_context|kubecontext|k8s_context|cluster|cluster_name|cluster_id|ecs_cluster|eks_cluster|gke_cluster)$/.test(k)) return 'context';
  if (/(?:^|_)(?:dataset|dataset_id|bq_dataset)$/.test(k)) return 'dataset';
  if (/(?:^|_)(?:table_name|dynamodb_table|database|database_name|db_name|dbname|db|mysql_database|postgres_db|pgdatabase|db_instance|db_instance_identifier|db_instance_id|identifier|cluster_identifier|instance_connection_name)$/.test(k)) return 'db';
  if (/(?:^|_)(?:queue|queue_name|topic|topic_name|function_name|service_name|app|app_name|heroku_app_name|fly_app|site_id|site_name|stack|stack_name|lambda|distribution_id|worker_name|service_id|ecs_service)$/.test(k)) return 'app';
  if (/(?:^|_)(?:host|hostname|domain|domain_name|api_domain|endpoint|server|servers|hosts|fqdn|url|site_url|base_url|address|addr|app_host|db_host|redis_host|origin|app_server|target|ssh)$/.test(k)) return 'host';
  return null;
}

/** Everything a scalar under this key names, typed. */
export function typedNames(key: string, raw: string): Typed[] {
  const value = raw.trim().replace(/^["']|["']$/g, '');
  if (!value || value.length > 300) return [];
  const out: Typed[] = [];
  for (const account of accountsIn(value)) out.push({ kind: 'project', value: account });
  for (const project of gcpProjectsIn(value)) out.push({ kind: 'project', value: project });
  for (const instance of sqlInstancesIn(value)) out.push({ kind: 'db', value: instance });
  if (/:\/\//.test(value)) {
    out.push(...namesInUrl(value));
    return out;
  }
  // `Host=db.acme.io;Database=core`, `Server=tcp:acme.database.windows.net,1433;Initial Catalog=core`
  if (/(?:^|;)\s*(?:Host|Server|Data Source)\s*=/i.test(value)) {
    const at = (re: RegExp) => re.exec(value)?.[1]?.trim() ?? '';
    const host = hostOf(at(/(?:^|;)\s*(?:Host|Server|Data Source|Address)\s*=\s*(?:tcp:)?([^;,\\]+)/i));
    const db = at(/(?:^|;)\s*(?:Database|Initial Catalog)\s*=\s*([^;]+)/i);
    if (host && (ownHost(host) || (IPV4.test(host) && !isLocalHost(host)))) {
      out.push({ kind: 'host', value: host, data: true });
      if (NAME.test(db)) out.push({ kind: 'db', value: db });
    } else if (NAME.test(db) && isLocalHost(host)) out.push({ kind: 'db', value: db, local: true });
    return out;
  }
  if (/\s/.test(value) || /[${}<>()*|`[\]]/.test(value)) return out;
  const kind = kindOfKey(key, value);
  // `RAW_BUCKET = Variable.get("raw_bucket")` gives the name of a setting, `stack: heroku-24` the image an app runs on.
  if (value.toLowerCase().replace(/[^a-z0-9]+/g, '') === key.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]+/g, '') || /^(?:heroku-\d+|cedar-\d+|container)$/.test(value)) return out;
  if (kind === 'host') {
    const host = hostOf(value);
    if ((FQDN.test(host) && ownHost(host)) || (IPV4.test(host) && !isLocalHost(host))) out.push({ kind: 'host', value: host });
  } else if (kind && NAME.test(value) && !isGenericName(kind, value)) {
    out.push({ kind, value });
  }
  return out;
}
