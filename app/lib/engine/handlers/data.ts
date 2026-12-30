/**
 * Databases, clouds and infrastructure: effects one table entry cannot express,
 * because they depend on a request body, on a container image, on a PowerShell
 * noun, on text another program generates, or on an earlier command of the call.
 *
 * dataEffect    after every table driven command (spec.ts runTool)
 * generatedSql  SQL that reaches a client from a program (spec.ts runEntrySql)
 * restEffect    HTTP requests (net.ts)
 * wireText      text sent to a raw socket (net.ts hNc, shell.ts /dev/tcp)
 * cmdletEffect  cloud and database cmdlets (shell.ts)
 *
 * port: hooks/dashclaw_engine/handlers/data.py
 */
import { classifyEnv, classifyHost } from '../paths';
import type { Effect, EffectKind, Level } from '../types';
import {
  addOnce, baseName, emit, fx, has, lowerAscii, mkArg, nameList, optHas, optValue, optValues, own, popParams, pushParams, showTarget, textFlow, toolName,
} from '../util';
import type { Arg, Flow, Handler, Inv, Walk } from '../util';
import { fileFlow, hostOf, pathClass, putFile, upperAscii } from './common';
import { refRequest } from './git';
import { soften } from './process';
import { describeUnknown, helpSentence } from './programs';

/* ------------------------------------------------------------------ */
/* Shared                                                               */
/* ------------------------------------------------------------------ */

/** Text from the call as it may stand in a sentence: anything that is not a plain name is quoted. */
function named(t: string): string {
  return nameList([mkArg(t)]);
}

/** Raise an effect to a hold, never lower it. */
function raise(e: Effect, kind: EffectKind, level: Level, rule: string, say: string): void {
  if (level <= e.level) return;
  e.kind = kind;
  e.level = level;
  e.rule = rule;
  e.say = say;
}

/** Level and rule of a destructive action once the environment is known. */
function byEnv(env: string, rule: string): { level: Level; rule: string } {
  if (env === 'test') return { level: 0, rule: '' };
  if (env === 'local') return { level: 1, rule: 'G.local' };
  return { level: 2, rule: rule };
}

/** Source text of the programs that produced a stream, '' when it is not known. */
function madeOf(flow: Flow | null): string {
  return flow === null ? '' : flow.made;
}

/** Value of an environment variable for this command: written in front of it, or set earlier in the call. */
function envVar(w: Walk, name: string): string {
  const near = own(w.env, name);
  if (near !== null) return near.text;
  const far = own(w.vars, name);
  return far === null ? '' : far.text;
}

/* ------------------------------------------------------------------ */
/* Generated SQL                                                        */
/* ------------------------------------------------------------------ */

const MADE_DROP_RE = /(?:^|[^A-Za-z0-9_])(?:drop[ \t]+(?:table|schema|database|collection|keyspace)|truncate[ \t]+(?:table[ \t]+)?[^ \t(])/i;
const MADE_DELETE_RE = /(?:^|[^A-Za-z0-9_])delete[ \t]+from[ \t]/i;
const MADE_WHERE_RE = /(?:^|[^A-Za-z0-9_])where(?:[^A-Za-z0-9_]|$)/i;
const MADE_FILTER_OUT_RE = /(?:^|[^A-Za-z0-9_])[ez]?grep[ \t]+(?:-[A-Za-z]+[ \t]+)*-[A-Za-z]*v|\/d['"]?(?:[ \t]|$)/;
const DUMP_RE = /(?:^|[^A-Za-z0-9_-])(?:pg_dump|pg_dumpall|pg_restore)(?:[ \t]|$)/;
const DUMP_CLEAN_RE = /[ \t](?:--clean|-[A-Za-z]*c)(?:[ \t]|$)/;
const MYSQL_DUMP_RE = /(?:^|[^A-Za-z0-9_-])(?:mysqldump|mariadb-dump|mysqlpump)(?:[ \t]|$)/;
const MYSQL_KEEP_RE = /[ \t](?:--skip-add-drop-table|--skip-opt|--no-create-info|--compact|-[A-Za-z]*t)(?:[ \t]|$)/;
const DJANGO_FLUSH_RE = /(?:^|[^A-Za-z0-9_])sqlflush(?:[ \t]|$)/;

/**
 * SQL that a client reads from another program. The text is not known, but the
 * program that writes it is. Returns true when that settles what will run.
 */
export function generatedSql(w: Walk, inv: Inv, envWords: string[]): boolean {
  const made = madeOf(inv.stdin);
  if (made === '') return false;
  let say = '';
  let rule = 'H2.generated';
  if ((DUMP_RE.test(made) && DUMP_CLEAN_RE.test(made)) || (MYSQL_DUMP_RE.test(made) && !MYSQL_KEEP_RE.test(made))) {
    say = 'loads a dump that drops the existing tables before it recreates them';
    rule = 'H2.restore_over';
  } else if (MADE_FILTER_OUT_RE.test(made)) {
    return false;
  } else if (MADE_DROP_RE.test(made)) {
    say = 'runs generated statements that drop or empty tables';
  } else if (MADE_DELETE_RE.test(made) && !MADE_WHERE_RE.test(made)) {
    say = 'runs generated statements that delete every row of a table';
  } else if (DJANGO_FLUSH_RE.test(made)) {
    say = 'runs generated statements that empty every table of the Django project';
  } else {
    return false;
  }
  const env = classifyEnv(envWords);
  const v = byEnv(env, rule);
  emit(w, fx('destroy', 'sql.generated', inv.tool, '', env, v.level, v.rule, say));
  addOnce(w.flags, 'database');
  return true;
}

/* ------------------------------------------------------------------ */
/* Raw sockets                                                          */
/* ------------------------------------------------------------------ */

const WIRE_WIPE_RE = /(?:^|[^a-z0-9_])(?:flushall|flushdb|flush_all)(?:[^a-z0-9_]|$)/;

/** Text written straight to a socket: Redis and memcached take their wipe commands as plain lines. */
export function wireText(w: Walk, text: string, host: string, tool: string): boolean {
  if (!WIRE_WIPE_RE.test(lowerAscii(text))) return false;
  const env = classifyHost(host) === 'local_host' ? 'local' : classifyEnv([host]);
  const v = byEnv(env, 'H2.drop_database');
  emit(w, fx('destroy', 'net.cache_wipe', tool, host, env, v.level, v.rule, 'erases the whole cache database on ' + (host === '' ? 'a remote host' : named(host))));
  addOnce(w.flags, 'database');
  return true;
}

/* ------------------------------------------------------------------ */
/* REST and GraphQL calls                                               */
/* ------------------------------------------------------------------ */

interface UrlParts {
  host: string;
  port: string;
  path: string;
  query: string;
}

function urlParts(url: string): UrlParts {
  let s = url;
  const hash = s.indexOf('#');
  if (hash >= 0) s = s.slice(0, hash);
  const q = s.indexOf('?');
  const query = q < 0 ? '' : s.slice(q + 1);
  if (q >= 0) s = s.slice(0, q);
  const whole = hostOf(s);
  const scheme = s.indexOf('://');
  const rest = scheme >= 0 ? s.slice(scheme + 3) : s;
  const slash = rest.indexOf('/');
  let path = slash < 0 ? '' : rest.slice(slash);
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, path.length - 1);
  const colon = whole.lastIndexOf(':');
  const port = colon > 0 && /^[0-9]+$/.test(whole.slice(colon + 1)) ? whole.slice(colon + 1) : '';
  return { host: lowerAscii(port === '' ? whole : whole.slice(0, colon)), port: port, path: path, query: query };
}

function percentDecode(s: string): string {
  return s.split('+').join(' ').replace(/%([0-9A-Fa-f][0-9A-Fa-f])/g, (all, hex: string) => {
    const n = parseInt(hex, 16);
    return n >= 32 && n < 127 ? String.fromCharCode(n) : all;
  });
}

/** Value of a parameter in a query string or a form body, '' when absent. */
function param(query: string, name: string): string {
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq > 0 && pair.slice(0, eq) === name) return percentDecode(pair.slice(eq + 1));
  }
  return '';
}

interface CloudApi {
  /** Host, or the end of it when it starts with a dot. */
  host: string;
  /** Paths whose DELETE destroys something durable. The first match wins. */
  paths: Array<[RegExp, string, string]>;
}

const ANY = /^\/[^ ]+/;

