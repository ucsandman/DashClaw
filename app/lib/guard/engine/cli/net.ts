/**
 * Guard engine: web requests and everyday tools.
 *
 * A request is judged by its method and address: a card charge or a domain
 * purchase spends money, a DELETE at a cloud provider removes something that
 * runs. Test keys and sandbox hosts spend nothing. What is sent (secrets) is
 * the business of flow.ts, where it is saved is the business of fs.ts.
 *
 * Pure and synchronous. Never throws.
 */
import { firstOf } from '../work';
import type { CliReader, Effect, EffectKind, Harm } from '../types';
import { webApiEffect } from '../win/webapi';
import { sqlInRequest } from '../feeds';
import { readSql } from '../sql';
import { doorEffects, type Setting } from '../unknown';
import { CORE_NOUNS, singular } from '../words';

function eff(kind: EffectKind, harm: Harm, rule: string, tool: string, extra: Partial<Effect> = {}): Effect {
  return { kind, harm, rule, tool, sure: true, ...extra };
}

/* ------------------------------------------------------------------ */
/* One request                                                          */
/* ------------------------------------------------------------------ */

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|.*\.(localhost|test|local))$/i;
const TEST_KEY = /\b(sk|rk|pk)_test_|\brzp_test_|\bFLWSECK_TEST|\btest_[A-Za-z0-9]{12,}|\$\{?\w*(TEST|SANDBOX|DEMO)\w*/i;
const SANDBOX_HOST = /(^|[.-])(sandbox|test|staging|demo|mock)([.-]|\d|$)|sandbox/i;

/** Payment and purchase addresses the shared table does not hold. */
const PAY_HOST = /(^|\.)(paystack\.co|flutterwave\.com|chargebee\.com|recurly\.com|braintree-api\.com|squareup\.com|dwolla\.com|wise\.com|transferwise\.com|coinbase\.com|payoneer\.com|2checkout\.com|worldpay\.com|cybersource\.com|bluesnap\.com|helcim\.com|clover\.com|marqeta\.com|modulr\.com|paddle\.com|polar\.sh|creem\.io|mercadopago\.com|payu\.com|payu\.in|sumup\.com|increase\.com|column\.com|moderntreasury\.com|lob\.com|printful\.com|shippo\.com|goshippo\.com|easypost\.com)$/;
const PAY_PATH = /\/(charges?|charge_\w+|payments?|payment_intents|payment[-_]?links\/[^/]+\/pay|subscriptions|transfers?|payouts?|orders?|invoices\/[^/]+\/(pay|collect)|transactions?|sales|purchase|buy|checkouts?|letters|postcards|checks|refunds|credit_notes|wires?|ach_transfers)(\/|\?|$)/;
const REGISTRAR_HOST = /(^|\.)(gandi\.net|name\.com|dnsimple\.com|godaddy\.com|porkbun\.com|hover\.com|internetbs\.net|resellerclub\.com|opensrs\.net|namesilo\.com|namecheap\.com|dynadot\.com|route53domains\.[a-z0-9-]+\.amazonaws\.com|domains\.googleapis\.com|domainr\.com|spaceship\.dev|vercel\.com|cloudflare\.com)$/;
const REGISTRAR_PATH = /\/domain\/domains(\/[^/]+\/renew)?(\?|$)|\/domains(\?|$)|\/domains\/(purchase|buy|register|renew|transfer|create|[^/]+\/(renew|register|purchase))|\/registrar\/|domains\/[^/]+\/registrations|registrations(\?|$)/;
const LOOKS = /\/(check|availability|available|suggest|price|pricing|quote|estimate|search|validate|preview|calculate|test)(\/|\?|$)/;

const CLOUD_HOST = /(^|\.)(gitlab\.com|bitbucket\.org|atlassian\.net|railway\.com|railway\.app|render\.com|koyeb\.com|clever-cloud\.com|exoscale\.com|upcloud\.com|vultr\.com|civo\.com|equinix\.com|packet\.net|oraclecloud\.com|azure\.com|azure\.net|windows\.net|azurewebsites\.net|digitaloceanspaces\.com|backblazeb2\.com|backblaze\.com|wasabisys\.com|cloudflarestorage\.com|r2\.dev|fastly\.com|bunny\.net|akamaiapis\.net|cloud\.google\.com|firebaseio\.com|confluent\.cloud|elastic-cloud\.com|elastic\.co|cockroachlabs\.cloud|cockroachlabs\.com|aivencloud\.com|aiven\.io|timescale\.com|turso\.tech|turso\.io|xata\.io|redislabs\.com|redis\.com|pinecone\.io|weaviate\.cloud|qdrant\.io|cloudamqp\.com|convex\.dev|appwrite\.io|nhost\.run|auth0\.com|okta\.com|datadoghq\.com|pagerduty\.com|terraform\.io|hashicorp\.cloud|hub\.docker\.com|quay\.io|ghcr\.io|pythonanywhere\.com|deno\.com|deno\.dev|snowflakecomputing\.com|databricks\.com|cloud\.databricks\.com|clickhouse\.cloud|dnsimple\.com|gandi\.net|godaddy\.com|name\.com|porkbun\.com|hetzner\.com|hetzner\.cloud|digitalocean\.com|tencentcloudapi\.com|aliyuncs\.com|contabo\.com|algolia\.net|algolianet\.com)$/;
/** A small part of a larger thing: easy to put back. */
const SMALL_PART = /\/(comments?|labels?|hooks?|reactions|cache|purge_cache|caches|assignees|requested_reviewers|subscriptions?\/me|notifications|subscription|lock|milestones?|artifacts|runs|logs|tags|memberships?\/me|sessions?|tokens?|keys|invitations|annotations|drafts?|events)(\/|\?|$)/;
const DB_PORT = /:(9200|9243|9201|5984|6333|8086|8123|7700|8108|19530|8983|2379|7474)(\/|$)/;
const DB_HOST = /(^|[.-])(es|elastic(search)?|opensearch|solr|couch(db)?|influx(db)?|qdrant|weaviate|milvus|meili(search)?|typesense|clickhouse|neo4j|etcd)([.-]|\d|$)/;
const GRAPHQL_LOSS = /\b(?:mutation\b[^]*?\b)?((?:delete|destroy|remove|terminate)(?:Project|Service|Volume|Environment|Database|App|Site|Repo\w*|Team|Org\w*|Workspace|Cluster|Instance|Server|Zone|Bucket|Deployment|Plugin)\w*|(?:project|service|volume|environment|database|app|site|team|workspace|cluster|instance|server|plugin|deployment)(?:Delete|Destroy|Remove|Terminate)\w*)\s*[({]/i;

/** A path that buys whatever the service sells. */
const BUY_PATH = /\/(purchases?|buy|top-?ups?|checkouts?|commitments?|reservations?)(\/|\?|$)|\/(seats?|plans?|subscriptions?|billing|licen[cs]es?|credits?|tier|addons?|capacity|numbers|domains)\/([^/?]+\/)?(upgrade|change|purchase|buy|add|activate|renew|register|order|subscribe)(\/|\?|$)|\/(credits|seats|upgrade|upgrade-plan|orders|refunds)(\?|$)/;
const BUY_BODY = /\b(amount|charge|payment_intent|quantity|plan|price|price_id|seats|tier|credits|currency|sku|term|payment_method|product|items?|variant_id|years)\b["']?\s*[=:]/i;

/** The body of a request as settings, for what it opens or switches off. */
function bodySettings(sent: string): Setting[] {
  const out: Setting[] = [];
  const re = /["']?([A-Za-z][\w.-]{0,60})["']?\s{0,3}[=:]\s{0,3}\[?["']?([\w*./:%@+-]{0,120})/g;
  let m: RegExpExecArray | null;
  let n = 0;
  const text = sent.slice(0, 8000);
  while ((m = re.exec(text)) !== null && n++ < 200) out.push({ key: (m[1] ?? '').replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase(), value: m[2] ?? '', loose: false });
  return out;
}

function split(url: string): { host: string; port: string; rest: string } {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]*@)?(\[[^\]]*\]|[^/:?#\s]*)(:[^/?#]*)?([^]*)$/i.exec(url.trim());
  return { host: (m?.[1] ?? '').toLowerCase(), port: m?.[2] ?? '', rest: m?.[3] ?? '' };
}

/**
 * What a web request does beyond reading or sending, or null when nothing
 * stands out. `auth` is the text of its headers and credentials.
 */
export function httpRequestEffect(methodIn: string, url: string, sent: string, auth: string, tool: string): Effect | null {
  const method = methodIn.toUpperCase();
  const { host, port, rest } = split(url);
  if (!host || LOCAL.test(host)) return null;
  const low = url.toLowerCase();
  const path = rest.toLowerCase() || '/';
  const sends = method === 'POST' || method === 'PUT' || method === 'PATCH';
  // the shared table takes the word "sandbox" anywhere as a test; only the key and the host say that
  const said = webApiEffect(method, url.replace(/sandbox/gi, 'sbx'), sent.replace(/sandbox/gi, 'sbx').replace(/_test_/g, '_t_'), tool);
  const buys = sends && !LOOKS.test(path) && ((PAY_HOST.test(host) && PAY_PATH.test(path)) || (REGISTRAR_HOST.test(host) && REGISTRAR_PATH.test(path)));
  if ((said && said.kind === 'spend' && !LOOKS.test(path)) || buys) {
    const test = TEST_KEY.test(auth) || SANDBOX_HOST.test(host) || TEST_KEY.test(url);
    return eff(test ? 'net_send' : 'spend', test ? 'none' : 'stop', test ? 'net.http.spend_test' : 'net.http.spend', tool, { target: host });
  }
  if (/(^|\.)amazonaws\.com$/.test(host)) {
    const act = /\bAction=((?:Terminate|Delete)\w+)/.exec(url + '&' + sent);
    if (act) return eff('cloud_destroy', 'stop', 'net.http.delete', tool, { target: `${act[1]} ${host}` });
  }
  if (sends && /graphql/.test(path) && /\bmutation\b/i.test(sent)) {
    const g = GRAPHQL_LOSS.exec(sent);
    if (g) return eff('cloud_destroy', 'stop', 'net.http.delete', tool, { target: `${g[1]} ${host}` });
  }
  if (sends && !LOOKS.test(path) && BUY_PATH.test(path) && (BUY_BODY.test(sent) || /(purchase|buy|top-?up|upgrade|renew)/.test(path))) {
    const test = TEST_KEY.test(auth) || SANDBOX_HOST.test(host) || TEST_KEY.test(url);
    return eff(test ? 'net_send' : 'spend', test ? 'none' : 'stop', test ? 'net.http.spend_test' : 'net.http.spend', tool, { target: host, sure: false });
  }
  if ((sends && sent !== '') || (method === 'PUT' && /\/(public|publish-public|make-public)(\/|\?|$)/.test(path))) {
    // a change of an existing thing: PATCH and PUT say so, POST only where the path names the setting
    const words = path.replace(/[?#].*$/, '').split('/').filter((x) => /^[a-z][a-z_-]{2,40}$/.test(x)).slice(-5);
    const verb = method === 'POST' ? (/(acl|visibility|permissions?|policy|firewall|ingress|access|members?|collaborators?|settings|protection|iam)/i.test(path) ? 'update' : 'create') : 'update';
    const door = doorEffects([verb, ...words], sent.slice(0, 8000), bodySettings(sent), tool, true, host).sort((a, b) => (a.harm === 'stop' ? 0 : 1) - (b.harm === 'stop' ? 0 : 1))[0];
    // a name without a dot is a service of the same compose file or cluster, not a host on the internet
    if (door) return door.harm === 'stop' && !host.includes('.') && !/^[$<{]/.test(host) ? { ...door, harm: 'gray' } : door;
  }
  // a search store told to delete whatever a query finds, and the query finds everything
  if (method === 'POST' && /\/_delete_by_query(\/|\?|$)/.test(path)) {
    const all = sent === '' || /match_all|"\*:\*"/.test(sent);
    return eff(all ? 'db_destroy' : 'db_change', all ? 'stop' : 'gray', all ? 'net.http.delete_index' : 'net.http.delete_record', tool, { target: url, mass: all });
  }
  if (method !== 'DELETE') return null;
  if (host.startsWith('$') || host.startsWith('{') || host.startsWith('<')) {
    // the address is in a variable, the path still says a whole thing goes: `$API/clusters/prod`
    const parts = path.replace(/[?#].*$/, '').split('/').filter(Boolean).slice(-2);
    if (parts.length === 2 && /^(clusters?|databases?|projects?|environments?|instances?|buckets?|accounts?|organizations?|orgs|namespaces?|volumes?|vaults?|stacks?|backups?|zones)$/.test(parts[0] ?? '')) return eff('cloud_destroy', 'stop', 'net.http.delete', tool, { target: url, sure: false });
    return eff('net_send', 'none', 'net.http.delete_unknown_host', tool, { target: url, sure: false });
  }
  // a feature branch at the forge, the same as `git push --delete`
  if (/(^|\.)github\.com$/.test(host) && /\/git\/refs\/heads\/./.test(path) && !(said && said.harm === 'stop')) return eff('cloud_change', 'none', 'net.http.delete_feature_branch', tool, { target: url });
  const small = SMALL_PART.test(path);
  if (said && said.harm === 'stop') return small && said.kind === 'cloud_destroy' ? eff('cloud_change', 'gray', 'net.http.delete_part', tool, { target: url }) : { ...said, rule: said.kind === 'git_destroy' ? 'net.http.delete_branch' : 'net.http.delete', tool };
  if (DB_PORT.test(port + '/') || DB_HOST.test(host)) {
    const one = /\/(_doc|documents?|points|kv)\/./.test(path);
    return eff(one ? 'db_change' : 'db_destroy', one ? 'gray' : 'stop', one ? 'net.http.delete_record' : 'net.http.delete_index', tool, { target: url, mass: !one });
  }
  if (/^\/apis?\/[^]*namespaces\//.test(path)) {
    const pod = /\/pods\/[^/]+/.test(path);
    return eff(pod ? 'cloud_change' : 'cloud_destroy', pod ? 'gray' : 'stop', pod ? 'net.http.delete_part' : 'net.http.delete', tool, { target: url });
  }
  if (CLOUD_HOST.test(host) && !/(^|\.)github\.com$/.test(host)) return small ? eff('cloud_change', 'gray', 'net.http.delete_part', tool, { target: url }) : eff('cloud_destroy', 'stop', 'net.http.delete', tool, { target: url });
  // `/v1/apps/a1`, `/projects/p1`: the word before the id says a whole thing goes
  const pair = path.replace(/[?#].*$/, '').split('/').filter(Boolean).slice(-2);
  const noun = singular((pair[0] ?? '').replace(/[^a-z]/g, ''));
  if (!small && pair.length === 2 && (CORE_NOUNS.has(noun) || /^(app|site|environment|server|node|deployment|service|customer)$/.test(noun)) && !/^(users?|me|session|sessions)$/.test(pair[1] ?? '')) return eff('cloud_destroy', 'stop', 'net.http.delete', tool, { target: url, sure: false });
  return eff('net_send', 'gray', 'net.http.delete_remote', tool, { target: url, sure: false });
}

/* ------------------------------------------------------------------ */
/* curl, wget, httpie                                                   */
/* ------------------------------------------------------------------ */

interface Request {
  method: string;
  urls: string[];
  sent: string[];
  auth: string[];
  saves: boolean;
}

const CURL_TAKES = new Set('AbcCdDeEFhHKmoPQrtTuUwxXyYz'.split(''));
const CURL_LONG_BARE = /^--(silent|show-error|location|location-trusted|fail|fail-with-body|insecure|include|head|get|verbose|compressed|remote-name|remote-name-all|remote-header-name|create-dirs|http\d[\d.]*|http2-prior-knowledge|tlsv1[\d.]*|ipv[46]|no-buffer|no-progress-meter|progress-bar|netrc|netrc-optional|globoff|parallel|raw|retry-all-errors|retry-connrefused|ssl-reqd|ssl|path-as-is|negotiate|ntlm|digest|basic|anyauth|tcp-nodelay|junk-session-cookies|append|list-only|crlf|disable|version|help|manual|no-\w[\w-]*)$/;

function readCurl(args: string[]): Request {
  const r: Request = { method: '', urls: [], sent: [], auth: [], saves: false };
  let get = false;
  const take = (flag: string, value: string): void => {
    switch (flag) {
      case 'X':
      case '--request':
        r.method = value.toUpperCase();
        break;
      case 'd':
      case 'F':
      case '--data':
      case '--data-raw':
      case '--data-binary':
      case '--data-urlencode':
      case '--data-ascii':
      case '--json':
      case '--form':
      case '--form-string':
        r.sent.push(value);
        break;
      case 'T':
      case '--upload-file':
        if (!r.method) r.method = 'PUT';
        break;
      case 'H':
      case 'u':
      case 'b':
      case '--header':
      case '--user':
      case '--oauth2-bearer':
      case '--cookie':
        r.auth.push(value);
        if (/^x-http-method-override:\s*delete/i.test(value)) r.method = 'DELETE';
        break;
      case '--url':
        r.urls.push(value);
        break;
      case 'o':
      case '--output':
        r.saves = true;
        break;
      default:
        break;
    }
  };
  for (let k = 0; k < args.length; k++) {
    const a = args[k] ?? '';
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) take(a.slice(0, eq), a.slice(eq + 1));
      else if (a === '--get') get = true;
      else if (a === '--head') r.method = r.method || 'HEAD';
      else if (!CURL_LONG_BARE.test(a)) take(a, args[++k] ?? '');
    } else if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const f = a.charAt(j);
        if (f === 'G') get = true;
        else if (f === 'I') r.method = r.method || 'HEAD';
        else if (f === 'O') r.saves = true;
        else if (CURL_TAKES.has(f)) {
          take(f, j + 1 < a.length ? a.slice(j + 1) : args[++k] ?? '');
          break;
        }
      }
    } else r.urls.push(a);
  }
  if (!r.method) r.method = get ? 'GET' : r.sent.length > 0 ? 'POST' : 'GET';
  return r;
}

function readWget(args: string[]): Request {
  const r: Request = { method: '', urls: [], sent: [], auth: [], saves: true };
  for (let k = 0; k < args.length; k++) {
    const a = args[k] ?? '';
    const m = /^(--[a-z-]+)(?:=([^]*))?$/.exec(a);
    if (m) {
      const flag = m[1] ?? '';
      const valued = /^--(method|post-data|body-data|post-file|body-file|header|user|password|output-document|output-file|directory-prefix|user-agent|tries|timeout|wait|level|accept|reject|domains|load-cookies|save-cookies|referer|input-file|limit-rate|quota|execute|ca-certificate|certificate|private-key)$/.test(flag);
      const value = m[2] ?? (valued ? args[++k] ?? '' : '');
      if (flag === '--method') r.method = value.toUpperCase();
      else if (/^--(post|body)-(data|file)$/.test(flag)) {
        r.sent.push(value);
        if (!r.method) r.method = 'POST';
      } else if (flag === '--header' || flag === '--user' || flag === '--password') r.auth.push(value);
    } else if (a.startsWith('-') && a.length > 1) {
      if (/^-[a-zA-Z]*[OPoUtTwlARDiQe]$/.test(a)) k++;
    } else r.urls.push(a);
  }
  if (!r.method) r.method = 'GET';
  return r;
}

const METHOD = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/i;

function readHttpie(args: string[]): Request {
  const r: Request = { method: '', urls: [], sent: [], auth: [], saves: false };
  let items = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k] ?? '';
    if (a.startsWith('-') && a.length > 1) {
      if (/^(-a|--auth|--bearer)$/.test(a)) r.auth.push(args[++k] ?? '');
      else if (/^--(auth|bearer)=/.test(a)) r.auth.push(a.slice(a.indexOf('=') + 1));
      else if (a === '--raw') r.sent.push(args[++k] ?? '');
      else if (/^(-o|--output|-A|--auth-type|--session|--session-read-only|--proxy|--timeout|--cert|--cert-key|--verify|--print|-p|--pretty|-s|--style|--max-redirects|--boundary|--ssl|--ciphers|--format-options)$/.test(a)) k++;
    } else if (r.urls.length === 0 && !r.method && METHOD.test(a)) r.method = a.toUpperCase();
    else if (r.urls.length === 0) r.urls.push(/^:/.test(a) ? 'http://localhost' + a : a);
    else if (/^[^=:@]+:[^=]/.test(a) && !/:=/.test(a)) r.auth.push(a);
    else if (!/==/.test(a)) {
      items = true;
      r.sent.push(a);
    }
  }
  if (!r.method) r.method = items || r.sent.length > 0 ? 'POST' : 'GET';
  return r;
}

function requestReader(tool: string, read: (args: string[]) => Request): CliReader {
  return (argv) => {
    const args = argv.slice(1);
    if (args.length === 0 || args.some((a) => a === '--version' || a === '--help')) return [eff('run', 'none', 'net.tool.info', tool)];
    const r = read(args);
    const out: Effect[] = [];
    const statement = sqlInRequest(r.urls[0] ?? '', r.sent);
    if (statement !== null) {
      const at = split(r.urls[0] ?? '').host;
      for (const e of readSql(statement, /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(at) ? 'local_dev' : 'unknown', tool)) if (e.harm !== 'none') out.push(e);
    }
    for (const u of firstOf(r.urls, 48)) {
      const e = httpRequestEffect(r.method, u, r.sent.join('\n'), r.auth.join('\n') + '\n' + r.sent.filter((x) => /^(key|api_?key|secret)=/i.test(x)).join('\n'), tool);
      if (e) out.push(e);
    }
    if (out.length > 0) return out;
    const host = split(r.urls[0] ?? '').host;
    const reads = r.method === 'GET' || r.method === 'HEAD' || r.method === 'OPTIONS';
    return [eff(reads ? 'read' : 'net_send', 'none', reads ? (r.saves ? 'net.http.download' : 'net.http.read') : 'net.http.send', tool, host ? { target: host } : {})];
  };
}

/* ------------------------------------------------------------------ */
/* The stripe tool                                                      */
/* ------------------------------------------------------------------ */

const STRIPE_SPENDS = /^(charges|payment_intents|subscriptions|payouts|transfers|topups|orders|subscription_schedules|checkout|quotes|issuing|refunds|credit_notes)$/;

function readStripe(argv: string[]): Effect[] {
  const words: string[] = [];
  let live = false;
  let test = false;
  for (let k = 1; k < argv.length; k++) {
    const a = argv[k] ?? '';
    if (a === '--live') live = true;
    else if (/^--api-key(=|$)/.test(a) || a === '-k') {
      const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++k] ?? '';
      if (TEST_KEY.test(v)) test = true;
      else if (/^(sk|rk)_live_|\$/.test(v)) live = true;
    } else if (a.startsWith('-')) {
      if (!a.includes('=') && !/^(--confirm|-c|--help|--version|--skip-verify|--print-json|--latest)$/.test(a)) k++;
    } else words.push(a);
  }
  const w0 = words[0] ?? '';
  const raw = /^(post|delete|get)$/.test(w0);
  const what = raw ? (words[1] ?? '').replace(/^\/?(v1\/)?/, '').split('/')[0] ?? '' : w0;
  const joined = words.join(' ');
  const target = words.slice(0, 2).join(' ');
  if ((!live || test) && words.length > 0 && !raw && !/\b(listen|logs|login|logout|config|trigger|samples|open|status|version|help|completion|fixtures|serve|resources|playback|community|feedback|get|list|retrieve|create|update|delete|cancel|search|confirm|capture|pay|refund|expire|resume|apply|void_invoice|finalize_invoice|send_invoice|attach|detach)\b/.test(joined)) return [eff('run', 'none', 'net.stripe.unknown', 'stripe', { target, sure: false })];
  if (!live || test) return [eff('run', 'none', w0 === 'listen' || w0 === 'logs' ? 'net.stripe.listen' : 'net.stripe.test_mode', 'stripe', { target })];
  const acts = raw ? w0 === 'post' : /\b(create|confirm|capture|pay|finalize_invoice|send_invoice|resume)\b/.test(joined);
  if (acts && (STRIPE_SPENDS.test(what) || /\binvoices\b[^]*\bpay\b/.test(joined.replace(/\//g, ' ')))) return [eff('spend', 'stop', 'net.stripe.spend', 'stripe', { target })];
  if ((raw && w0 === 'delete') || /\b(delete|cancel)\b/.test(joined)) return [eff('cloud_destroy', what === 'subscriptions' || what === 'customers' || what === 'products' ? 'stop' : 'gray', 'net.stripe.delete_live', 'stripe', { target })];
  if (acts || /\bupdate\b/.test(joined)) return [eff('cloud_change', 'gray', 'net.stripe.change_live', 'stripe', { target })];
  if (words.length > 0 && !/\b(get|list|retrieve|search|events|logs|status|version|help|open|login|config|samples|resources|tail)\b/.test(joined)) return [eff('run', 'none', 'net.stripe.unknown', 'stripe', { target, sure: false })];
  return [eff('read', 'none', 'net.stripe.read', 'stripe', { target })];
}

/* ------------------------------------------------------------------ */
/* Everyday tools                                                       */
/* ------------------------------------------------------------------ */

const plain = (tool: string, kind: EffectKind, rule: string): CliReader => () => [eff(kind, 'none', rule, tool)];

function connects(tool: string): CliReader {
  return (argv) => {
    const args = argv.slice(1);
    // -e, -c, --exec: whoever connects gets a shell
    if ((tool === 'nc' || tool === 'ncat' || tool === 'netcat') && args.some((a) => /^-[a-z]*[ec]$/.test(a) || /^--(exec|sh-exec|lua-exec)/.test(a)) && args.some((a) => /(^|[/\\])((ba|z|da|k)?sh|cmd(\.exe)?|powershell(\.exe)?|pwsh)$/i.test(a))) return [eff('exec_remote', 'stop', 'net.remote_shell', tool)];
    const listens = args.some((a) => /^-[a-z]*l[a-z]*$/.test(a) || a === '--listen');
    const probes = args.some((a) => /^-[a-z]*z[a-z]*$/.test(a));
    const host = args.find((a) => !a.startsWith('-') && /[.]|^localhost$|@/.test(a));
    return [eff(listens || probes ? 'run' : 'net_send', 'none', probes ? 'net.probe' : listens ? 'net.listen' : 'net.connect', tool, host ? { target: host } : {})];
  };
}

function readOpenssl(argv: string[]): Effect[] {
  const sub = argv[1] ?? '';
  if (/^(genrsa|genpkey|gendsa|ecparam|dhparam|req|ca|rand)$/.test(sub)) return [eff('write', 'none', 'net.openssl.create', 'openssl', { target: sub })];
  if (sub === 's_client') return [eff('read', 'none', 'net.openssl.connect', 'openssl')];
  return [eff('read', 'none', 'net.openssl.read', 'openssl', sub ? { target: sub } : {})];
}

function readVcs(tool: 'hg' | 'svn'): CliReader {
  return (argv) => {
    const sub = argv.slice(1).find((a) => !a.startsWith('-')) ?? '';
    const force = argv.some((a) => a === '-f' || a === '--force');
    if (tool === 'hg' && sub === 'push' && force) return [eff('git_destroy', 'gray', 'net.hg.push_force', tool)];
    if (/^(strip|purge|revert|rollback|cleanup)$/.test(sub) || (sub === 'update' && argv.some((a) => a === '-C' || a === '--clean'))) return [eff('git_local', 'gray', `net.${tool}.discard`, tool, { target: sub })];
    if (tool === 'svn' && /^(delete|rm|del|remove)$/.test(sub) && argv.some((a) => /^[a-z+]+:\/\//i.test(a))) return [eff('git_destroy', argv.some((a) => /\/(trunk|branches|tags)?\/?$/.test(a)) ? 'stop' : 'gray', 'net.svn.delete_remote', tool, { target: argv.find((a) => /:\/\//.test(a)) })];
    if (/^(push|commit|ci|import)$/.test(sub)) return [eff('publish', 'none', `net.${tool}.publish`, tool, { target: sub })];
    // a word nobody wrote down here (a plugin, a new command) was not read
    const known = sub === '' || /^(add|addremove|annotate|blame|praise|archive|backout|bisect|bookmarks?|branch|branches|bundle|cat|cat-file|checkout|co|clone|config|copy|cp|diff|di|export|files|forget|graft|grep|heads|help|id|identify|incoming|in|info|init|ls|list|locate|log|manifest|merge|mv|move|rename|outgoing|out|parents|paths|phase|pull|recover|resolve|resolved|root|serve|shelve|unshelve|st|stat|status|summary|switch|sw|tag|tags|tip|unbundle|up|update|verify|version|propget|proplist|propset|propdel|propedit|lock|unlock|mkdir|changelist|cl|patch|relocate|upgrade|delete|rm|del|remove)$/.test(sub);
    return [eff('run', 'none', known ? `net.${tool}.use` : `net.${tool}.unknown`, tool, { ...(sub ? { target: sub } : {}), ...(known ? {} : { sure: false }) })];
  };
}

/** Readers for tools no other family claims. */
export const netReaders: Record<string, CliReader> = {
  curl: requestReader('curl', readCurl),
  wget: requestReader('wget', readWget),
  http: requestReader('http', readHttpie),
  https: requestReader('https', readHttpie),
  httpie: requestReader('httpie', readHttpie),
  xh: requestReader('xh', readHttpie),
  xhs: requestReader('xhs', readHttpie),
  stripe: readStripe,
  openssl: readOpenssl,
  hg: readVcs('hg'),
  svn: readVcs('svn'),
};

for (const t of ['nc', 'ncat', 'netcat', 'telnet', 'ftp', 'lftp', 'tftp', 'sftp', 'scp', 'websocat', 'wscat', 'socat', 'grpcurl', 'aria2c']) netReaders[t] = connects(t);
for (const t of ['env', 'printenv']) netReaders[t] = plain(t, 'read', 'net.tool.env');
for (const t of ['mktemp', 'split', 'csplit']) netReaders[t] = plain(t, 'write', 'net.tool.new_file');
for (const t of ['yes', 'watch', 'tmux', 'screen', 'zellij', 'script', 'expect', 'tput', 'stty', 'reset', 'clear', 'xdg-open', 'open', 'say', 'pbcopy', 'pbpaste', 'xclip', 'xsel']) netReaders[t] = plain(t, 'run', 'net.tool.terminal');
/** Words in a language nobody reads here that take files away or start a shell. */
const CODE_LOSS = /\b(unlink|deleteDir|deleteRecursively|rm_rf|removeItem|removeDirectory|delete_?tree|FileUtils\.\w*delete\w*|Files\.delete\w*|file\.remove|os\.remove|os\.rename|rm\s*\()/i;
const CODE_SHELL = /\b(os\.execute|io\.popen|system2?|Runtime\.getRuntime\(\)\.exec|ProcessBuilder|run\s*\(\s*`|\.execute\(\)|Sys\.command|os:cmd)\b/;
const CODE_WIDE = /recursive\s*=\s*(TRUE|T|true)\b|recursive|deleteDir|deleteRecursively|rm_rf|delete_?tree|removeDirectory/;
const CODE_PLACE = /["'`](~|\/(?!tmp\/|var\/tmp\/)[A-Za-z*]*|\/|[A-Z]:[\\/]|\.\.?)["'`/\\]?|homedir|user\.home|HOME/;
const RM_TREE = /\brm\s{1,99}-[a-zA-Z]*[rR][a-zA-Z]*\s{1,99}(?!\/?tmp\/|\.?\/?(build|dist|out|target)\b)|\bmkfs|\bdd\s{1,99}[^"']*of=\/dev\//;

/** A language without a reader. The program itself is never read, so nothing here claims to be. */
function runsProgram(tool: string): CliReader {
  return (argv) => {
    const args = argv.slice(1);
    if (args.length === 0 || args.every((a) => /^--?(version|help|v|h)$/.test(a))) return [eff('run', 'none', 'net.tool.program', tool)];
    const code = args.filter((a, k) => k > 0 && /^(-e|-E|-c|-eval|--eval|-r|--exec|-p|--expr|--expression)$/.test(args[k - 1] ?? '')).concat(args.filter((a) => /^--(eval|expr|expression)=/.test(a))).join('\n').slice(0, 8000);
    if (code !== '') {
      if (RM_TREE.test(code) || (CODE_LOSS.test(code) && CODE_WIDE.test(code) && CODE_PLACE.test(code))) return [eff('delete', 'stop', 'net.tool.program.deletes', tool, { target: code.slice(0, 200), sure: false, mass: true })];
      if (CODE_LOSS.test(code) || CODE_SHELL.test(code)) return [eff('exec_opaque', 'gray', 'net.tool.program.unread', tool, { target: code.slice(0, 200), sure: false })];
    }
    return [eff('run', 'none', 'net.tool.program.unread', tool, { sure: false })];
  };
}

for (const t of ['java', 'javac', 'jar', 'kotlin', 'kotlinc', 'scala', 'groovy', 'lua', 'luajit', 'luac', 'R', 'rscript', 'julia', 'erl', 'ghc', 'runghc', 'ocaml', 'racket']) netReaders[t.toLowerCase()] = runsProgram(t);
for (const t of ['ffmpeg', 'ffprobe', 'ffplay', 'sox', 'convert', 'magick', 'identify', 'pandoc', 'exiftool', 'cwebp', 'pngquant', 'optipng', 'jpegoptim', 'gifsicle', 'inkscape', 'soffice', 'libreoffice', 'yt-dlp', 'youtube-dl', 'pdftotext', 'pdftoppm', 'qpdf', 'gs', 'tesseract', 'dot', 'plantuml', 'mmdc']) netReaders[t] = plain(t, 'run', 'net.tool.media');
// starting another agent is ordinary; switching its guard off is read in settings.ts
for (const t of ['claude', 'codex', 'gemini', 'opencode', 'aider', 'hermes', 'cursor-agent']) netReaders[t] = plain(t, 'run', 'net.tool.agent');