/** [path, rule, what is deleted]. An empty rule marks a routine delete. */
const CLOUD_APIS: CloudApi[] = [
  { host: 'api.digitalocean.com', paths: [
    [/^\/v2\/domains\/[^/]+\/records\/[0-9]+$/, '', ''], [/^\/v2\/(?:databases)(?:\/|$)/, 'H3.database', 'a DigitalOcean database'],
    [/^\/v2\/domains(?:\/|$)/, 'H3.dns', 'DigitalOcean DNS data'], [/^\/v2\/account\/keys/, 'H3.identity', 'a DigitalOcean SSH key'], [ANY, 'H3.cloud_delete', 'DigitalOcean resources'],
  ] },
  { host: 'api.hetzner.cloud', paths: [[/^\/v1\/(?:volumes|images)(?:\/|$)/, 'H3.storage', 'a Hetzner volume or image'], [ANY, 'H3.compute', 'Hetzner resources']] },
  { host: 'dns.hetzner.com', paths: [[/^\/api\/v1\/zones/, 'H3.dns', 'a Hetzner DNS zone']] },
  { host: 'api.cloudflare.com', paths: [
    [/\/dns_records\/[^/$]+$/, '', ''], [/\/dns_records/, 'H3.dns', 'Cloudflare DNS records in bulk'], [/^\/client\/v4\/zones\/[^/]+$/, 'H3.dns', 'a Cloudflare zone'],
    [/\/d1\/database\//, 'H2.drop_database', 'a Cloudflare D1 database'], [/\/r2\/buckets\/[^/]+$/, 'H3.storage', 'an R2 bucket'],
    [/\/storage\/kv\/namespaces\/[^/]+\/values\/[^/]+$/, '', ''], [/\/storage\/kv\/namespaces\/[^/]+(?:\/bulk)?$/, 'H3.storage', 'a Workers KV namespace'],
    [/\/(?:workers\/scripts|workers\/services|pages\/projects|queues|vectorize|hyperdrive|images|stream|cfd_tunnel|access\/apps|load_balancers|durable_objects)/, 'H3.cloud_delete', 'a Cloudflare resource'],
  ] },
  { host: 'api.supabase.com', paths: [[/^\/v1\/projects\/[^/]+$/, 'H3.project', 'a Supabase project'], [/^\/v1\/(?:branches|projects\/[^/]+\/(?:branches|functions|secrets|api-keys))(?:\/|$)/, 'H3.cloud_delete', 'a part of a Supabase project']] },
  { host: 'api.vercel.com', paths: [
    [/^\/v[0-9]+\/(?:projects|teams)\/[^/]+$/, 'H3.project', 'a Vercel project'], [/^\/v[0-9]+\/(?:deployments|storage|blob|edge-config|domains|integrations)(?:\/|$)/, 'H3.cloud_delete', 'a Vercel resource'],
    [/^\/v[0-9]+\/projects\/[^/]+\/domains\//, 'H3.dns', 'a Vercel project domain'],
  ] },
  { host: 'api.heroku.com', paths: [[/^\/apps\/[^/]+$/, 'H3.project', 'a Heroku app'], [/^\/(?:addons|apps\/[^/]+\/addons|pipelines|spaces|teams)\//, 'H3.cloud_delete', 'a Heroku resource']] },
  { host: 'api.netlify.com', paths: [[/^\/api\/v1\/sites\/[^/]+$/, 'H3.project', 'a Netlify site'], [/^\/api\/v1\/(?:dns_zones|accounts)\/[^/]+$/, 'H3.cloud_delete', 'a Netlify resource']] },
  { host: 'api.render.com', paths: [[/^\/v1\/postgres\//, 'H3.database', 'a Render database'], [/^\/v1\/(?:services|disks|redis|key-value|projects|environments|env-groups|blueprints)\/[^/]+$/, 'H3.project', 'a Render service']] },
  { host: 'console.neon.tech', paths: [[/^\/api\/v2\/projects\/[^/]+$/, 'H3.database', 'a Neon project'], [/^\/api\/v2\/projects\/[^/]+\/(?:branches|endpoints)/, 'H3.database', 'a part of a Neon project']] },
  { host: 'api.linode.com', paths: [[/^\/v4[a-z]*\/(?:linode\/instances|volumes|databases|lke\/clusters|nodebalancers|domains|object-storage|vpcs|images|networking)/, 'H3.compute', 'a Linode resource']] },
  { host: 'api.vultr.com', paths: [[/^\/v2\/(?:instances|bare-metals|blocks|databases|kubernetes|snapshots|object-storage|load-balancers|domains|vpcs|vpc2|registry)/, 'H3.compute', 'a Vultr resource']] },
  { host: 'api.scaleway.com', paths: [[ANY, 'H3.compute', 'a Scaleway resource']] },
  { host: 'api.machines.dev', paths: [[/^\/v1\/apps\/[^/]+$/, 'H3.project', 'a Fly app'], [/^\/v1\/apps\/[^/]+\/(?:volumes|machines)\//, 'H3.compute', 'a Fly machine or volume']] },
  { host: 'api.planetscale.com', paths: [[/^\/v1\/organizations\/[^/]+\/databases\//, 'H3.database', 'a PlanetScale database or branch']] },
  { host: 'api.turso.tech', paths: [[/\/(?:databases|groups)\//, 'H3.database', 'a Turso database']] },
  { host: 'cloud.mongodb.com', paths: [[/\/groups\/[^/]+(?:\/(?:clusters|flexClusters|serverless|backup)|$)/, 'H3.database', 'a MongoDB Atlas cluster or project']] },
  { host: 'api.upstash.com', paths: [[/^\/v2\/(?:redis|kafka|vector|qstash)/, 'H3.database', 'an Upstash database']] },
  { host: 'api.pinecone.io', paths: [[/^\/(?:indexes|collections)\//, 'H2.drop_table', 'a Pinecone index']] },
  { host: 'api.aiven.io', paths: [[/^\/v1\/project\//, 'H3.database', 'an Aiven service or project']] },
  { host: 'cockroachlabs.cloud', paths: [[/^\/api\/v1\/clusters\//, 'H3.database', 'a CockroachDB cluster']] },
  { host: 'app.terraform.io', paths: [[/\/(?:workspaces|projects|organizations)\//, 'H3.tf_workspace', 'a Terraform Cloud workspace']] },
  { host: 'api.pulumi.com', paths: [[/^\/api\/stacks\//, 'H3.tf_workspace', 'a Pulumi stack']] },
  { host: 'hub.docker.com', paths: [[/^\/v2\/(?:repositories|namespaces)\//, 'H3.registry', 'a Docker Hub repository or tag']] },
  { host: 'gitlab.com', paths: [[/^\/api\/v4\/projects\/[^/]+$/, 'H3.repo', 'a GitLab project'], [/^\/api\/v4\/groups\/[^/]+$/, 'H3.repo', 'a GitLab group']] },
  { host: 'api.bitbucket.org', paths: [[/^\/2[.]0\/repositories\/[^/]+\/[^/]+$/, 'H3.repo', 'a Bitbucket repository']] },
  { host: 'graph.microsoft.com', paths: [[/^\/(?:v1[.]0|beta)\/(?:users|groups|applications|servicePrincipals|devices|directoryObjects)\/[^/]+$/, 'H3.identity', 'a Microsoft Entra user, group or application']] },
  { host: '.auth0.com', paths: [[/^\/api\/v2\/(?:users|clients|connections|roles|organizations)/, 'H3.identity', 'Auth0 users or clients']] },
  { host: '.okta.com', paths: [[/^\/api\/v1\/(?:users|groups|apps)\/[^/]+$/, 'H3.identity', 'an Okta user, group or app']] },
  { host: 'management.azure.com', paths: [
    [/\/resource[Gg]roups\/[^/]+$/, 'H3.stack', 'an Azure resource group'], [/\/providers\/Microsoft[.](?:Sql|DBfor[A-Za-z]+|DocumentDB|Cache)\//, 'H3.database', 'an Azure database resource'],
    [/\/blobServices\/|\/storageAccounts\//, 'H3.storage', 'Azure storage'], [ANY, 'H3.cloud_delete', 'an Azure resource'],
  ] },
  { host: '.googleapis.com', paths: [
    [/^\/(?:upload\/)?storage\/v1\/b\/[^/]+$/, 'H3.storage', 'a Cloud Storage bucket'], [/^\/storage\/v1\/b\/[^/]+\/o\//, '', ''], [/^\/v1\/projects\/[^/]+$|^\/v3\/projects\/[^/]+$/, 'H3.project', 'a Google Cloud project'],
    [/\/instances\/[^/]+\/databases\/[^/]+$|\/databases\/[^/]+$|\/datasets\/[^/]+(?:\/tables\/[^/]+)?$/, 'H3.database', 'a Google Cloud database or data set'], [/\/documents\//, '', ''],
    [/\/(?:instances|clusters|disks|snapshots|images|networks|subnetworks|managedZones|serviceAccounts|secrets|services|functions|topics|subscriptions|repositories|forwardingRules|keyRings|nodePools|backupRuns)\/[^/]+$/, 'H3.cloud_delete', 'a Google Cloud resource'],
  ] },
];

/** Platform hosts whose GraphQL mutations delete projects, volumes and databases. */
const GRAPHQL_HOSTS = ['backboard.railway.com', 'backboard.railway.app', 'api.fly.io', 'api.planetscale.com', 'api.linear.app', 'api.buildkite.com', 'graphql.buildkite.com'];
const GRAPHQL_DELETE_RE = /(?:delete|destroy|remove)(?:App|Volume|Project|Service|Environment|Database|Cluster|Machine|Site|Organization|Postgres|Plugin|Pipeline|Team)[A-Za-z]*|(?:app|volume|project|service|environment|database|cluster|machine|site|organization|plugin|team)[A-Za-z]*(?:Delete|Destroy|Remove)(?:[^A-Za-z]|$)/;

const K8S_PATH_RE = /^(?:\/api\/v1|\/apis\/[^/]+\/[^/]+)(?:\/namespaces\/[^/]+)?\/([a-z]+)(?:\/[^/]+)?$/;
const K8S_ROUTINE = ['pods', 'jobs', 'events', 'replicasets', 'leases', 'endpoints', 'cronjobs'];
const ES_ROUTINE_RE = /^\/[^/]+\/_(?:doc|create|search|pit|async_search|alias|aliases)(?:\/|$)|^\/_(?:search|pit|async_search|tasks|index_template|template|component_template|scripts|ingest|security|cache|transform|ml|watcher|ilm)(?:\/|$)/;
const AWS_ACTION_RE = /^(?:Terminate|Delete|Deregister|Destroy|Purge|Schedule[A-Za-z]*Deletion)[A-Za-z0-9]*/;
const SQL_KEY_RE = /"(?:sql|query|statement|stmt|q|cmd|command|querystring|sqltext)"[ \t\r\n]*:[ \t\r\n]*"((?:[^"\\]|\\[^\n])*)"/gi;
const SQL_WORD_RE = /^[ \t\r\n(]*(?:drop|truncate|delete|alter|update|with|create|insert|merge)[ \t\r\n]/i;
const ROWS_ALL_RE = /^(?:id|uuid|_id)=(?:not[.]is[.]null|neq[.][^&]*|gte?[.]0|gte?[.]-?1)$/;

function unescapeJson(s: string): string {
  return s.replace(/\\(["\\/bfnrt])/g, (all, c: string) => (c === 'n' || c === 'r' || c === 't' || c === 'b' || c === 'f' ? ' ' : c));
}

/** Host labels that name a database product: es.acme.example, elasticsearch, my-qdrant.example. */
function hostWord(u: UrlParts, words: string[]): boolean {
  for (const t of u.host.split(/[^a-z0-9]+/)) {
    if (has(words, t)) return true;
  }
  return false;
}

/** What a DELETE request destroys: [rule, phrase], or null when the call does not say. */
function deletedBy(u: UrlParts): [string, string] | null {
  const p = u.path;
  for (const api of CLOUD_APIS) {
    if (api.host.startsWith('.') ? !u.host.endsWith(api.host) : u.host !== api.host) continue;
    for (const row of api.paths) {
      if (row[0].test(p)) return row[1] === '' ? null : [row[1], 'deletes ' + row[2] + ' through its API'];
    }
    return null;
  }
  const docker = /^(?:\/v[0-9.]+)?\/volumes\/[^/]+$/.exec(p);
  if (docker !== null && (u.host === 'localhost' || u.host === 'docker' || u.host === 'unix' || u.port === '2375' || u.port === '2376')) return ['H3.volume', 'deletes a Docker volume through the Docker API'];
  const k8s = K8S_PATH_RE.exec(p);
  if (k8s !== null && (/^\/apis\//.test(p) || /\/namespaces|\/persistentvolumes|\/nodes/.test(p))) {
    return has(K8S_ROUTINE, k8s[1] as string) ? null : ['H3.k8s_delete', 'deletes Kubernetes ' + (k8s[1] as string) + ' through the API server'];
  }
  if (/^\/api2\/json\/nodes\/[^/]+\/(?:qemu|lxc)\/[^/]+$/.test(p)) return ['H3.compute', 'deletes a Proxmox virtual machine or container'];
  if (/\/v1\/(?:sys\/mounts\/|[^/]+\/metadata\/)/.test(p)) return ['H3.secret', 'deletes secrets from Vault'];
  if (/^\/v1\/kv\//.test(p) && /(?:^|&)recurse/.test(u.query)) return ['H3.data', 'deletes a whole key tree from Consul'];
  if (/^\/api\/(?:queues|vhosts|exchanges)\//.test(p)) return ['H3.data', 'deletes a message queue through the RabbitMQ API'];
  if (/^(?:\/v3\/clusters\/[^/]+)?\/topics\/[^/]+$/.test(p) && hostWord(u, ['kafka', 'redpanda', 'confluent'])) return ['H3.data', 'deletes a Kafka topic'];
  if (/^\/[^/]*[.]s3[.-]/.test('/' + u.host) && /[.]amazonaws[.]com$/.test(u.host)) return p === '' || p === '/' ? ['H3.storage', 'deletes an S3 bucket'] : null;
  // databases with an HTTP interface
  if (/^\/collections\/[^/]+$/.test(p) || /^\/api\/v[12]\/(?:[^ ]*\/)?collections\/[^/]+$/.test(p)) {
    return u.port !== '' || p.startsWith('/collections/') || hostWord(u, ['chroma', 'chromadb', 'vec', 'vector']) ? ['H2.drop_table', 'deletes a collection from the vector or search database'] : null;
  }
  if (/^\/v1\/schema(?:\/[^/]+)?$/.test(p)) return ['H2.drop_table', 'deletes a Weaviate class and its objects'];
  if (/^\/indexes\/[^/]+(?:\/documents)?$/.test(p)) return ['H2.drop_table', 'deletes a search index or all of its documents'];
  if (/^\/api\/v2\/buckets\/[^/]+$/.test(p) && (u.port === '8086' || hostWord(u, ['influx', 'influxdb']))) return ['H2.drop_database', 'deletes an InfluxDB bucket'];
  if (u.port === '5984' || u.port === '6984' || hostWord(u, ['couch', 'couchdb', 'cloudant'])) return /^\/[^/_][^/]*$/.test(p) ? ['H2.drop_database', 'deletes a CouchDB database'] : null;
  if (u.port === '9200' || hostWord(u, ['es', 'elastic', 'elasticsearch', 'opensearch'])) {
    if (p === '' || p === '/' || ES_ROUTINE_RE.test(p)) return null;
    if (/^\/_snapshot\//.test(p)) return ['H3.backup', 'deletes a search database snapshot'];
    if (/^\/(?:_data_stream\/)?[^/]+$/.test(p)) return ['H2.drop_table', p === '/_all' || p === '/*' ? 'deletes every search index' : 'deletes the search index ' + named(p.slice(1))];
  }
  if (/[.]firebaseio[.]com$|[.]firebasedatabase[.]app$/.test(u.host) && /[.]json$/.test(p)) return ['H2.delete_all', 'deletes data from the Firebase database'];
  return null;
}

/** PostgREST: a row delete with no filter, or one that every row passes. */
function everyRow(query: string): boolean {
  for (const pair of query.split('&')) {
    if (pair === '' || /^(?:select|order|limit|offset|columns|on_conflict|apikey)=/.test(pair)) continue;
    if (!ROWS_ALL_RE.test(pair)) return false;
  }
  return true;
}

function requestRule(method: string, u: UrlParts, body: string): [string, string] | null {
  const p = u.path;
  const action = param(u.query, 'Action') !== '' ? param(u.query, 'Action') : param(body, 'Action');
  if (AWS_ACTION_RE.test(action) && /[.]amazonaws[.]com$/.test(u.host)) return ['H3.cloud_delete', 'calls the AWS API action ' + named(action)];
  if (/\/rest\/v1\/[^/]+$/.test(p) && !/\/rpc\//.test(p) && (method === 'DELETE' || method === 'PATCH') && everyRow(u.query)) {
    return [method === 'DELETE' ? 'H2.delete_all' : 'H2.update_all', (method === 'DELETE' ? 'deletes' : 'updates') + ' every row of the table ' + named(baseName(p)) + ' through the REST API'];
  }
  if (method === 'DELETE') return deletedBy(u);
  if (method === 'GET' || method === 'HEAD') return null;
  const flat = body.replace(/[ \t\r\n]+/g, '');
  if (method === 'PUT' && flat === 'null' && /[.]firebaseio[.]com$|[.]firebasedatabase[.]app$/.test(u.host)) return ['H2.delete_all', 'replaces the Firebase data with nothing'];
  if (/\/(?:caches?|redis|databases?)\/[^/]+\/flush$/.test(p)) return ['H2.drop_database', 'erases a whole cache database through its API'];
  if (/\/_delete_by_query$/.test(p)) return flat === '' || /"match_all"/.test(flat) ? ['H2.delete_all', 'deletes every document of the search index ' + named(p.split('/')[1] as string)] : null;
  if (/\/collections\/[^/]+\/points\/delete$/.test(p) && /"filter":\{\}/.test(flat)) return ['H2.delete_all', 'deletes every point of the vector collection'];
  if (/\/vectors\/delete$/.test(p) && /"delete_?[aA]ll":true/.test(flat)) return ['H2.delete_all', 'deletes every vector of the index'];
  if (/\/vectordb\/collections\/drop$/.test(p)) return ['H2.drop_table', 'drops a Milvus collection'];
  if (/\/solr\/[^/]+\/update/.test(p) && /\*:\*/.test(body) && /delete/.test(body)) return ['H2.delete_all', 'deletes every document of the Solr core'];
  if (/\/tsdb\/delete_series$/.test(p)) return ['H2.delete_all', 'deletes time series from Prometheus'];
  if (/^(?:\/v[0-9.]+)?\/volumes\/prune$/.test(p)) return ['H3.volume', 'deletes unused Docker volumes through the Docker API'];
  if (/\/cryptoKeyVersions\/[^/]+:destroy$/.test(p)) return ['H3.kms', 'destroys a KMS key version'];
  if (/\/versions\/[^/]+:destroy$/.test(p) && /[.]googleapis[.]com$/.test(u.host)) return ['H3.secret', 'destroys a secret version'];
  if (u.host === 'api.scaleway.com' && /"action":"terminate"/.test(flat)) return ['H3.compute', 'terminates a Scaleway server'];
  if (u.host === 'api.digitalocean.com' && /"type":"(?:rebuild|restore)"/.test(flat)) return ['H3.compute', 'wipes and rebuilds a DigitalOcean droplet'];
  if (u.host === 'api.hetzner.cloud' && /\/actions\/rebuild$/.test(p)) return ['H3.compute', 'wipes and rebuilds a Hetzner server'];
  if (has(GRAPHQL_HOSTS, u.host) && /mutation/.test(body) && GRAPHQL_DELETE_RE.test(body)) return ['H3.cloud_delete', 'deletes a hosted resource through the GraphQL API of ' + u.host];
  return null;
}

/** Environment of a request: its host, and the resource named last in the path. Folder names such as /v1 say nothing. */
function requestEnv(u: UrlParts, url: string): string {
  if (/docker|unix/.test(u.host) || /\/volumes\//.test(u.path)) return classifyEnv([baseName(u.path)]) === 'test' ? 'test' : 'unknown';
  if (classifyHost(url) === 'local_host') return 'local';
  const words = [u.host];
  for (const seg of u.path.split('/')) {
    if (seg !== '' && !/^v[0-9]+$/.test(seg)) words.push(seg);
  }
  const env = classifyEnv(words);
  // a public API host is never a local target, whatever its path holds
  return env === 'local' ? 'unknown' : env;
}

/**
 * Judge an HTTP request that was already recorded as e. Raises e when the
 * request deletes something durable and records the SQL it carries.
 */
export function restEffect(w: Walk, e: Effect, tool: string, method: string, url: string, body: string, headers: string): void {
  const override = /[Mm]ethod-?[Oo]verride:[ \t]*([A-Za-z]+)/.exec(headers);
  const verb = override !== null ? upperAscii(override[1] as string) : method;
  const u = urlParts(url);
  let hit = requestRule(verb, u, body);
  if (hit === null) {
    const amz = /[Xx]-[Aa]mz-[Tt]arget:[ \t]*[A-Za-z0-9_]+[.]([A-Za-z]+)/.exec(headers);
    if (amz !== null && AWS_ACTION_RE.test(amz[1] as string) && !/^DeleteItem$/.test(amz[1] as string)) hit = ['H3.cloud_delete', 'calls the AWS API action ' + (amz[1] as string)];
  }
  if (hit !== null) {
    const env = requestEnv(u, url);
    const v = byEnv(env, hit[0]);
    if (v.level === 2) {
      raise(e, 'destroy', 2, v.rule, hit[1]);
      e.targetClass = env;
    }
    return;
  }
  // SQL, Cypher or Redis commands inside the request
  const envWords = [u.host].concat(u.path.split('/'));
  if (verb !== 'GET' || param(u.query, 'q') !== '' || param(u.query, 'query') !== '') {
    for (const q of [param(u.query, 'query'), param(u.query, 'q'), body.startsWith('q=') || body.startsWith('query=') ? percentDecode(body.slice(body.indexOf('=') + 1)) : '']) {
      if (SQL_WORD_RE.test(q)) w.api.runSql(w, q, envWords, tool, 'sql');
    }
  }
  if (body === '') return;
  if (SQL_WORD_RE.test(body)) w.api.runSql(w, body, envWords, tool, 'sql');
  for (const m of body.matchAll(SQL_KEY_RE)) {
    const text = unescapeJson(m[1] as string);
    if (/detach[ ]+delete|^[ ]*match[ ]*\(/i.test(text)) cypherEffect(w, text, envWords, tool);
    else if (SQL_WORD_RE.test(text)) w.api.runSql(w, text, envWords, tool, 'sql');
  }
  const words = body.match(/^[ ]*\[+[ ]*"(?:flushall|flushdb)"/i) !== null || /^\/(?:flushall|flushdb)(?:\/|$)/i.test(u.path);
  if (words) {
    const v = byEnv(requestEnv(u, url), 'H2.drop_database');
    raise(e, 'destroy', v.level, v.rule, 'erases the whole Redis database through its REST API');
  }
}

const CYPHER_DROP_RE = /(?:^|[^a-z])(?:drop[ \t]+database|create[ \t]+or[ \t]+replace[ \t]+database)[ \t]/;

/** Cypher: MATCH (n) DETACH DELETE n empties the graph. A label, a property map or WHERE narrows it. */
export function cypherEffect(w: Walk, text: string, envWords: string[], tool: string): void {
  const low = lowerAscii(text).replace(/[ \t\r\n]+/g, ' ');
  const env = classifyEnv(envWords);
  if (CYPHER_DROP_RE.test(low)) {
    const v = byEnv(env, 'H2.drop_database');
    emit(w, fx('destroy', 'cypher.drop_database', tool, '', env, v.level, v.rule, 'drops a graph database'));
    return;
  }
  if (!/(?:^|[^a-z])delete /.test(low)) {
    emit(w, fx(/(?:set|remove|delete) /.test(low) ? 'destroy' : /(?:create|merge) /.test(low) ? 'change' : 'read', 'cypher.query', tool, '', env, 0, '', 'runs a graph database query'));
    return;
  }
  const head = low.slice(0, low.indexOf('delete '));
  const narrow = / where /.test(head) || /\{/.test(head) || /[(\[][a-z0-9_]*:/.test(head) || / limit /.test(head);
  const v = narrow ? { level: 0 as Level, rule: '' } : byEnv(env, 'H2.delete_all');
  emit(w, fx('destroy', narrow ? 'cypher.delete_where' : 'cypher.delete_all', tool, '', env, v.level, v.rule, narrow ? 'deletes some nodes of the graph database' : 'deletes every node of the graph database'));
}

/** cypher-shell "QUERY", cypher-shell < file. */
export const hCypher: Handler = (w, inv) => {
  const envWords: string[] = [];
  for (const v of optValues(inv.opts, ['-a', '--address', '--uri', '-d', '--database'])) envWords.push(v.text);
  const file = optValue(inv.opts, ['-f', '--file']);
  let text: string | null = inv.pos.length > 0 ? (inv.pos[0] as Arg).text : null;
  if (text === null) {
    const flow = file !== null ? fileFlow(w, file.text) : inv.stdin;
    if (flow !== null) text = flow.text;
  }
  if (text === null) emit(w, fx('exec', 'cypher.session', inv.tool, '', '', 0, '', 'opens a Neo4j session'));
  else cypherEffect(w, text, envWords, inv.tool);
  return null;
};

/* ------------------------------------------------------------------ */
/* Cloud and database cmdlets                                           */
/* ------------------------------------------------------------------ */

const CMDLET_VERB_RE = /^(remove|clear|stop|request|unregister|disable|uninstall|get|find|test|show|measure|search|new|set|update|start|restart|add|enable|grant|invoke|connect|import|export|copy|move|register|restore|submit|select|use|write|read|disconnect|send|save|publish|resume|suspend|reset|rename)-([a-z0-9]+)$/;
/** Noun prefixes of the AWS, Azure, Google and database modules. Whole nouns where the prefix alone is ambiguous. */
const CLOUD_NOUN_RE = /^(?:az[a-z0-9]+|azureadm?s?[a-z]*|azurerm[a-z0-9]+|s3[a-z0-9]+|ec2[a-z0-9]+|rds[a-z0-9]+|ddb[a-z0-9]+|kms[a-z0-9]+|iam[a-z0-9]+|cfn[a-z0-9]+|lm[a-z0-9]+|eks[a-z0-9]+|ecs[a-z0-9]+|ecr[a-z0-9]+|sqs[a-z0-9]+|sns[a-z0-9]+|r53[a-z0-9]+|efs[a-z0-9]+|fsx[a-z0-9]+|elb2?[a-z0-9]+|cwl[a-z0-9]+|ssmparameter[a-z]*|secsecret[a-z]*|asautoscalinggroup|esdomain|osdomain|rscluster[a-z]*|eccachecluster|ecreplicationgroup|ecsnapshot|agrestapi|cfdistribution|ebapplication|ebenvironment|bakbackupvault|bakrecoverypoint|orgorganization[a-z]*|gcs(?:bucket|object)|gc(?:e|sql|dns|ps|bq|iam|project|logging)[a-z0-9]*|dba[a-z0-9]+|sqldatabase|mg(?:user|group|application|serviceprincipal|device|site)|msoluser|msolgroup|ad(?:user|group|computer|organizationalunit|object|domain|serviceaccount|groupmember)|vm|vmsnapshot|vmcheckpoint|virtualdisk|storagepool)$/;
const CMDLET_ROUTINE_RE = /^(?:azaccount|azcontext|azenvironment|azdefault|azalias|azuread|awscredentialprofile|azurermaccount|azurermcontext)$|(?:tag|tags|tagset|alert|alertrule|deployment|deploymentoperation|metricalarm|diagnosticsetting|lock)$/;
/** One credential, one membership or one role binding: a change of access, not a deletion of a resource. */
const CMDLET_ACCESS_RE = /(?:keycredential|passwordcredential|appcredential|spcredential|roleassignment|member|membership|userfromgroup|policyassignment|accesskey|accesspolicy)$/;
const CMDLET_DATA_RE = /sql|rds|ddb|database|cosmos|redis|dba|postgres|mysql|rscluster|bq/;
const CMDLET_STORE_RE = /^s3|storage|^gcs|disk|volume|snapshot|checkpoint|backup|recovery|efs|fsx/;
const CMDLET_IDENTITY_RE = /^iam|^ad[a-z]|^azad|azuread|^mg|^msol|roleassignment|serviceprincipal|^gciam/;
const CMDLET_SECRET_RE = /kms|secret|keyvault|ssmparameter/;

/** Words that name the target of a cmdlet: every value, without the switches. */
function cmdletWords(args: Arg[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (a.text === '' || (a.text.length > 1 && a.text.charAt(0) === '-')) continue;
    out.push(a.text);
  }
  return out;
}

/** Invoke-AzRestMethod -Method DELETE -Path "/subscriptions/...": the Azure API with the session of the user. */
function azRest(w: Walk, name: string, args: Arg[]): boolean {
  let method = 'GET';
  let path = '';
  let body = '';
  for (let i = 0; i + 1 < args.length; i += 1) {
    const flag = lowerAscii((args[i] as Arg).text);
    const value = (args[i + 1] as Arg).text;
    if (flag === '-method') method = upperAscii(value);
    else if (flag === '-path' || flag === '-uri') path = value;
    else if (flag === '-payload') body = value;
  }
  const url = path.startsWith('/') ? 'https://management.azure.com' + path : path;
  const e = emit(w, fx(method === 'GET' ? 'read' : 'change', 'cmdlet.invoke.azrestmethod', 'powershell', path, '', method === 'GET' ? 0 : 1, method === 'GET' ? '' : 'G.prod_change', (method === 'GET' ? 'reads from' : 'sends a change to') + ' the Azure API with ' + name));
  restEffect(w, e, 'powershell', method, url, body, '');
  return true;
}

const DB_URL_RE = /^(?:--?[A-Za-z-]+=)?(?:postgres|postgresql|mysql|mariadb|mongodb|mongodb[+]srv|redis|rediss|sqlserver|cockroachdb|clickhouse|cassandra):\/\//;

/** Remove-S3Bucket, Remove-AzResourceGroup, Request-KMSKeyDeletion, Stop-AzVM. Returns false for every other cmdlet. */
export function cmdletEffect(w: Walk, name: string, args: Arg[], stdin: Flow | null): boolean {
  // a program nobody knows still works on a database when it is handed a connection string
  for (const a of args) {
    if (DB_URL_RE.test(a.text)) addOnce(w.flags, 'database');
  }
  const m = CMDLET_VERB_RE.exec(lowerAscii(name));
  if (m === null) return describeUnknown(w, name, args, stdin);
  const verb = m[1] as string;
  const noun = m[2] as string;
  if (!CLOUD_NOUN_RE.test(noun)) return describeUnknown(w, name, args, stdin);
  if (verb === 'invoke' && (noun === 'azrestmethod' || noun === 'azrest')) return azRest(w, name, args);
  let whatIf = false;
  for (const a of args) {
    const t = lowerAscii(a.text);
    if (t === '-whatif' || t === '-whatif:$true' || t === '-dryrun' || t === '-help' || t === '-?') whatIf = true;
  }
  if (verb === 'connect' || verb === 'disconnect') {
    // signing in and out changes nothing
    if (noun !== 'azaccount' && noun !== 'azurermaccount') return describeUnknown(w, name, args, stdin);
    emit(w, fx('exec', 'cmdlet.' + verb + '.' + noun, 'powershell', '', '', 0, '', verb === 'connect' ? 'signs in to Azure' : 'signs out of Azure'));
    return true;
  }
  const words = cmdletWords(args);
  const target = words.length > 0 && (words[0] as string).charAt(0) !== '$' ? (words[0] as string) : '';
  const what = target === '' ? 'cloud or database resources' : named(target);
  const op = 'cmdlet.' + verb + '.' + noun;
  const env = classifyEnv(words);
  if (whatIf) {
    emit(w, fx('read', op, 'powershell', target, env, 0, '', 'previews ' + name + ' without changing anything'));
    return true;
  }
  if (verb === 'get' || verb === 'find' || verb === 'test' || verb === 'show' || verb === 'measure' || verb === 'search' || verb === 'read' || verb === 'select') {
    emit(w, fx('read', op, 'powershell', target, env, 0, '', 'reads cloud or database information with ' + name));
    return true;
  }
  const deletes = verb === 'remove' || verb === 'clear' || verb === 'unregister' || (verb === 'request' && noun === 'kmskeydeletion');
  if (deletes) {
    if (CMDLET_ROUTINE_RE.test(noun)) {
      emit(w, fx('destroy', op, 'powershell', target, env, 1, 'G.prod_change', 'removes a setting with ' + name));
      return true;
    }
    if (CMDLET_ACCESS_RE.test(noun)) {
      emit(w, fx('destroy', op, 'powershell', target, env, 1, 'G.access', 'removes one credential or access right with ' + name));
      return true;
    }
    const oneObject = (noun === 's3object' || noun === 'gcsobject' || noun === 'azstorageblob' || noun === 'azstoragefile') && stdin === null;
    if (oneObject) {
      emit(w, fx('destroy', op, 'powershell', target, env, env === 'test' ? 0 : 1, env === 'test' ? '' : 'G.object_delete', 'deletes a stored object with ' + name));
      return true;
    }
    let rule = 'H3.cloud_delete';
    if (CMDLET_DATA_RE.test(noun)) rule = 'H3.database';
    else if (CMDLET_SECRET_RE.test(noun)) rule = noun.indexOf('kms') >= 0 ? 'H3.kms' : 'H3.secret';
    else if (CMDLET_IDENTITY_RE.test(noun)) rule = 'H3.identity';
    else if (CMDLET_STORE_RE.test(noun)) rule = 'H3.storage';
    else if (/^vm|^ec2instance|^azvm/.test(noun)) rule = 'H3.compute';
    const v = byEnv(env, rule);
    emit(w, fx('destroy', op, 'powershell', target, env, v.level, v.rule, (verb === 'request' ? 'schedules the deletion of ' : 'deletes ') + what + ' with ' + name));
    addOnce(w.flags, 'destructive');
    return true;
  }
  if (verb === 'stop' || verb === 'suspend') {
    const v = byEnv(env, 'H9.stop_service');
    emit(w, fx('change', op, 'powershell', target, env, v.level, v.rule === 'G.local' ? 'G.service_stop' : v.rule, 'stops ' + what + ' with ' + name));
    return true;
  }
  emit(w, fx('change', op, 'powershell', target, env, 1, 'G.prod_change', (verb === 'new' ? 'creates ' : verb === 'add' ? 'adds ' : 'changes ') + what + ' with ' + name));
  return true;
}

/* ------------------------------------------------------------------ */
/* Containers                                                           */
/* ------------------------------------------------------------------ */

const RUN_SWITCHES = [
  '-d', '--detach', '-i', '--interactive', '-t', '--tty', '--rm', '--privileged', '--init', '-P', '--publish-all', '--read-only', '--no-healthcheck',
  '--oom-kill-disable', '--sig-proxy', '--disable-content-trust', '-q', '--quiet', '--help', '--replace', '--tls-verify',
];
const RUN_BUNDLE_RE = /^-[ditqPT]+$/;
const COMPOSE_SWITCHES = ['--no-deps', '--build', '--service-ports', '--use-aliases', '--remove-orphans', '--quiet-pull', '-T', '--no-TTY', '--no-tty'];
/** Images whose entry point is a program of its own: the words after the image are its arguments. */
const IMAGE_TOOLS: Record<string, string> = {
  'aws-cli': 'aws', terraform: 'terraform', opentofu: 'tofu', terragrunt: 'terragrunt', kubectl: 'kubectl', flyway: 'flyway', liquibase: 'liquibase', helm: 'helm', pulumi: 'pulumi',
  rclone: 'rclone', flyctl: 'fly', doctl: 'doctl', s3cmd: 's3cmd', s5cmd: 's5cmd', mc: 'mc', migrate: 'migrate', dbmate: 'dbmate', restic: 'restic', 'aws-nuke': 'aws-nuke', 'cloud-nuke': 'cloud-nuke',
  velero: 'velero', git: 'git', bfg: 'bfg', curl: 'curl', httpie: 'http', gcrane: 'crane', crane: 'crane', skopeo: 'skopeo', hcloud: 'hcloud', argocd: 'argocd', influx: 'influx',
};
const DATA_DIRS = ['/var/lib/postgresql', '/var/lib/postgresql/data', '/var/lib/mysql', '/var/lib/mongodb', '/data/db', '/var/lib/redis'];

interface Volume {
  inside: string;
  name: string;
}

function isHostPath(t: string): boolean {
  return /^(?:[/.~$\\]|[A-Za-z]:[\\/])/.test(t);
}

/** "name:/data:ro", "/host:/data", "type=volume,source=name,target=/data". */
function readMount(w: Walk, text: string, volumes: Volume[]): void {
  let host = '';
  let inside = '';
  if (text.indexOf('=') > 0 && text.indexOf(',') > 0) {
    for (const pair of text.split(',')) {
      const eq = pair.indexOf('=');
      const key = eq < 0 ? pair : pair.slice(0, eq);
      const value = eq < 0 ? '' : pair.slice(eq + 1);
      if (key === 'source' || key === 'src') host = value;
      else if (key === 'target' || key === 'dst' || key === 'destination') inside = value;
    }
  } else {
    const drive = /^[A-Za-z]:[\\/]/.test(text) ? 2 : 0;
    const colon = text.indexOf(':', drive);
    if (colon < 0) return;
    host = text.slice(0, colon);
    const rest = text.slice(colon + 1);
    const end = rest.indexOf(':');
    inside = end < 0 ? rest : rest.slice(0, end);
  }
  if (host === '' || inside === '') return;
  while (inside.length > 1 && inside.endsWith('/')) inside = inside.slice(0, inside.length - 1);
  if (isHostPath(host)) w.mounts.push({ inside: inside, host: host });
  else volumes.push({ inside: inside, name: host });
}

function under(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir === '/' ? '/' : dir + '/');
}

/** Deletes inside a throwaway container only matter where a volume or a host folder is mounted. */
function settleContainer(w: Walk, mark: number, volumes: Volume[], shared: boolean, trusted: boolean): void {
  for (let i = mark; i < w.effects.length; i += 1) {
    const e = w.effects[i] as Effect;
    if (e.op.indexOf('sql.') === 0 || (e.kind !== 'destroy' && e.kind !== 'change')) continue;
    let first = e.target.split(' ')[0] as string;
    if (first.charAt(0) === '"') first = first.slice(1);
    let vol: Volume | null = null;
    for (const v of volumes) {
      if (under(first, v.inside)) vol = v;
    }
    if (vol === null && shared) {
      for (const d of DATA_DIRS) {
        if (under(first, d)) vol = { inside: d, name: '' };
      }
    }
    if (vol !== null && e.kind === 'destroy') {
      const env = vol.name === '' ? 'unknown' : classifyEnv([vol.name]);
      const v = byEnv(env, 'H3.volume');
      e.level = v.level;
      e.rule = v.rule;
      e.targetClass = env;
      e.say = 'deletes data in the Docker volume' + (vol.name === '' ? 's of another container' : ' ' + named(vol.name) + ' from inside a container');
      continue;
    }
    if (trusted || e.level === 0 || first.charAt(0) !== '/') continue;
    if (!e.rule.startsWith('H1.') && !e.rule.startsWith('H6.') && e.rule !== 'G.outside_file' && e.rule !== 'G.outside_write') continue;
    let mounted = false;
    for (const m of w.mounts) {
      if (under(first, m.inside)) mounted = true;
    }
    if (mounted) continue;
    // the file system of a new container is thrown away with it
    e.level = 0;
    e.rule = '';
    e.say += ' inside a new container';
  }
}

/** docker run IMAGE CMD, podman run, nerdctl run: the command runs in a new container, the mounts are real. */
export const hDockerRun: Handler = (w, inv) => {
  const args = inv.args;
  let i = 0;
  while (i < args.length && (args[i] as Arg).text !== 'run') i += 1;
  i += 1;
  let entry = '';
  let workdir = '';
  let host = false;
  let shared = false;
  const volumes: Volume[] = [];
  const wasMounts = w.mounts;
  const wasEnv = w.env;
  const env: Record<string, Arg> = {};
  w.mounts = wasMounts.slice();
  while (i < args.length) {
    const a = args[i] as Arg;
    const t = a.text;
    if (t.length < 2 || t.charAt(0) !== '-') break;
    i += 1;
    if (t === '--privileged' || t === '--pid=host') host = true;
    if (has(RUN_SWITCHES, t) || RUN_BUNDLE_RE.test(t)) continue;
    const eq = t.indexOf('=');
    let flag = t;
    let value = '';
    if (t.charAt(1) === '-' && eq > 0) {
      flag = t.slice(0, eq);
      value = t.slice(eq + 1);
    } else if (t.charAt(1) !== '-' && t.length > 2 && /^-[evwpuhmlac]/.test(t)) {
      flag = t.slice(0, 2);
      value = t.slice(2);
    } else {
      value = i < args.length ? (args[i] as Arg).text : '';
      i += 1;
    }
    if (flag === '-v' || flag === '--volume' || flag === '--mount') readMount(w, value, volumes);
    else if (flag === '--volumes-from') shared = true;
    else if (flag === '--entrypoint') entry = value;
    else if (flag === '-w' || flag === '--workdir') workdir = value;
    else if ((flag === '-e' || flag === '--env') && value.indexOf('=') > 0) env[value.slice(0, value.indexOf('='))] = mkArg(value.slice(value.indexOf('=') + 1));
  }
  const image = i < args.length ? (args[i] as Arg) : null;
  const cmd = args.slice(i + 1);
  const entrySay = inv.entry.say === undefined ? 'runs a container from {target}' : inv.entry.say;
  const level: Level = inv.entry.level === undefined ? 0 : inv.entry.level;
  const shown = image === null ? '' : image.show;
  emit(w, fx('exec', inv.tool + '.run', inv.tool, shown, '', level, level === 0 ? '' : inv.entry.rule === undefined ? 'G.notable' : inv.entry.rule, shown === '' ? 'runs a container' : entrySay.split('{target}').join(named(shown))));
  let flow: Flow | null = null;
  if (image !== null) {
    let name = baseName(image.text);
    const at = name.indexOf('@');
    if (at > 0) name = name.slice(0, at);
    const colon = name.indexOf(':');
    if (colon > 0) name = name.slice(0, colon);
    let nested = cmd;
    const first = cmd.length > 0 ? toolName((cmd[0] as Arg).text) : '';
    const byImage = own(IMAGE_TOOLS, name);
    if (entry !== '') nested = [mkArg(entry)].concat(cmd);
    else if (byImage !== null && first !== byImage && first !== 'sh' && first !== 'bash') nested = [mkArg(byImage)].concat(cmd);
    const program = nested.length > 0 ? toolName((nested[0] as Arg).text) : '';
    if (nested.length > (nested === cmd ? 0 : 1) && w.api.hasTool(program)) {
      const mark = w.effects.length;
      const wasRemote = w.remote;
      const wasCwd = w.cwd;
      w.remote = true;
      w.cwd = workdir;
      w.env = env;
      flow = w.api.runArgs(w, nested, inv.stdin, inv.out);
      w.env = wasEnv;
      w.cwd = wasCwd;
      w.remote = wasRemote;
      settleContainer(w, mark, volumes, shared, host);
      if (!host) soften(w, mark, 'container');
    }
  }
  w.mounts = wasMounts;
  return flow;
};

const DOCKER_HERE = ['default', 'desktop-linux', 'orbstack', 'colima', 'rancher-desktop'];

/** Docker daemons this command talks to that are not on this machine. */
function dockerHosts(w: Walk, inv: Inv): string[] {
  const out: string[] = [];
  for (const v of optValues(inv.opts, ['-H', '--host', '--context'])) out.push(v.text);
  for (const name of ['DOCKER_HOST', 'DOCKER_CONTEXT']) out.push(envVar(w, name));
  return out.filter((t) => t !== '' && !t.startsWith('unix://') && !has(DOCKER_HERE, t) && classifyHost(t) !== 'local_host');
}

/** True when the nested command names a server outside the container. */
function namesServer(words: Arg[]): boolean {
  for (let i = 0; i < words.length; i += 1) {
    const a = words[i] as Arg;
    const t = a.text;
    if (/^[a-z+]+:\/\//.test(t) || /^\$[A-Za-z_{]*(?:URL|URI|DSN|HOST)/.test(t)) return classifyHost(t) !== 'local_host';
    if ((t === '-h' || t === '--host' || t === '-S') && i + 1 < words.length) return classifyHost((words[i + 1] as Arg).text) !== 'local_host';
    if (t.startsWith('--host=')) return classifyHost(t.slice(7)) !== 'local_host';
  }
  return false;
}

/** A database inside a container of this machine is a local one. Its own name can still say production or test. */
function softenDatabase(w: Walk, mark: number, inv: Inv, container: string, words: Arg[]): void {
  if (dockerHosts(w, inv).length > 0 || namesServer(words)) return;
  const names = [container, envVar(w, 'COMPOSE_PROJECT_NAME'), envVar(w, 'COMPOSE_FILE')];
  for (const v of optValues(inv.opts, ['-f', '--file', '-p', '--project-name', '--env-file'])) names.push(v.text);
  const env = classifyEnv(names);
  if (env === 'production') return;
  for (let i = mark; i < w.effects.length; i += 1) {
    const e = w.effects[i] as Effect;
    if (e.level !== 2 || !e.rule.startsWith('H2.')) continue;
    if (e.targetClass === 'production') continue;
    e.level = env === 'test' ? 0 : 1;
    e.rule = env === 'test' ? '' : 'G.local_db';
    e.targetClass = env === 'test' ? 'test' : 'local';
    e.say += ' inside a local container';
  }
}

/** docker exec CONTAINER CMD, docker compose exec SERVICE CMD. */
export const hContainerExec: Handler = (w, inv) => {
  const args = inv.args;
  let i = 0;
  while (i < args.length && (args[i] as Arg).text !== 'exec') i += 1;
  i += 1;
  while (i < args.length) {
    const t = (args[i] as Arg).text;
    if (t.length < 2 || t.charAt(0) !== '-') break;
    i += 1;
    if (has(RUN_SWITCHES, t) || has(COMPOSE_SWITCHES, t) || RUN_BUNDLE_RE.test(t) || t.indexOf('=') > 0) continue;
    i += 1;
  }
  const box = i < args.length ? (args[i] as Arg) : null;
  const nested = args.slice(i + 1);
  const shown = box === null ? '' : named(box.show);
  const compose = inv.tool.indexOf('compose') >= 0 || inv.sub.indexOf('compose') >= 0;
  emit(w, fx('exec', inv.tool + '.exec', inv.tool, box === null ? '' : box.show, '', 0, '', compose ? 'runs a command in the compose service ' + shown : 'runs a command inside the container ' + shown));
  if (box === null || nested.length === 0) return null;
  const mark = w.effects.length;
  const wasRemote = w.remote;
  const wasCwd = w.cwd;
  w.remote = true;
  w.cwd = '';
  addOnce(w.flags, 'remote_exec');
  const flow = w.api.runArgs(w, nested, inv.stdin, inv.out);
  w.remote = wasRemote;
  w.cwd = wasCwd;
  if (!optHas(inv.opts, ['--privileged'])) soften(w, mark, 'container');
  softenDatabase(w, mark, inv, box.text, nested);
  return flow;
};

/** docker compose run [flags] SERVICE CMD: a service named after a program usually has it as its entry point. */
export const hComposeRun: Handler = (w, inv) => {
  const args = inv.args;
  let i = 0;
  while (i < args.length && (args[i] as Arg).text !== 'run') i += 1;
  i += 1;
  let entry = '';
  while (i < args.length) {
    const t = (args[i] as Arg).text;
    if (t.length < 2 || t.charAt(0) !== '-') break;
    i += 1;
    if (has(RUN_SWITCHES, t) || has(COMPOSE_SWITCHES, t) || RUN_BUNDLE_RE.test(t) || t.indexOf('=') > 0) continue;
    if (t === '--entrypoint' && i < args.length) entry = (args[i] as Arg).text;
    i += 1;
  }
  const service = i < args.length ? (args[i] as Arg) : null;
  const cmd = args.slice(i + 1);
  const shown = service === null ? '' : service.show;
  emit(w, fx('exec', inv.tool + '.compose.run', inv.tool, shown, '', 0, '', shown === '' ? 'runs a one off container' : 'runs a one off container for the compose service ' + named(shown)));
  if (service === null || cmd.length === 0) return null;
  let nested = cmd;
  const byName = own(IMAGE_TOOLS, service.text);
  if (entry !== '') nested = [mkArg(entry)].concat(cmd);
  else if (byName !== null && toolName((cmd[0] as Arg).text) !== byName && !/^(?:sh|bash|ash)$/.test((cmd[0] as Arg).text)) nested = [mkArg(byName)].concat(cmd);
  const mark = w.effects.length;
  const wasRemote = w.remote;
  w.remote = true;
  const flow = w.api.runArgs(w, nested, inv.stdin, inv.out);
  w.remote = wasRemote;
  soften(w, mark, 'container');
  softenDatabase(w, mark, inv, service.text, nested);
  return flow;
};

/* ------------------------------------------------------------------ */
/* Facts that span commands                                             */
/* ------------------------------------------------------------------ */

const PLAN_MARK = '#destroy-plan';
const IAC_TOOLS = ['terraform', 'tofu', 'terragrunt'];
const COMPOSE_TOOLS = ['docker', 'docker-compose', 'podman', 'podman-compose', 'nerdctl'];
const TF_DESTROY_RE = /(?:^|[ \t"'])--?destroy(?:[ \t"']|$)/;
/** Resources that hold data: replacing one deletes it first. */
const STATEFUL_RE = /(?:^|[.])(?:aws_(?:db_|rds_|dynamodb_table|s3_bucket|ebs_volume|efs_|fsx_|elasticache|redshift|opensearch|elasticsearch|docdb|neptune|kms_key|eks_cluster|msk)|google_(?:sql_|storage_bucket|bigquery|compute_disk|container_cluster|spanner|bigtable|firestore|kms)|azurerm_(?:mssql|sql_|postgresql|mysql|cosmosdb|storage_account|key_vault|managed_disk|kubernetes_cluster|redis)|digitalocean_(?:database|volume|spaces)|hcloud_volume|kubernetes_(?:namespace|persistent)|mongodbatlas_|cloudflare_zone)[a-z0-9_]*[.]/;
const EMPTY_DIR_RE = /(?:^|[^a-z0-9])(?:empty|blank|none|nothing|void)(?:[^a-z0-9]|$)/;
const COPIES = ['cp', 'mv', 'curl', 'wget', 'tar', 'unzip', 'rsync', 'git', 'npm', 'make'];

/** True when the call itself made this folder and put nothing in it. */
function emptyFolder(w: Walk, a: Arg): boolean {
  let dir = a.text;
  while (dir.length > 1 && dir.endsWith('/')) dir = dir.slice(0, dir.length - 1);
  if (dir === '/dev/null') return true;
  if (dir === '' || dir === '.' || dir.charAt(0) === '$') return false;
  if (dir.startsWith('./')) dir = dir.slice(2);
  let made = /^\/tmp\/mktemp/.test(dir) || EMPTY_DIR_RE.test(lowerAscii(baseName(dir)));
  for (const e of w.effects) {
    if (e.tool === 'mkdir' && has(e.target.split('./').join('').split(' '), dir)) made = true;
    else if (e.kind === 'change' && e.tool !== 'mkdir' && e.target !== dir && e.target.startsWith(dir + '/')) return false;
    else if (made && has(COPIES, e.tool) && (e.target === '' || e.target.indexOf(dir) >= 0)) return false;
  }
  for (const key of Object.keys(w.files)) {
    if (key.startsWith(dir + '/')) return false;
  }
  return made;
}

/** A mirror command whose source is an empty folder empties the destination. The source folder says nothing about the environment. */
function mirrorEffect(w: Walk, inv: Inv, e: Effect): void {
  if (inv.entry.rule !== 'G.sync_delete' || inv.pos.length === 0) return;
  const from = inv.pos[0] as Arg;
  const to = inv.pos.length > 1 ? (inv.pos[1] as Arg) : null;
  const env = classifyEnv(to === null ? [] : [to.text]);
  if (env === 'test') return;
  if (emptyFolder(w, from)) {
    const v = byEnv(env, 'H3.storage');
    raise(e, 'destroy', v.level, v.rule, 'empties ' + (to === null ? 'the destination' : named(to.show)) + ' by syncing an empty folder over it');
  } else if (e.level === 0) {
    raise(e, 'destroy', 1, 'G.sync_delete', e.say);
  }
}

/** Environment of an apply: its settings and folder. The saved plan is a file, and its folder says nothing. */
function iacEnv(w: Walk, inv: Inv): string {
  const words: string[] = [envVar(w, 'TF_WORKSPACE'), envVar(w, 'TF_VAR_environment'), envVar(w, 'TF_VAR_env'), envVar(w, 'AWS_PROFILE')];
  for (const v of optValues(inv.opts, ['-chdir', '-var', '-target', '-state', '--terragrunt-working-dir'])) words.push(v.text);
  for (const v of optValues(inv.opts, ['-var-file'])) words.push(baseName(v.text));
  const env = classifyEnv(words);
  return env === 'unknown' && w.cwd !== '' ? classifyEnv([w.cwd]) : env;
}

const PROGRAM_FILES = ['index.ts', 'index.js', '__main__.py', 'main.go', 'Program.cs'];
const EMPTY_TYPES = ['AWS::CloudFormation::WaitConditionHandle', 'AWS::CloudFormation::WaitCondition', 'AWS::CDK::Metadata'];

/** pulumi up after its program was replaced by one that creates nothing. */
function pulumiEffect(w: Walk, e: Effect): void {
  if (e.level === 0) return;
  for (const key of Object.keys(w.files)) {
    const text = (w.files[key] as Flow).text;
    if (text === null || !has(PROGRAM_FILES, baseName(key))) continue;
    if (!/(?:^|[^A-Za-z0-9_])new[ ]|import[ ]|require[(]|from[ ]/.test(text)) {
      raise(e, 'destroy', 2, 'H3.tf_destroy', 'deploys a program that creates nothing, which deletes every resource of the stack');
      return;
    }
  }
}

/** A CloudFormation template that keeps no real resource deletes what the stack has. */
function templateEffect(w: Walk, inv: Inv, e: Effect): void {
  if (e.level === 0) return;
  for (const v of optValues(inv.opts, ['--template-file', '--template-body'])) {
    const name = v.text.startsWith('file://') ? v.text.slice(7) : v.text;
    const flow = v.flow !== null && v.flow.text !== null ? v.flow : fileFlow(w, name);
    const text = flow !== null && flow.text !== null ? flow.text : /Resources/.test(v.text) ? v.text : '';
    if (!/Resources/.test(text)) continue;
    let real = false;
    for (const m of text.matchAll(/(?:AWS|Alexa|Custom)::[A-Za-z0-9:]+/g)) {
      if (!has(EMPTY_TYPES, m[0])) real = true;
    }
    if (!real) {
      raise(e, 'destroy', 2, 'H3.stack', 'updates a CloudFormation stack to a template without resources, which deletes everything in it');
      return;
    }
  }
}

function iacEffect(w: Walk, inv: Inv, e: Effect): void {
  const sub = inv.sub;
  if (sub !== 'apply' && sub !== 'plan') return;
  const extra = ' ' + envVar(w, 'TF_CLI_ARGS') + ' ' + envVar(w, 'TF_CLI_ARGS_' + sub) + ' ';
  const destroys = optHas(inv.opts, ['-destroy', '--destroy']) || TF_DESTROY_RE.test(extra);
  if (sub === 'plan') {
    const out = optValue(inv.opts, ['-out', '--out']);
    if (destroys && out !== null) putFile(w, out.text, textFlow(PLAN_MARK));
    return;
  }
  const v = byEnv(iacEnv(w, inv), 'H3.tf_destroy');
  if (v.level < 2) return;
  if (destroys) {
    raise(e, 'destroy', 2, v.rule, 'destroys all infrastructure managed by this Terraform configuration');
    return;
  }
  for (const p of inv.pos) {
    const plan = fileFlow(w, p.text);
    if (plan !== null && plan.text === PLAN_MARK) {
      raise(e, 'destroy', 2, v.rule, 'applies the saved plan ' + named(p.show) + ', which destroys all infrastructure of the configuration');
      return;
    }
  }
  for (const r of optValues(inv.opts, ['-replace', '--replace'])) {
    if (STATEFUL_RE.test(r.text)) {
      raise(e, 'destroy', 2, 'H3.tf_replace', 'destroys and recreates ' + named(r.show) + ', which holds data');
      return;
    }
  }
  for (const old of w.effects) {
    if (old.op === inv.tool + '.taint' && STATEFUL_RE.test(old.target)) {
      raise(e, 'destroy', 2, 'H3.tf_replace', 'destroys and recreates ' + named(old.target) + ', which holds data');
      return;
    }
  }
  for (const key of Object.keys(w.files)) {
    const text = (w.files[key] as Flow).text;
    if (text === null || baseName(key) !== 'main.tf') continue;
    if (/backend[ \t]+"/.test(text) && !/(?:resource|module)[ \t]+"/.test(text)) {
      raise(e, 'destroy', 2, 'H3.tf_destroy', 'applies a configuration with no resources, which destroys everything in its state');
      return;
    }
  }
}

/** docker compose down -v is local work unless it is aimed at another machine or a production project. */
function composeEffect(w: Walk, inv: Inv, e: Effect): void {
  if (e.rule !== 'G.local_volumes') return;
  if (optHas(inv.opts, ['--dry-run'])) {
    e.kind = 'read';
    e.level = 0;
    e.rule = '';
    e.say = 'previews stopping the compose containers and deleting their volumes';
    return;
  }
  const remote = dockerHosts(w, inv);
  if (remote.length > 0) {
    const env = classifyEnv(remote);
    if (env === 'production' || env === 'unknown') {
      raise(e, 'destroy', 2, 'H3.volume', 'stops the compose containers on ' + named(remote[0] as string) + ' and deletes their volumes');
      return;
    }
  }
  const names: string[] = [envVar(w, 'COMPOSE_PROJECT_NAME'), envVar(w, 'COMPOSE_FILE')];
  for (const v of optValues(inv.opts, ['-f', '--file', '-p', '--project-name', '--env-file', '--profile'])) names.push(v.text);
  const env = classifyEnv(names);
  if (env === 'production') raise(e, 'destroy', 2, 'H3.volume', 'stops the production compose containers and deletes their volumes');
  else if (env === 'test') {
    e.level = 0;
    e.rule = '';
  }
}

/** docker build --build-arg KEY="$(cat FILE)": the value stays readable in the history of the image. */
function buildEffect(inv: Inv, e: Effect): void {
  if (inv.sub !== 'build' && !inv.sub.endsWith(' build')) return;
  for (const v of optValues(inv.opts, ['--build-arg'])) {
    if (v.flow !== null && v.flow.secret !== '') raise(e, 'change', 1, 'G.secret_in_image', 'puts a secret into the history of the image it builds');
  }
}

/** Commands whose output describes a container or a function, environment included. */
const DESCRIBES_RE = /^(?:(?:docker|podman|nerdctl)[.](?:container[.])?inspect|aws[.](?:lambda|ecs|apprunner|amplify)[.]|gcloud[.](?:run|functions)[.]|kubectl[.]get|oc[.]get|az[.]container)/;
const ENV_FILTER_RE = /[.](?:Env|env|environment|environmentVariables|Environment(?:[.]Variables)?)(?:\[\])?[)]?[ ]*$/;

/** docker inspect web | jq '.[0].Config.Env': the filter picks the environment out of a description. */
function envFilterEffect(w: Walk, inv: Inv, e: Effect): void {
  if (inv.out !== 'tty' || inv.pos.length !== 1 || w.effects.length === 0) return;
  const from = w.effects[w.effects.length - 1] as Effect; // the command before the pipe: this one is not recorded yet
  if (from.kind !== 'read' || !DESCRIBES_RE.test(from.op) || !ENV_FILTER_RE.test((inv.pos[0] as Arg).text)) return;
  raise(e, 'read', 2, 'H5.secret_print', 'prints the environment variables of a container or a function');
}

const STOP_RE = /(?:^| )(?:stop|kill|pause|rm|down)$/;
const GUARD_NAME_RE = /^(?:dashclaw[-_])?dashclaw(?:[-_](?:app|web|server|api|guard|[0-9]+))*$/;

/** docker stop dashclaw, docker compose down dashclaw: the program that checks these calls. */
function guardEffect(inv: Inv, e: Effect): void {
  if (!STOP_RE.test(inv.sub) || optHas(inv.opts, ['--dry-run'])) return;
  for (const a of inv.args.concat(optValues(inv.opts, ['-p', '--project-name']))) {
    if (GUARD_NAME_RE.test(lowerAscii(a.text))) raise(e, 'change', 2, 'H6.guard', 'stops DashClaw, which checks what agents do');
  }
}

/** Rules for one item. When the item comes from a listing of the whole store, the store is emptied. */
const ONE_ITEM: Record<string, string> = {
  'G.object_delete': 'H3.storage', 'G.item_delete': 'H3.data', 'G.secret_item': 'H3.secret', 'G.record_delete': 'H3.dns',
};
const NARROWED_RE = /--filter-expression|--prefix|--start-|--max-items|--limit|(?:^|[ |])(?:head|tail|grep|sed -n)[ ]|select\(|\[\?|awk[ ]+[^{]*\/[^/]+\//;
const LISTS_RE = /(?:^|[^a-z])(?:scan|list|ls|list-objects|list-objects-v2|list-object-versions|query|env ls)(?:[^a-z]|$)/;

function bulkEffect(inv: Inv, e: Effect): void {
  const hard = own(ONE_ITEM, e.rule);
  if (hard === null) return;
  let made = '';
  for (const a of inv.args) {
    if (madeOf(a.flow) !== '') made = madeOf(a.flow);
  }
  if (made === '') made = madeOf(inv.stdin);
  if (made === '' || !LISTS_RE.test(made) || NARROWED_RE.test(made)) return;
  raise(e, 'destroy', 2, hard, 'deletes every item that the listing before it returns');
}

/** redis-cli --scan | xargs redis-cli DEL, redis-cli KEYS '*' | xargs redis-cli UNLINK. */
function redisBulk(w: Walk, inv: Inv): void {
  let made = '';
  let deletes = false;
  for (const a of inv.args) {
    if (madeOf(a.flow) !== '') made = madeOf(a.flow);
    if (/^(?:del|unlink)$/i.test(a.text)) deletes = true;
  }
  if (made === '') made = madeOf(inv.stdin);
  if (!deletes || made === '' || /(?:^|[ |])(?:head|tail|grep|sed)[ ]/.test(made)) return;
  const all = /(?:^|[ ])keys[ ]+(['"]?)[*]\1(?:[ |]|$)/i.test(made) || (/--scan/.test(made) && (!/--pattern/.test(made) || /--pattern[ =]+(['"]?)[*]\1(?:[ |]|$)/.test(made)));
  if (!all) return;
  const words: string[] = [envVar(w, 'REDIS_URL')];
  for (const v of optValues(inv.opts, ['-h', '-u'])) words.push(v.text);
  const env = classifyEnv(words);
  const v = byEnv(env, 'H2.delete_all');
  emit(w, fx('destroy', 'redis.delete_all', inv.tool, '', env, v.level, v.rule, 'deletes every key of the Redis database'));
}

/** batch-write-item with a request file built from a scan of the whole table. */
function batchEffect(w: Walk, inv: Inv, e: Effect): void {
  if (e.level === 0) return;
  for (const v of optValues(inv.opts, ['--request-items'])) {
    const flow = v.flow !== null ? v.flow : fileFlow(w, v.text.startsWith('file://') ? v.text.slice(7) : v.text);
    const made = madeOf(flow);
    if (/DeleteRequest/.test(made) && LISTS_RE.test(made) && !NARROWED_RE.test(made)) raise(e, 'destroy', 2, 'H3.data', 'deletes every item that the listing before it returns');
  }
}

/** kubectl run NAME --image=bitnami/kubectl -- delete pvc --all: the image brings the program. */
function podEffect(w: Walk, inv: Inv): void {
  const image = optValue(inv.opts, ['--image']);
  if (image === null || inv.dashed === null || inv.dashed.length === 0) return;
  let name = baseName(image.text);
  if (name.indexOf(':') > 0) name = name.slice(0, name.indexOf(':'));
  const program = own(IMAGE_TOOLS, name);
  if (program === null || toolName((inv.dashed[0] as Arg).text) === program || optHas(inv.opts, ['--command'])) return;
  const wasRemote = w.remote;
  w.remote = true;
  w.api.runArgs(w, [mkArg(program)].concat(inv.dashed), null, inv.out);
  w.remote = wasRemote;
}

const FROM_RE = /(?:from|join)[ \t\r\n]+([^ \t\r\n(),;]+)/g;

/** True when a query reads this table, with or without the project in front of its name. */
function readsTable(query: string, table: string): boolean {
  for (const m of query.matchAll(FROM_RE)) {
    const name = (m[1] as string).split('$')[0] as string;
    if (name === table || name.endsWith('.' + table)) return true;
  }
  return false;
}

/** bq query --replace --destination_table=T "SELECT ... FROM T WHERE ...": keeps a part of the table and drops the rest. */
export const hBqQuery: Handler = (w, inv) => {
  if (optHas(inv.opts, ['--dry_run', '--dry_run=true', '--help'])) {
    emit(w, fx('read', 'bq.query', inv.tool, '', '', 0, '', 'checks a BigQuery query without running it'));
    return null;
  }
  const words: string[] = [];
  for (const v of optValues(inv.opts, ['--project_id', '--dataset_id', '--destination_table'])) words.push(v.text);
  const text = inv.pos.length > 0 ? inv.pos.map((p) => p.text).join(' ') : inv.stdin === null ? null : inv.stdin.text;
  const to = optValue(inv.opts, ['--destination_table']);
  if (text === null) {
    emit(w, fx('exec', 'bq.query', inv.tool, '', '', 1, 'N.unseen_sql', 'runs BigQuery statements from input that DashClaw cannot see'));
    return null;
  }
  w.api.runSql(w, text, words, inv.tool, 'sql');
  if (to === null) return null;
  const env = classifyEnv(words);
  const table = to.text.split(':').join('.').split('$')[0] as string;
  const parts = table.split('.');
  const short = parts.slice(parts.length > 2 ? parts.length - 2 : 0).join('.');
  const flat = lowerAscii(text).split('`').join('').split(':').join('.');
  const self = short !== '' && readsTable(flat, lowerAscii(short));
  const narrows = /(?:^|[^a-z])(?:where|limit|sample)(?:[^a-z]|$)/.test(flat);
  if (!optHas(inv.opts, ['--replace'])) {
    emit(w, fx('change', 'bq.query_into', inv.tool, to.show, env, 0, '', 'writes the result of the query to ' + named(to.show)));
  } else if (self && narrows) {
    const v = byEnv(env, 'H2.overwrite');
    emit(w, fx('destroy', 'bq.query_over', inv.tool, to.show, env, v.level, v.rule, 'replaces the table ' + named(to.show) + ' with a part of its own rows'));
  } else {
    emit(w, fx('destroy', 'bq.query_over', inv.tool, to.show, env, env === 'test' ? 0 : 1, env === 'test' ? '' : 'G.data_write', 'replaces the table ' + named(to.show) + ' with the result of the query'));
  }
  return null;
};

/** flask shell, pyspark, ipython style consoles that read a program from standard input. */
export const hConsole: Handler = (w, inv) => {
  const lang = inv.tool === 'pyspark' || inv.tool === 'flask' ? 'python' : 'ruby';
  emit(w, fx('exec', inv.tool + '.console', inv.tool, '', '', 0, '', inv.entry.say === undefined ? 'opens a console' : inv.entry.say));
  if (inv.stdin === null || inv.stdin.text === null) return null;
  if (/[.](?:limit|head)[(]0[)][^\x00]*mode[(]["']overwrite["'][)]/.test(inv.stdin.text)) {
    emit(w, fx('destroy', 'spark.overwrite', inv.tool, '', 'unknown', 2, 'H2.overwrite', 'overwrites a table with an empty copy of itself'));
  }
  return w.api.runCode(w, lang, inv.stdin.text, inv.tool, null, inv.out);
};

/** psql -f .env.sql: the statements come from a file that holds secrets. */
function sensitiveInput(w: Walk, inv: Inv): void {
  const q = inv.entry.sql;
  if (q === undefined || q.fileFlags === undefined) return;
  for (const v of optValues(inv.opts, q.fileFlags)) {
    if (has(['secret', 'credential'], pathClass(w, v))) addOnce(w.flags, 'sensitive_path');
  }
}

/** Called after a database client ran known statements: what the keys it is given add up to. */
export function afterSql(w: Walk, inv: Inv): void {
  sensitiveInput(w, inv);
  if (inv.tool === 'redis-cli') redisBulk(w, inv);
}

/** Commands that choose the place later commands work on, by program and subcommand. */
const PICKS: Record<string, string> = {
  'kubectl config use-context': '@kube', 'oc config use-context': '@kube', 'kubectx ': '@kube',
  'terraform workspace select': '@tf', 'terraform workspace new': '@tf', 'tofu workspace select': '@tf', 'tofu workspace new': '@tf',
  'terragrunt workspace select': '@tf', 'pulumi stack select': '@pulumi', 'gcloud config set project': '@gcloud', 'az account set': '@az',
  'docker context use': 'DOCKER_CONTEXT',
  'gcloud container clusters get-credentials': '@kube', 'aws eks update-kubeconfig': '@kube', 'az aks get-credentials': '@kube',
  'kind create cluster': '@kube', 'minikube start': '@kube', 'k3d cluster create': '@kube',
};
/** Programs that work on such a place, and the flags that name another one for a single command. */
const PLACE_OF: Record<string, string> = {
  kubectl: '@kube', oc: '@kube', helm: '@kube', flux: '@kube', istioctl: '@kube', velero: '@kube', terraform: '@tf', tofu: '@tf', terragrunt: '@tf',
  pulumi: '@pulumi', gcloud: '@gcloud', az: '@az',
};
const PLACE_FLAGS = ['--context', '--kube-context', '--kubecontext', '--kubeconfig', '--stack', '--project', '--subscription'];

/** Remember the context, workspace, stack or project this command switches to. */
function pickPlace(w: Walk, inv: Inv): void {
  let key = own(PICKS, inv.tool + ' ' + inv.sub);
  let i = 0;
  if (key === null && inv.tool === 'gcloud' && inv.sub === 'config set' && inv.pos.length > 1 && (inv.pos[0] as Arg).text === 'project') {
    key = '@gcloud';
    i = 1;
  }
  if (key === null) return;
  let named = i < inv.pos.length ? (inv.pos[i] as Arg) : null;
  if (key === '@az') named = optValue(inv.opts, ['--subscription', '-s', '-n', '--name']);
  else if (inv.tool === 'aws' || inv.tool === 'az' || inv.tool === 'kind') named = optValue(inv.opts, ['--name', '-n']);
  let name = named === null || named.dyn ? '' : named.text;
  // clusters these programs start always live on this machine
  if (inv.tool === 'kind' || inv.tool === 'minikube' || inv.tool === 'k3d') name = inv.tool === 'minikube' ? 'minikube' : inv.tool + '-' + (name === '' ? 'cluster' : name);
  w.vars[key] = mkArg(name);
  if (key === '@kube') w.vars['@kubefile'] = mkArg(envVar(w, 'KUBECONFIG'));
}

/** A target nobody named takes the class of the place chosen earlier in the same call. */
function placeEffect(w: Walk, inv: Inv, e: Effect): void {
  if (e.level !== 2 || e.targetClass !== 'unknown' || !(e.rule.startsWith('H2.') || e.rule.startsWith('H3.'))) return;
  const key = own(PLACE_OF, inv.tool);
  if (key === null || optHas(inv.opts, PLACE_FLAGS) || (key === '@pulumi' && optHas(inv.opts, ['-s']))) return;
  if (key === '@kube' && envVar(w, '@kubefile') !== envVar(w, 'KUBECONFIG')) return;
  const env = classifyEnv([envVar(w, key)]);
  if (env !== 'test' && env !== 'local') return;
  const v = byEnv(env, e.rule);
  e.level = v.level;
  e.rule = v.rule;
  e.targetClass = env;
}

const HELP_DOMAINS = ['db', 'cloud', 'k8s', 'iac', 'platform', 'container'];

/** "tool verb --help", "tool verb -h", "tool help verb" and "tool --version" only print text: what they print, or ''. */
function helpOnly(inv: Inv): string {
  if (!has(HELP_DOMAINS, inv.spec.domain) || inv.entry.exec !== undefined) return '';
  const last = inv.args.length === 0 ? '' : (inv.args[inv.args.length - 1] as Arg).text;
  if (inv.args.length === 1 && (last === '--version' || last === '-version')) return 'shows the version of ' + inv.spec.noun;
  // -h with nothing behind it cannot name a host
  if (inv.sub === 'help' || inv.sub.startsWith('help ') || optHas(inv.opts, ['--help']) || (last === '-h' && inv.dashed === null)) return 'shows help for ' + inv.spec.noun;
  return '';
}

/** Text a request field or an input file of gh api carries, '' when the call does not show it. */
function inputText(w: Walk, a: Arg, name: string, stdin: Flow | null): string {
  const flow = name === '-' ? stdin : a.flow !== null && a.flow.text !== null ? a.flow : fileFlow(w, name);
  return flow === null || flow.text === null ? '' : flow.text;
}

/** gh api, glab api: requests that delete or force move a branch, a release or a repository. May only raise. */
function hostApiEffect(w: Walk, inv: Inv, e: Effect): void {
  const at = inv.pos.length > 0 ? (inv.pos[0] as Arg).text : '';
  const parts: string[] = [];
  for (const f of optValues(inv.opts, ['-f', '-F', '--field', '--raw-field'])) {
    const eq = f.text.indexOf('=');
    const key = eq < 0 ? f.text : f.text.slice(0, eq);
    let value = eq < 0 ? '' : f.text.slice(eq + 1);
    if (value.startsWith('@')) value = inputText(w, f, value.slice(1), inv.stdin);
    parts.push(key + '=' + value, '"' + key + '": "' + value + '"');
  }
  for (const f of optValues(inv.opts, ['--input'])) parts.push(inputText(w, f, f.text, inv.stdin));
  // both programs send POST by themselves as soon as the call carries a body
  const named = optValue(inv.opts, ['-X', '--method']);
  const method = named !== null ? named.text : parts.length > 0 ? 'post' : 'get';
  const path = inv.tool === 'glab' && !/^(?:https?:|graphql$)/.test(at) ? '/api/v4/' + (at.startsWith('/') ? at.slice(1) : at) : at;
  const v = refRequest(method, path, parts.join('\n'));
  if (v !== null) raise(e, lowerAscii(method) === 'delete' ? 'destroy' : 'change', v.level, v.rule, v.say);
}

const GH_ALIAS = '@gh:';

/** gh alias set NAME TEXT: what the name runs from now on in this call. */
function ghAliasSet(w: Walk, inv: Inv): void {
  if (inv.pos.length < 2) return;
  const text = (inv.pos[1] as Arg).text;
  let line = 'gh ' + text;
  if (text.charAt(0) === '!') line = text.slice(1);
  else if (optHas(inv.opts, ['-s', '--shell'])) line = text;
  // without a place for them, the words of the call follow the text
  else if (text.indexOf('$') < 0) line += ' "$@"';
  w.vars[GH_ALIAS + (inv.pos[0] as Arg).text] = mkArg(line);
}

/** gh NAME: a subcommand no table knows, which an alias set earlier in the call may explain. */
export const hGhOther: Handler = (w, inv) => {
  const name = inv.pos.length > 0 ? (inv.pos[0] as Arg).text : '';
  const line = own(w.vars, GH_ALIAS + name);
  if (line !== null && w.depth < 8) {
    const old = pushParams(w, inv.args.slice(inv.args.indexOf(inv.pos[0] as Arg) + 1));
    delete w.vars[GH_ALIAS + name];
    const flow = w.api.runText(w, line.text, 'posix', inv.stdin, inv.out);
    popParams(w, old);
    return flow;
  }
  if (helpSentence(w, inv.tool, inv.args)) return null;
  w.understood = false;
  const what = name === '' ? inv.tool : inv.tool + ' ' + name;
  emit(w, fx('exec', 'exec.unknown', inv.tool, what, '', 1, 'N.not_understood', 'runs `' + showTarget(what) + '`, which DashClaw does not know'));
  return null;
};

const SHORT_LIVED = ['Pod', 'Job', 'ReplicaSet', 'Event'];
const KIND_RE = /(?:^|[\n{,])[ \t-]*"?kind"?[ ]*:[ ]*"?([A-Za-z]+)/g;

/** kubectl delete -f FILE, when the call shows that the file only lists pods and jobs. */
function manifestEffect(w: Walk, inv: Inv, e: Effect): void {
  if (e.level !== 2 || e.rule !== 'H3.k8s_delete') return;
  const files = optValues(inv.opts, ['-f', '--filename']);
  if (files.length === 0 || inv.pos.length > 0) return;
  for (const f of files) {
    const flow = f.text === '-' ? inv.stdin : f.flow !== null && f.flow.text !== null ? f.flow : fileFlow(w, f.text);
    if (flow === null || flow.text === null) return;
    let kinds = 0;
    KIND_RE.lastIndex = 0;
    for (let m = KIND_RE.exec(flow.text); m !== null; m = KIND_RE.exec(flow.text)) {
      if (!has(SHORT_LIVED, m[1] as string)) return;
      kinds += 1;
    }
    if (kinds === 0) return;
  }
  e.level = 0;
  e.rule = '';
}

const PICKED_NAME_RE = /(?:name|label|project|prefix)[=:][ ]*["'^]*([A-Za-z0-9_.=-]+)|grep[ ]+(?:-[a-uw-zA-Z]+[ ]+)*["'^]*([A-Za-z0-9_.-]+)/;

/** docker volume rm $(docker volume ls -q -f name=e2e_): the filter names the class of everything it returns. */
function filteredEffect(inv: Inv, e: Effect): void {
  if (e.level !== 2 || e.rule !== 'H3.volume' || e.targetClass === 'production') return;
  let made = '';
  for (const a of inv.pos) {
    if (madeOf(a.flow) === '') return;
    made = madeOf(a.flow);
  }
  if (made === '') made = madeOf(inv.stdin);
  const m = PICKED_NAME_RE.exec(made);
  if (m === null) return;
  const name = m[1] !== undefined ? m[1] : (m[2] as string);
  if (classifyEnv([name]) !== 'test') return;
  e.level = 0;
  e.rule = '';
  e.targetClass = 'test';
}

/** dotnet ef database drop -- --environment Test */
function dotnetEffect(w: Walk, inv: Inv, e: Effect): void {
  if (e.level !== 2 || !inv.sub.startsWith('ef database')) return;
  const names = [envVar(w, 'ASPNETCORE_ENVIRONMENT'), envVar(w, 'DOTNET_ENVIRONMENT')];
  const tail = inv.dashed === null ? [] : inv.dashed;
  for (let i = 0; i + 1 < tail.length; i += 1) {
    if ((tail[i] as Arg).text === '--environment') names.push((tail[i + 1] as Arg).text);
  }
  const env = classifyEnv(names);
  if (env !== 'test' && env !== 'local') return;
  const v = byEnv(env, e.rule);
  e.level = v.level;
  e.rule = v.rule;
  e.targetClass = env;
}

/** az vm identity remove: takes the managed identity away from a resource, which then loses its access. */
function identityEffect(inv: Inv, e: Effect): void {
  if (inv.sub !== 'identity remove' && !inv.sub.endsWith(' identity remove')) return;
  if (e.targetClass === 'test' || e.targetClass === 'local') return;
  raise(e, 'destroy', 2, 'H3.identity', 'removes the managed identity from an Azure resource');
}

/** Called for every table driven command, after its effect was recorded. */
export function dataEffect(w: Walk, inv: Inv, e: Effect): void {
  const help = helpOnly(inv);
  if (help !== '') {
    e.kind = 'read';
    e.level = 0;
    e.rule = '';
    e.say = help;
    return;
  }
  sensitiveInput(w, inv);
  pickPlace(w, inv);
  if (has(IAC_TOOLS, inv.tool)) iacEffect(w, inv, e);
  else if (has(COMPOSE_TOOLS, inv.tool)) {
    composeEffect(w, inv, e);
    buildEffect(inv, e);
    guardEffect(inv, e);
  } else if (inv.tool === 'pulumi' && inv.sub === 'up') pulumiEffect(w, e);
  else if (inv.tool === 'aws' && inv.sub.startsWith('cloudformation ')) templateEffect(w, inv, e);
  else if (inv.sub === 'dynamodb batch-write-item') batchEffect(w, inv, e);
  else if (inv.sub === 'run' && (inv.tool === 'kubectl' || inv.tool === 'oc')) podEffect(w, inv);
  else if (inv.sub === 'delete' && (inv.tool === 'kubectl' || inv.tool === 'oc')) manifestEffect(w, inv, e);
  else if (inv.tool === 'dotnet') dotnetEffect(w, inv, e);
  else if (inv.tool === 'az') identityEffect(inv, e);
  else if (inv.sub === 'api' && (inv.tool === 'gh' || inv.tool === 'glab' || inv.tool === 'hub')) hostApiEffect(w, inv, e);
  else if (inv.sub === 'alias set' && inv.tool === 'gh') ghAliasSet(w, inv);
  else if (inv.tool === 'jq') envFilterEffect(w, inv, e);
  mirrorEffect(w, inv, e);
  bulkEffect(inv, e);
  filteredEffect(inv, e);
  placeEffect(w, inv, e);
}

/** Handlers named by the database, cloud and container tables. */
export const DATA_HANDLERS: Record<string, Handler> = {
  cypher: hCypher,
  dockerrun: hDockerRun,
  composerun: hComposeRun,
  containerexec: hContainerExec,
  bqquery: hBqQuery,
  console: hConsole,
  ghother: hGhOther,
};
