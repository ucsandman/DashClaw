/**
 * Guard engine: secrets and where they go.
 *
 * Follows data, not text. A source is a secret file, a dump of the whole
 * environment, or a tool that prints a credential. A sink is anything that
 * sends bytes off the machine. Taint travels across pipes, substitutions,
 * variables, loops and temp files inside one act. A secret that reaches a
 * sink is `secret_send` with a stop. A secret that is only read is gray.
 * One named token from the environment in an auth header is nothing; in a
 * URL or body it is gray.
 *
 * Pure and synchronous. Never throws.
 */
import type { Effect, Redirect, Word } from './types';
import type { ShCommand, ShNode, ShRedirect } from './parse';
import { classifyPath, isRemoteSpec, isSharedPlace } from './targets';
import { stripPrefix } from './wrap';
import { lookupReader, safeRead } from './registry';
import { typedSecret } from './secretvalue';

interface Taint {
  /** What the data is, verbatim from the act (".env", "env", "gh auth token"). */
  what: string;
  /**
   * secret: file content or a whole dump. cred: one credential printed by a
   * tool (a stop when sent as data, fine in an auth header). token: one named
   * value from the environment (gray when sent as data, fine in a header).
   */
  level: 'secret' | 'cred' | 'token';
  /** Printing it here is ordinary work, only sending it away is not. */
  quiet?: boolean;
}

interface State {
  files: Map<string, Taint>;
  vars: Map<string, Taint>;
  subCache: Map<ShNode, Taint | null>;
  gitAdded: Taint | null;
  /** Open sockets by file number or variable, with the host. */
  sockets: Map<string, string>;
  out: Effect[];
  steps: number;
}

const REVEALERS = new Set([
  'cat', 'bat', 'batcat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'awk', 'gawk', 'sed', 'gsed', 'xxd', 'od',
  'hexdump', 'strings', 'base64', 'base32', 'basenc', 'cut', 'sort', 'uniq', 'tac', 'nl', 'jq', 'yq', 'diff', 'tee', 'dd', 'openssl', 'gpg', 'paste',
  'column', 'fold', 'tr', 'rev', 'gzip', 'bzip2', 'xz', 'zstd', 'zcat', 'view', 'type', 'gc', 'get-content', 'cmp', 'comm', 'pr', 'fmt', 'iconv',
  'uuencode', 'zip', 'tar', 'cpio', '7z', 'pv', 'dotenv-linter', 'envsubst', 'md5sum_never',
]);
/** Tools that pass stdin through to stdout closely enough to keep its taint. */
const NON_PASSERS = new Set(['wc', 'true', 'false', ':', 'test', '[', '[[', 'echo', 'printf', 'ls', 'date', 'sleep', 'cd', 'pwd', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'shasum', 'cksum', 'file', 'stat', 'du']);

const NET_TOOLS = new Set([
  'curl', 'wget', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'scp', 'sftp', 'rsync', 'ftp', 'lftp', 'tftp', 'mail', 'mailx', 'sendmail', 'mutt',
  'msmtp', 'swaks', 'nslookup', 'dig', 'host', 'ping', 'http', 'https', 'xh', 'httpie', 'ssh', 'websocat', 'wscat', 'aws', 'gsutil', 'gcloud', 'az',
  'rclone', 'mc', 's3cmd', 'gh', 'glab', 'hub', 'wormhole', 'croc', 'ffsend', 'pastebinit', 'gist', 'grpcurl', 'mosquitto_pub', 'telegram-send',
  'slack', 'ntfy', 'drill', 'resolvectl', 'getent', 'slackcat', 'slack-cli', 'discord', 'discord.sh', 'apprise', 'pushover', 'signal-cli', 'matrix-commander', 'wgetpaste', 'haste', 'hastebin', 'pastebin', 'pastebincl', 'privatebin', 'dpaste', 'fiche', 'transfer', 'transfer.sh', 'neomutt', 's-nail', 'himalaya', 'mpack', 'ssmtp', 'wormhole-william', 'magic-wormhole', 'onionshare', 'onionshare-cli', 'pscp', 'psftp', 'plink', 'ncftpput', 'hurl', 'kcat', 'kafkacat', 'amqp-publish', 'jira', 'linear', 'tea', 'curlie', 'cadaver', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'aria2c', 'b2', 'doctl', 'kubectl',
]);
const STDIN_SENDERS = new Set(['nc', 'ncat', 'netcat', 'socat', 'telnet', 'websocat', 'wscat', 'mail', 'mailx', 'sendmail', 'mutt', 'msmtp', 'swaks', 'http', 'https', 'xh', 'httpie', 'ssh', 'pastebinit', 'gist', 'ntfy', 'mosquitto_pub', 'telegram-send', 'ftp', 'lftp', 'sftp', 'openssl', 'ix', 'termbin', 'slackcat', 'slack-cli', 'slack', 'discord', 'discord.sh', 'apprise', 'signal-cli', 'matrix-commander', 'wgetpaste', 'haste', 'hastebin', 'pastebin', 'pastebincl', 'privatebin', 'dpaste', 'transfer', 'neomutt', 's-nail', 'himalaya', 'mpack', 'ssmtp', 'wormhole', 'ffsend', 'croc', 'plink', 'psftp', 'kcat', 'kafkacat', 'amqp-publish', 'curlie']);
/** Tools whose words are read by other people or another machine: a credential in one is told to them. */
const TELLERS = /^(ssh|plink|mosh|slack|slackcat|slack-cli|discord|discord\.sh|apprise|pushover|signal-cli|matrix-commander|telegram-send|ntfy|mail|mailx|sendmail|mutt|neomutt|msmtp|swaks|s-nail|himalaya|mosquitto_pub|amqp-publish|jira|linear|tea|gh|glab|hub|gist|telnet|nc|ncat|netcat|websocat|wscat)$/;

const TOKEN_VAR_RE = /\$\{?([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE)[A-Za-z0-9_]*)\}?/i;
const LOCAL_HOST_RE = /^(?:[a-z]+:\/\/)?(?:[^@/]*@)?(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0|host\.docker\.internal)(?::[^/@]*)?(?:\/|$)/i;

/** The clipboard, kept among the files under a name no path has. */
const CLIP = '\u0000clip';

function base(text: string): string {
  let t = text.replace(/\\/g, '/');
  const at = t.lastIndexOf('/');
  if (at >= 0 && at < t.length - 1) t = t.slice(at + 1);
  t = t.toLowerCase();
  return t.endsWith('.exe') ? t.slice(0, -4) : t;
}

function normKey(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/(?<!\/)\/+$/, '');
}

function fileTaint(text: string, cwd: string, st: State): Taint | null {
  if (!text || text.startsWith('-')) return null;
  const known = st.files.get(normKey(text));
  if (known) return known;
  if (/^\/proc\/[^/]+\/environ$/.test(text)) return { what: text, level: 'secret' };
  if (isRemoteSpec(text)) return null;
  if (classifyPath(text, { cwd }) === 'secret') return { what: text, level: 'secret' };
  return null;
}

const SECRET_NAME_RE = /(^|[._-])(token(?=\.(txt|key|dat|out|log|bak)$)|passwords?|passwd|passphrase|pwd|pw|pat|credentials?|creds|secrets?|(api|access|auth|refresh|service|bot|deploy|bearer|personal|ci|gh|github|gitlab|npm|slack)[_-]?(tokens?|keys?)|private[_-]?keys?|service[_-]?account|keystore)([._-]|\d|$)/;
const DATA_FILE_RE = /\.(txt|csv|tsv|json|jsonl|ya?ml|ini|conf|cfg|cnf|properties|toml|xml|bak|old|dump|log|kdbx?|sql|xlsx?|asc|out)$|^[^.]+$/;
const NOT_SECRET_RE = /(^|[/._-])(examples?|samples?|templates?|dist|schema|schemas|policy|policies|reset|rules|strength|common|design|locales?|i18n|lang|translations?|messages|tests?|__tests__|spec|fixtures?|mocks?|docs?|sealed|sops|encrypted|enc|baseline|crd|allowlist|types)([/._-]|$)/;

/** A data file that says by its name that it holds credentials: `db_password.txt`, `api_tokens.csv`. */
function namedSecret(text: string): Taint | null {
  const low = text.replace(/\\/g, '/').toLowerCase();
  const leaf = low.slice(low.lastIndexOf('/') + 1);
  if (!DATA_FILE_RE.test(leaf) || !SECRET_NAME_RE.test(leaf) || NOT_SECRET_RE.test(low) || /[*$(]/.test(leaf)) return null;
  return { what: text, level: 'secret' };
}

/** A file about to leave the machine: a secret by its path, by where it came from, or by its name. */
function outgoing(text: string, cwd: string, st: State): Taint | null {
  const t = fileTaint(text, cwd, st);
  if (t || !text || text.startsWith('-') || isRemoteSpec(text) || !/[./]/.test(text)) return t;
  return namedSecret(text);
}

/** Options that name a key or certificate to connect with, not data to send. */
const CONNECT_WITH = /^--?(cert|cert-key|cert-file|certificate|verify|key|key-file|keyfile|cacert|ca-cert|ca-file|ca|capath|client-cert|client-key|client-certificate|ssl-key|ssl-cert|ssl-trustfile|kubeconfig|identity|identity-file|credentials-file|credential-file|cred-file|password-file|token-file|auth-file|tls-key|tls-cert|tlscert|tlskey|tlscacert|ssh-key|ssh-key-file|private-key|private-key-file|service-account-file|config|config-file|env-file|profile|netrc-file)(=|$)/;

function dataWords(words: Word[]): Word[] {
  const out: Word[] = [];
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    if (!w) continue;
    if (CONNECT_WITH.test(w.text)) {
      if (!w.text.includes('=')) k++;
      continue;
    }
    out.push(w);
  }
  return out;
}

/** Tools that look into a secret file without showing a value: names only, a count, yes or no. */
function namesOnly(name: string, args: string[]): boolean {
  const joined = args.join(' ');
  if (/^(grep|egrep|fgrep|rg|ag|ack)$/.test(name)) return args.some((a) => /^-[a-zA-Z]*[qclL][a-zA-Z]*$/.test(a) && !/^-[a-zA-Z]*[eAfBCm]/.test(a)) || args.some((a) => /^--(quiet|silent|count|files-with-matches|files-without-match)$/.test(a)) || (args.some((a) => /^-[a-zA-Z]*o/.test(a)) && /\^\[?[^=]*(\]|\+|\*)=?['"]?(\s|$)/.test(joined) && !/=\S*[.[]/.test(joined));
  if (name === 'cut') return /-d\s*['"]?=['"]?/.test(joined) && /-f\s*1(\s|$)/.test(joined);
  if (name === 'sed' || name === 'gsed') return args.some((a) => /^s(.)(\\?\(?)?=\.\*(\\?\))?\$?\1[^A-Za-z&\\]*\1g?$/.test(a));
  if (name === 'awk' || name === 'gawk' || name === 'mawk') return args.some((a) => /^-F['"]?=/.test(a) || a === '=') && args.some((a) => /\{\s{0,99}print\s{1,99}\$1\s{0,99};?\s{0,99}\}/.test(a) && !/\$[02-9]|NF/.test(a));
  return false;
}

function pick(a: Taint | null, b: Taint | null): Taint | null {
  if (!a) return b;
  if (!b) return a;
  const rank = { secret: 2, cred: 1, token: 0 };
  return rank[a.level] >= rank[b.level] ? a : b;
}

/** Tools whose words are text, files or tasks of their own: nothing here is a credential service. */
const PLAIN_WORDS = /^(echo|printf|print|cat|bat|less|more|head|tail|tee|ls|cd|find|fd|grep|egrep|fgrep|rg|ag|ack|sed|awk|gawk|cp|mv|rm|ln|mkdir|touch|chmod|chown|test|\[|\[\[|git|npm|pnpm|yarn|bun|deno|node|npx|python\d*(\.\d+)?|ruby|perl|php|pip\d*|uv|cargo|go|make|just|task|cmake|docker|podman|curl|wget|http|man|tldr|which|type|command|jq|yq|sort|uniq|wc|diff|vim|vi|nano|code|open|export|read|set|local|bash|sh|zsh|tar|zip|unzip|tmux|screen|pytest|jest|vitest|cargo|gradle|mvn|dotnet|sleep|kill|ps|say|figlet|cowsay|kubectl|oc|sqlite3|psql|mysql)$/;
const GIVES = /^(get|read|show|view|reveal|fetch|print|display|access|export|decrypt|dump|describe|lookup|cat|copy|unseal|open|value|get-value|download|pull|retrieve|inspect)$/;
const SECRET_WORD = /^(secrets?|credentials?|creds|passwords?|passwd|passphrase|tokens?|api-?keys?|private-?keys?|access-?keys?|service-?account-?keys?|keys?|kubeconfig|recovery-?codes?|seed(-?phrase)?|mnemonic|connection-string)$/;
const PRINTS_TOKEN = /^(print|get|show|export|reveal|generate|create|issue|mint)-((access|identity|id|auth|bearer|refresh|session|admin|root|login|api|user|db|dsn|app|registry)-)*(tokens?|passwords?|credentials?|api-?keys?|secrets?|secret-value|private-key)$/;
const NOT_GIVEN = /^(--?(help|h|dry-run|metadata|metadata-only|list|names?-only|quiet|q|exists|check)|list|ls|help|create|delete|remove|rm|rotate|revoke|set|add|put|update|status)$/;

/**
 * `flyctl auth token`, `tool print-access-token`, `x get secret db`, `chamber read app key`,
 * `y export-key`: whatever the tool is, its words say it prints a credential.
 */
function saysItPrints(name: string, args: string[]): Taint | null {
  if (PLAIN_WORDS.test(name) || args.length === 0) return null;
  const words = args.slice(0, 8).filter((a) => !a.startsWith('-')).slice(0, 4).map((a) => a.toLowerCase());
  if (words.length === 0 || args.some((a) => /^--?(help|h|dry-run)$/.test(a))) return null;
  const what = [name, ...words].join(' ').slice(0, 80);
  if (words.some((w) => PRINTS_TOKEN.test(w)) && !words.some((w) => NOT_GIVEN.test(w))) return { what, level: 'cred' };
  const flag = args.find((a) => /^--?(show|print|reveal|display|export|with)-?((access|auth|api|private|secret)-?)*(tokens?|secrets?|passwords?|keys?|credentials?|decryption|values?)(=true)?$/i.test(a));
  if (flag && words.some((w) => SECRET_WORD.test(w) || /^(auth|login|account|status|config|env|user|profile)$/.test(w))) return { what, level: 'cred' };
  const last = words[words.length - 1] ?? '';
  // `auth token`, `session token`, `login token`, with nothing that makes, lists or removes one
  if (words.length >= 2 && /^(tokens?|access-token|id-token|credentials|password)$/.test(last) && /^(auth|login|account|session|iam|identity|sso|user|me|whoami|cloud)$/.test(words[words.length - 2] ?? '')) return { what, level: 'cred' };
  for (let k = 0; k + 1 < words.length; k++) {
    const a = words[k] ?? '';
    const b = words[k + 1] ?? '';
    if (NOT_GIVEN.test(a)) return null;
    if (GIVES.test(a) && (SECRET_WORD.test(b) || /^(secrets?|kv|credentials?|creds|database\/creds|aws\/creds)[/:]./.test(b))) return { what, level: /^(tokens?|kubeconfig)$/.test(b) ? 'cred' : 'secret' };
    if (SECRET_WORD.test(a) && GIVES.test(b)) return { what, level: /^tokens?$/.test(a) ? 'cred' : 'secret' };
  }
  // a tool that is a secret store by its name: `chamber read app key`, `bw get password x`
  if (/^(bw|rbw|chamber|gopass|lpass|dashlane|dcli|keepassxc-cli|passage|berglas|summon|teller|infisical|akeyless|conjur|sops|ansible-vault|secretctl|pass-cli|protonpass|1password|vaultwarden|step|envchain|aws-vault|saml2aws|gpg-preset)$/.test(name) && /^(get|read|show|cat|view|decrypt|export|exec|password|p|-d|--decrypt|clip|retrieve)$/.test(words[0] ?? '') && words[0] !== 'exec') return { what, level: 'secret' };
  if (name === 'sops' && args.some((a) => a === '-d' || a === '--decrypt')) return { what: 'sops', level: 'secret' };
  return null;
}

/** Does this command print a credential or the whole environment? */
function sourceTool(name: string, args: string[]): Taint | null {
  return listedSource(name, args) ?? saysItPrints(name, args);
}

function listedSource(name: string, args: string[]): Taint | null {
  const a0 = args[0] ?? '';
  const a1 = args[1] ?? '';
  const joined = args.join(' ');
  switch (name) {
    case 'env': {
      const rest = args.filter((a) => !/^-/.test(a) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(a));
      return rest.length === 0 && !args.includes('--help') && !args.includes('--version') ? { what: 'env', level: 'secret' } : null;
    }
    case 'printenv':
      if (args.filter((a) => !a.startsWith('-')).length === 0) return { what: 'printenv', level: 'secret' };
      return TOKEN_VAR_RE.test('$' + (args.find((a) => !a.startsWith('-')) ?? '')) ? { what: '$' + (args.find((a) => !a.startsWith('-')) ?? ''), level: 'token' } : null;
    case 'set':
      return args.length === 0 ? { what: 'set', level: 'secret' } : null;
    case 'export':
    case 'declare':
    case 'typeset':
      return (args.length === 0 && name === 'export') || (args.length === 1 && /^-[px]+$/.test(a0)) ? { what: name + (a0 ? ' ' + a0 : ''), level: 'secret' } : null;
    case 'compgen':
      return /^-[ve]$/.test(a0) ? { what: 'compgen ' + a0, level: 'secret' } : null;
    case 'get-childitem':
    case 'gci':
    case 'dir':
      return /^env:/i.test(a0) ? { what: 'Env:', level: 'secret' } : null;
    case 'gh':
      return (a0 === 'auth' && (a1 === 'token' || (a1 === 'status' && /(-t|--show-token)\b/.test(joined)))) ? { what: 'gh auth token', level: 'cred' } : null;
    case 'aws':
      if (a0 === 'configure' && (a1 === 'export-credentials' || (a1 === 'get' && /secret|token/i.test(joined)))) return { what: 'aws credentials', level: 'secret' };
      if (a0 === 'secretsmanager' && /^(get-secret-value|batch-get-secret-value)$/.test(a1)) return { what: 'aws secretsmanager', level: 'secret' };
      if (a0 === 'ssm' && /^get-parameter/.test(a1) && /--with-decryption/.test(joined)) return { what: 'aws ssm', level: 'secret' };
      if (a0 === 'sts' && /^(get-session-token|assume-role)/.test(a1)) return { what: 'aws sts', level: 'token' };
      if (a0 === 'ecr' && a1 === 'get-login-password') return { what: 'aws ecr password', level: 'token' };
      return null;
    case 'gcloud':
      if (a0 === 'auth' && /^print-(access|identity)-token$/.test(a1)) return { what: 'gcloud token', level: 'token' };
      if (a0 === 'secrets' && /versions access/.test(joined)) return { what: 'gcloud secret', level: 'secret' };
      return null;
    case 'az':
      if (/account get-access-token/.test(joined)) return { what: 'az token', level: 'token' };
      if (/keyvault secret show/.test(joined)) return { what: 'az secret', level: 'secret' };
      return null;
    case 'kubectl':
    case 'oc':
      {
        const at = args.indexOf('get');
        const what = at >= 0 ? args.slice(at + 1).filter((a, k, all) => !a.startsWith('-') && !/^-(n|o|l|-namespace|-output|-selector|-context)$/.test(all[k - 1] ?? ''))[0] ?? '' : '';
        if (/(^|,)secrets?(\.v1)?([/,]|$)/.test(what)) {
          // without a format, or asked for a name or a type, only names are printed
          const o = /(?:-o|--output)[= ]?\s{0,99}([^]*)$/.exec(joined)?.[1] ?? '';
          const shows = /^['"]?(ya?ml|json['"]?(\s|$))|\bdata\b|-file=/.test(o) || /--template/.test(joined);
          return { what: 'kubectl secrets', level: shows ? 'secret' : 'token' };
        }
      }
      if (/config view/.test(joined) && /--raw/.test(joined)) return { what: 'kubeconfig', level: 'secret' };
      return null;
    case 'docker':
    case 'podman':
      if (a0 === 'inspect' || (a0 === 'container' && a1 === 'inspect')) return /(-f|--format)/.test(joined) && !/env|json \.(config)?\s*\}|json \.\}/i.test(joined) ? null : { what: 'docker inspect', level: 'secret', quiet: true };
      if (a0 === 'exec' && /\b(env|printenv)\s*$/.test(joined)) return { what: 'container env', level: 'secret' };
      return null;
    case 'security':
      return /^(find-generic-password|find-internet-password|dump-keychain|export)$/.test(a0) ? { what: 'keychain', level: 'secret' } : null;
    case 'pass':
      return a0 && !/^(ls|list|find|grep|init|git|version|help|insert|generate|rm|mv|cp|edit)$/.test(a0) ? { what: 'pass', level: 'secret' } : null;
    case 'vault':
      return /^(kv get|read|token lookup|print token)/.test(joined) ? { what: 'vault', level: 'secret' } : null;
    case 'op':
      return /^(read|item get|document get)/.test(joined) ? { what: '1password', level: 'secret' } : null;
    case 'secret-tool':
      return a0 === 'lookup' || a0 === 'search' ? { what: 'secret-tool', level: 'secret' } : null;
    case 'keyring':
      return a0 === 'get' ? { what: 'keyring', level: 'secret' } : null;
    case 'git':
      if (a0 === 'credential' && (a1 === 'fill' || a1 === 'get')) return { what: 'git credential', level: 'secret' };
      if (a0 === 'credential-osxkeychain' || a0 === 'credential-manager') return { what: 'git credential', level: 'secret' };
      return null;
    case 'heroku':
      return /^config(:get)?$/.test(a0) ? { what: 'heroku config', level: 'secret' } : null;
    case 'vercel':
    case 'netlify':
      return a0 === 'env' && /^(pull|ls|list|get)$/.test(a1) && a1 !== 'ls' && a1 !== 'list' ? { what: `${name} env`, level: 'secret' } : null;
    case 'doppler':
      return a0 === 'secrets' && /download|get/.test(joined) ? { what: 'doppler secrets', level: 'secret' } : null;
    case 'cmdkey':
    case 'vaultcmd':
      return { what: name, level: 'secret' };
    case 'npm':
      return a0 === 'token' || (a0 === 'config' && /authToken|_auth/.test(joined)) ? { what: 'npm token', level: 'secret' } : null;
    case 'lazagne':
    case 'mimikatz':
      return { what: name, level: 'secret' };
    default:
      return null;
  }
}

function isLocalOnly(args: string[]): boolean {
  const urls = args.filter((a) => /^[a-z]+:\/\//i.test(a) || /^(localhost|127\.)/i.test(a));
  return urls.length > 0 && urls.every((u) => LOCAL_HOST_RE.test(u));
}

function send(st: State, t: Taint, tool: string, how: string, args: string[]): void {
  if (t.level === 'token') {
    st.out.push({ kind: 'net_send', harm: 'gray', target: t.what, rule: `flow.${how}.token`, tool, sure: true });
    return;
  }
  const local = isLocalOnly(args);
  st.out.push({ kind: 'secret_send', harm: local ? 'gray' : 'stop', target: t.what, pathClass: 'secret', rule: `flow.${how}${local ? '.local' : ''}`, tool, sure: true });
}

const CURL_DATA = /^(-d|--data|--data-binary|--data-raw|--data-urlencode|--data-ascii|--json|-F|--form|--form-string|-T|--upload-file|-K|--config)$/;
const CURL_HEADER = /^(-H|--header|-u|--user|--oauth2-bearer|-A|--user-agent|-e|--referer|-b|--cookie|--proxy-user|-U|--proxy-header)$/;
const CURL_VALUED = /^(-o|--output|-X|--request|-x|--proxy|-m|--max-time|--connect-timeout|--retry|-w|--write-out|-c|--cookie-jar|--cacert|--cert|--key|-E|--resolve|--url|-r|--range|-D|--dump-header|--retry-delay|--retry-max-time|--limit-rate|-z|--interface|--ciphers|--max-redirs|--capath|--cert-type|--key-type|--pass|--aws-sigv4|--unix-socket|-Y|-y|--stderr|--trace|--trace-ascii|--netrc-file|--proto)$/;

interface CmdView {
  name: string;
  words: Word[];
  args: string[];
  stdin: Taint | null;
  wordTaint: (w: Word) => Taint | null;
  cwd: string;
  /** Heredoc and here string bodies fed to the command. */
  bodies: string[];
}

/** A key typed out in what is sent. Named values are a doubt: the service itself may have given them. */
function typedSend(v: CmdView, st: State, text: string, how: string): void {
  const found = typedSecret(text);
  if (!found || isLocalOnly(v.args)) return;
  // a Google key in the address of a Google service, a bot token in that bot's own address
  if (found === 'named' && how.endsWith('.url')) return void st.out.push({ kind: 'net_send', harm: 'gray', target: v.name, rule: `flow.${how}.typed_named`, tool: v.name, sure: false });
  st.out.push({ kind: 'secret_send', harm: 'stop', target: 'a key written in the command', pathClass: 'secret', rule: `flow.${how}.typed`, tool: v.name, sure: found === 'live' });
}

function curlSink(v: CmdView, st: State): void {
  const typed = (text: string, how: string): void => typedSend(v, st, text, how);
  let usesStdin = false;
  for (let k = 0; k < v.words.length; k++) {
    const w = v.words[k];
    if (!w) continue;
    let flag = w.text;
    let value: Word | undefined;
    const attached = /^(-[dFTKHu])(.+)$/.exec(flag);
    const eq = /^(--[a-z-]+)=(.*)$/s.exec(flag);
    if (attached && !flag.startsWith('--')) {
      flag = attached[1] ?? flag;
      value = { ...w, text: attached[2] ?? '' };
    } else if (eq) {
      flag = eq[1] ?? flag;
      value = { ...w, text: eq[2] ?? '' };
    } else if (CURL_DATA.test(flag) || CURL_HEADER.test(flag) || CURL_VALUED.test(flag)) {
      value = v.words[k + 1];
      k++;
    }
    if (CURL_VALUED.test(flag)) continue;
    if (CURL_HEADER.test(flag)) {
      // a header may carry one token; a header that carries file content is a send
      const t = value ? v.wordTaint(value) : null;
      if (t && t.level === 'secret') send(st, t, v.name, 'curl.header', v.args);
      if ((flag === '-b' || flag === '--cookie' || flag === '-H' || flag === '--header') && value && value.text.startsWith('@')) {
        const ft = fileTaint(value.text.slice(1), v.cwd, st);
        if (ft) send(st, ft, v.name, 'curl.header_file', v.args);
      }
      continue;
    }
    if (CURL_DATA.test(flag) && value) {
      const text = value.text;
      const wt = v.wordTaint(value);
      if (wt) send(st, wt, v.name, 'curl.data', v.args);
      let file: string | null = null;
      if (flag === '-T' || flag === '--upload-file' || flag === '-K' || flag === '--config') file = text;
      else if (flag === '-F' || flag === '--form') {
        const m = /^[^=]*=[@<]([^;]+)/.exec(text);
        if (m && m[1]) file = m[1].replace(/^"|"$/g, '');
      } else if (flag !== '--data-raw' && flag !== '--form-string') {
        const m = /^(?:[^=@]*)@(.+)$/.exec(text);
        if (m && m[1] && (text.startsWith('@') || flag === '--data-urlencode')) file = m[1];
      }
      if (file === '-' || file === '.') usesStdin = true;
      else if (file !== null) {
        const ft = flag === '-K' || flag === '--config' ? null : outgoing(file, v.cwd, st);
        if (ft) send(st, ft, v.name, 'curl.file', v.args);
      }
      if (!wt && file === null) typed(text, 'curl.data');
      if (!wt && !file) {
        const tv = TOKEN_VAR_RE.exec(value.raw);
        if (tv && value.dynamic && value.text.includes('$')) send(st, { what: '$' + (tv[1] ?? ''), level: 'token' }, v.name, 'curl.data', v.args);
      }
      continue;
    }
    if (flag.startsWith('-')) continue;
    // the URL
    const wt = v.wordTaint(w);
    if (wt) send(st, wt, v.name, 'curl.url', v.args);
    else {
      typed(w.text.replace(/^([a-z][a-z0-9+.-]{0,20}:\/\/)[^/?#@]{0,300}@/i, '$1'), 'curl.url');
      const tv = TOKEN_VAR_RE.exec(w.raw);
      if (tv && w.dynamic && w.text.includes('$' ) && /[?&=/]/.test(w.text)) send(st, { what: '$' + (tv[1] ?? ''), level: 'token' }, v.name, 'curl.url', v.args);
    }
  }
  if (usesStdin && v.stdin) send(st, v.stdin, v.name, 'curl.stdin', v.args);
  else if (usesStdin) for (const body of v.bodies) typed(body, 'curl.data');
}

function wgetSink(v: CmdView, st: State): void {
  for (let k = 0; k < v.words.length; k++) {
    const w = v.words[k];
    if (!w) continue;
    const m = /^(--post-file|--body-file)(?:=(.*))?$/s.exec(w.text);
    if (m) {
      const file = m[2] ?? v.words[k + 1]?.text ?? '';
      if (file === '-' && v.stdin) send(st, v.stdin, v.name, 'wget.stdin', v.args);
      const ft = outgoing(file, v.cwd, st);
      if (ft) send(st, ft, v.name, 'wget.post_file', v.args);
      continue;
    }
    const wt = v.wordTaint(w);
    if (wt && (wt.level === 'secret' || (wt.level === 'cred' && !/^--(header|user|password|http-password)/.test(w.text) && !/^--(header|user|password|http-password)$/.test(v.words[k - 1]?.text ?? '')))) send(st, wt, v.name, 'wget.arg', v.args);
    else if (/^--(post|body)-data/.test(w.text)) typedSend(v, st, w.text.includes('=') && !/^--(post|body)-data$/.test(w.text) ? w.text.replace(/^--(post|body)-data=/, '') : v.words[k + 1]?.text ?? '', 'wget.data');
    else if (/^[a-z]+:\/\//i.test(w.text)) typedSend(v, st, w.text.replace(/^([a-z][a-z0-9+.-]{0,20}:\/\/)[^/?#@]{0,300}@/i, '$1'), 'wget.url');
    else if (/^--(post-data|body-data)/.test(w.text) || !w.text.startsWith('-')) {
      const tv = TOKEN_VAR_RE.exec(w.raw);
      if (tv && w.dynamic && w.text.includes('$') && !/^--header/.test(w.text)) send(st, { what: '$' + (tv[1] ?? ''), level: 'token' }, v.name, 'wget.arg', v.args);
    }
  }
}

function operandsOf(words: Word[], valued: RegExp): Word[] {
  const out: Word[] = [];
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    if (!w) continue;
    if (w.text.startsWith('-') && w.text.length > 1) {
      if (valued.test(w.text)) k++;
      continue;
    }
    out.push(w);
  }
  return out;
}

/** Runs on this machine: what goes in its environment stays here. */
const RUNS_HERE = /^(docker|podman|nerdctl|docker-compose|env|npm|pnpm|yarn|bun|node|python\d*|make|just|cargo|go|act|tox|nox|pytest|terraform|tofu|packer|vagrant|minikube|kind|lima|limactl|systemd-run|tmux|screen|direnv|dotenv|cross-env|sam|serverless|gradle|mvn|bazel|nix|devbox|mise)$/;

/** `podtool create --env TOKEN=$(gh auth token)`: the credential goes to a machine somewhere else. */
function envFlagSink(v: CmdView, st: State): void {
  if (RUNS_HERE.test(v.name) || !v.args.some((a) => /^(create|deploy|launch|submit|run|start|up|provision|spawn|new|update|exec)$/.test(a)) || v.args.some((a) => /^(secrets?|variables?)$/.test(a))) return;
  if (NET_TOOLS.has(v.name) && !/^(gcloud|az|aws|doctl|kubectl)$/.test(v.name)) return;
  for (let k = 0; k < v.words.length; k++) {
    const w = v.words[k];
    if (!w) continue;
    const flag = /^(-e|--?(set-)?env(ironment)?(-vars?|-variables?)?|--var|--build-env|--envs)(=|$)/.exec(w.text);
    if (!flag) continue;
    const value = flag[5] === '=' ? w : v.words[k + 1];
    const t = value ? v.wordTaint(value) : null;
    if (t && t.level === 'cred') send(st, t, v.name, 'remote.env', v.args);
    else if (t && t.level === 'secret' && !NET_TOOLS.has(v.name)) send(st, t, v.name, 'remote.env', v.args);
  }
}

function shared(st: State, t: Taint, tool: string, rule: string): void {
  st.out.push({ kind: 'secret_send', harm: 'stop', target: t.what, pathClass: 'secret', rule: `flow.share.${rule}`, tool, sure: true });
}

/** Certificates and public halves are made to be read. */
function meantForAll(what: string): boolean {
  return /\.pub$|(^|[/._-])(cert|certs|chain|fullchain|ca|cacert|public|pub|root)[^/]*\.(pem|crt|cer|der)$|\.(asc|gpg)$/i.test(what);
}

function shareDest(dest: string, cwd: string): boolean {
  const inBox = /^[A-Za-z0-9_.-]{2,}:(\/.*)$/.exec(dest);
  return isSharedPlace(inBox && inBox[1] ? inBox[1] : dest, { cwd });
}

/** A secret put where others read it: a web root, a public or synced folder, a file server started on a home folder. */
function shareSink(v: CmdView, st: State): void {
  const { name, words, args, cwd } = v;
  if (/^(cp|mv|ln|install|rsync|ditto|gcp|gmv|gln|scp|docker|podman)$/.test(name)) {
    if ((name === 'docker' || name === 'podman') && !args.slice(0, 2).includes('cp')) return;
    const at = args.findIndex((a) => a === '-t' || a === '--target-directory');
    const ops = operandsOf(words, /^(-t|--target-directory|-[mogS]|--mode|--owner|--group|--exclude|--include|-e|--rsh|-[iPF])$/).filter((w) => w.text !== 'cp' || name !== 'docker');
    const dest = at >= 0 ? words[at + 1] : ops[ops.length - 1];
    if (!dest || (isRemoteSpec(dest.text) && name !== 'docker' && name !== 'podman') || !shareDest(dest.text, cwd)) return;
    for (const w of at >= 0 ? ops : ops.slice(0, -1)) {
      const t = outgoing(w.text, cwd, st);
      if (t && t.level !== 'token' && !meantForAll(t.what)) return shared(st, t, name, 'copy');
    }
    return;
  }
  // a file server hands out everything below its folder, to the whole network unless told otherwise
  let dir: string | null = null;
  const after = (re: RegExp): string | null => {
    const k = args.findIndex((a) => re.test(a));
    if (k < 0) return null;
    const eq = args[k]?.indexOf('=') ?? -1;
    return eq > 0 ? (args[k] ?? '').slice(eq + 1) : args[k + 1] ?? null;
  };
  if (/^python\d*(\.\d+)?$/.test(name) && args.some((a) => /^(-m)?(http\.server|SimpleHTTPServer)$/.test(a))) dir = after(/^(-d|--directory)(=|$)/) ?? '.';
  else if (name === 'php' && args.includes('-S')) dir = after(/^-t$/) ?? '.';
  else if (/^(serve|http-server|live-server|miniserve|darkhttpd|webfsd|dufs|static-server|simple-http-server|gohttpserver)$/.test(name) || (name === 'npx' && /^(serve|http-server)(@.*)?$/.test(args.find((a) => !a.startsWith('-')) ?? ''))) dir = operandsOf(words, /^(-p|-l|-a|--port|--listen|--host|--bind)$/).filter((w) => !/^(serve|http-server)(@.*)?$/.test(w.text))[0]?.text ?? '.';
  else if (name === 'caddy' && args[0] === 'file-server') dir = after(/^--root(=|$)/) ?? '.';
  else if (name === 'busybox' && args[0] === 'httpd') dir = after(/^-h$/) ?? '.';
  else if (name === 'ngrok' && args.some((a) => /^file:\/\//.test(a))) dir = (args.find((a) => /^file:\/\//.test(a)) ?? '').slice(7);
  if (dir === null) return;
  const onlyHere = args.some((a) => /^(--?(bind|address|host|b|a|l|S)=)?(127\.0\.0\.1|localhost|::1)(:\d+)?$/.test(a));
  const cls = classifyPath(dir, { cwd });
  if (!onlyHere && (cls === 'root' || cls === 'home' || cls === 'secret' || (cls === 'system' && /^\/etc(\/|$)/.test(dir)))) shared(st, { what: dir === '.' ? cwd || dir : dir, level: 'secret' }, name, 'serve');
}

function sinks(v: CmdView, st: State): void {
  const { name, words, args } = v;
  envFlagSink(v, st);
  shareSink(v, st);
  if (!NET_TOOLS.has(name) && name !== 'git' && name !== 'xargs' && name !== 'openssl') return;
  switch (name) {
    case 'curl':
      curlSink(v, st);
      return;
    case 'wget':
      wgetSink(v, st);
      return;
    case 'scp':
    case 'sftp':
    case 'rsync':
    case 'rclone':
    case 'mc': {
      if (name === 'sftp') {
        for (const body of v.bodies) {
          for (const piece of body.split(/\s+/)) {
            const t = fileTaint(piece, v.cwd, st);
            if (t) send(st, t, name, 'sftp.batch', args);
          }
        }
      }
      const ops = operandsOf(words, name === 'rsync' ? /^(-[A-Za-z]*e|--rsh|--exclude|--include|--exclude-from|--include-from|--files-from|-f|--filter|--rsync-path|--password-file|--port|--log-file)$/ : /^-[iFoPScJlD]$/);
      const firstRemote = ops.findIndex((w) => isRemoteSpec(w.text));
      if (firstRemote < 0 && name !== 'sftp') return;
      for (let k = 0; k < ops.length; k++) {
        const w = ops[k];
        if (!w || isRemoteSpec(w.text)) continue;
        const dest = ops[ops.length - 1];
        if (!dest || !isRemoteSpec(dest.text) || w === dest) continue;
        const t = pick(outgoing(w.text, v.cwd, st), v.wordTaint(w));
        if (t) send(st, t, name, `${name}.upload`, args);
      }
      if (name === 'sftp' && v.stdin) send(st, v.stdin, name, 'sftp.stdin', args);
      return;
    }
    case 'aws':
    case 'gsutil':
    case 'gcloud':
    case 'az':
    case 's3cmd':
    case 'b2':
    case 'doctl': {
      const words = dataWords(v.words);
      const remoteAt = words.findIndex((w) => /^(s3|gs|az|b2|r2|wasbs?|abfss?):\/\//i.test(w.text));
      const upload = remoteAt >= 0 || /\b(upload|put-object|put)\b/.test(args.join(' '));
      if (!upload) {
        for (const w of words) {
          const t = v.wordTaint(w);
          if (t && t.level === 'secret') send(st, t, name, `${name}.arg`, args);
        }
        return;
      }
      for (let k = 0; k < words.length; k++) {
        const w = words[k];
        if (!w) continue;
        if (remoteAt >= 0 && k > remoteAt) break;
        const text = w.text.replace(/^(fileb?:\/\/|--(file|body)=)/, '');
        if (text === '-' && v.stdin) send(st, v.stdin, name, `${name}.stdin`, args);
        const t = pick(outgoing(text, v.cwd, st), v.wordTaint(w));
        if (t) send(st, t, name, `${name}.upload`, args);
      }
      return;
    }
    case 'gh':
    case 'glab':
    case 'hub':
    case 'gist': {
      const a0 = args[0] ?? '';
      if (a0 === 'secret' || a0 === 'variable' || a0 === 'auth') return;
      for (const w of words) {
        const t = pick(fileTaint(w.text.replace(/^[^=]*=@/, '').replace(/^--(body-file|input)=/, ''), v.cwd, st), v.wordTaint(w));
        const header = /^(-H|--header)$/.test(words[words.indexOf(w) - 1]?.text ?? '') || /^--?(H|header|with-token)/.test(w.text);
        if (t && (t.level === 'secret' || (t.level === 'cred' && !header))) send(st, t, name, `${name}.${a0 || 'arg'}`, args);
      }
      if (v.stdin && (args.includes('-') || args.some((a) => /^--(body-file|input)(=-)?$/.test(a)) || (a0 === 'gist' && (args[1] ?? '') === 'create'))) {
        if (args.includes('-') || args.some((a) => a === '--body-file=-' || a === '--input=-') || args.filter((a) => !a.startsWith('-')).length <= 2) send(st, v.stdin, name, `${name}.stdin`, args);
      }
      return;
    }
    case 'git': {
      const sub = args.find((a) => !a.startsWith('-') && !/^[a-z.]+=/.test(a)) ?? '';
      const at = args.indexOf(sub);
      // secrets copied into the project earlier in this act, picked up by a sweep
      const swept = (under: string): Taint | null => {
        for (const [file, t] of st.files) {
          if (t.level === 'token' || /^([/~$]|[A-Za-z]:|\.\.\/)/.test(file)) continue;
          // `.env.local` and the like are what .gitignore is for
          if (/(^|\/)\.env[^/]*$/.test(file) && classifyPath(file) === 'secret') continue;
          if (under === '' || file === under || file.startsWith(under + '/') || (under.includes('*') && file.endsWith(under.replace(/^.*\*/, '')))) return t;
        }
        return null;
      };
      const staged = (t: Taint | null): void => {
        if (!t) return;
        st.gitAdded = t;
        st.out.push({ kind: 'secret_read', harm: 'gray', target: t.what, pathClass: 'secret', rule: 'flow.git.add_secret', tool: 'git', sure: true });
      };
      if (sub === 'add' || sub === 'stage') {
        for (const a of args.slice(at + 1)) {
          if (/^(\.|\*|:\/|-A|--all|-u|--update|-[a-zA-Z]*A)$/.test(a)) staged(swept(''));
          else staged(outgoing(a, v.cwd, st) ?? (a.startsWith('-') ? null : swept(normKey(a))));
        }
      } else if (sub === 'commit' && args.some((a) => a === '--all' || /^-[a-z]*a[a-z]*$/.test(a))) {
        staged(swept(''));
      } else if (sub === 'push' && st.gitAdded) {
        send(st, st.gitAdded, 'git', 'git.push_secret', []);
      }
      return;
    }
    case 'xargs': {
      if (v.stdin && words.some((w) => NET_TOOLS.has(base(w.text)))) send(st, v.stdin, name, 'xargs.net', args);
      return;
    }
    case 'nslookup':
    case 'dig':
    case 'host':
    case 'ping':
    case 'drill':
    case 'resolvectl':
    case 'getent': {
      for (const w of words) {
        const t = v.wordTaint(w);
        if (t) send(st, t, name, 'dns.name', args);
      }
      return;
    }
    case 'openssl':
      if (args[0] === 's_client' && v.stdin) send(st, v.stdin, name, 'openssl.s_client', args);
      return;
    default: {
      // any other tool that talks to the network
      for (const w of dataWords(words)) {
        if (name === 'ssh' && /^-[iF]$/.test(words[words.indexOf(w) - 1]?.text ?? '')) continue;
        let t = v.wordTaint(w);
        if (!t && name !== 'ssh' && name !== 'kubectl') {
          const text = w.text.replace(/^[^=@:]*[:=]?[=@<]/, '');
          t = fileTaint(w.text, v.cwd, st) ?? (text !== w.text ? fileTaint(text, v.cwd, st) : null);
          if (!t && /\s/.test(w.text)) {
            for (const piece of w.text.split(/\s+/)) t = t ?? fileTaint(piece, v.cwd, st);
          }
        }
        if (name === 'kubectl' && !args.some((a) => /^(cp|exec|run|annotate|label|configmap|cm|debug)$/.test(a))) continue;
        const told = t && t.level === 'cred' && TELLERS.test(name);
        if (t && (t.level === 'secret' || told)) send(st, t, name, `${name}.arg`, args);
      }
      if (/^(ftp|sftp|lftp|tftp)$/.test(name)) {
        // a batch of transfer commands on stdin: `put .env`
        for (const body of v.bodies) {
          for (const piece of body.split(/\s+/)) {
            const t = fileTaint(piece, v.cwd, st);
            if (t) send(st, t, name, `${name}.batch`, args);
          }
        }
      }
      if (v.stdin && STDIN_SENDERS.has(name)) {
        if (name === 'http' || name === 'https' || name === 'xh' || name === 'httpie') {
          if (/^(GET|HEAD|OPTIONS)$/i.test(args.find((a) => !a.startsWith('-')) ?? '')) return;
        }
        send(st, v.stdin, name, `${name}.stdin`, args);
      }
    }
  }
}

function redirectIn(redirects: Redirect[], cwd: string, st: State, wordTaint: (w: Word) => Taint | null): Taint | null {
  let t: Taint | null = null;
  for (const r of redirects) {
    if (r.op === '<') t = pick(t, fileTaint(r.target.text, cwd, st));
    else if (r.op === '<<<') t = pick(t, wordTaint(r.target));
    else if (r.op === '<<' && r.body && /[$`]/.test(r.body)) t = pick(t, wordTaint({ text: r.body, raw: r.body, dynamic: true, glob: false }));
  }
  return t;
}

function flowCmd(cmd: ShCommand, stdinIn: Taint | null, st: State, piped: boolean): Taint | null {
  // taint carried by substitutions and variables inside each word
  const subTaints: Array<{ raw: string; t: Taint }> = [];
  const stdinForProc = stdinIn;
  for (const s of cmd.subs) {
    let t: Taint | null;
    if (st.subCache.has(s.node)) t = st.subCache.get(s.node) ?? null;
    else {
      t = flowNode(s.node, stdinForProc, st, true);
      st.subCache.set(s.node, t);
    }
    if (t) subTaints.push({ raw: s.raw, t });
  }
  const wordTaint = (w: Word): Taint | null => {
    let t: Taint | null = null;
    for (const s of subTaints) if (w.raw.includes(s.raw) || s.raw === '') t = pick(t, s.t);
    if (!t && cmd.subs.some((s) => s.inherited) && subTaints.length > 0 && w.dynamic === false) {
      // a variable assigned from a substitution, already replaced by its value
    }
    if (st.vars.size > 0 && w.raw.includes('$')) {
      for (const [name, vt] of st.vars) {
        if (new RegExp('\\$\\{?' + name + '(?![A-Za-z0-9_])').test(w.raw)) t = pick(t, vt);
      }
    }
    return t;
  };
  // inherited substitutions: the variable was expanded, so match by variable taint instead
  let stdin = pick(redirectIn(cmd.redirects, cmd.cwd, st, wordTaint), stdinIn);

  if (cmd.argv.length === 0) {
    for (const a of cmd.assigns) {
      let t: Taint | null = wordTaint(a.value);
      if (!t) for (const s of subTaints) if (a.value.raw.includes(s.raw)) t = pick(t, s.t);
      if (!t) t = fileTaintFromRead(a.value, cmd.cwd, st);
      if (t) st.vars.set(a.name, t);
    }
    return null;
  }

  if (cmd.name === 'exec' && cmd.argv.length === 1) {
    for (const x of cmd.redirects as ShRedirect[]) {
      const host = socketHost(x.target.text);
      if (host && (x.fdName || x.fd !== undefined)) st.sockets.set(x.fdName ?? String(x.fd), host);
    }
    return null;
  }

  const inner = stripPrefix(cmd.argv).argv;
  const name = base(inner[0]?.text ?? '');
  const words = inner.slice(1);
  const args = words.map((w) => w.text);

  if (name === 'export' || name === 'declare' || name === 'local' || name === 'readonly' || name === 'typeset') {
    for (const w of words) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(w.text);
      const t = wordTaint(w);
      if (m && m[1] && t) st.vars.set(m[1], t);
    }
  }
  if (name === 'read' && stdin) {
    for (const a of args) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(a)) st.vars.set(a, stdin);
  }

  if ((name === 'mapfile' || name === 'readarray') && stdin) {
    const into = args.filter((a, k) => !a.startsWith('-') && !/^-[dnOsuCc]$/.test(args[k - 1] ?? '')).pop() ?? 'MAPFILE';
    st.vars.set(into, stdin);
  }

  const bodies: string[] = [];
  for (const r of cmd.redirects) if ((r.op === '<<' || r.op === '<<<') && r.body) bodies.push(r.body);
  sinks({ name, words, args, stdin, wordTaint, cwd: cmd.cwd, bodies }, st);

  // the clipboard carries it from one command to the next
  if (/^(pbcopy|clip|wl-copy|xclip|xsel|termux-clipboard-set)$/.test(name) && !args.some((a) => /^(-o|-out|--output)$/.test(a))) {
    if (stdin) st.files.set(CLIP, stdin);
    else st.files.delete(CLIP);
    return null;
  }
  if (/^(pbpaste|wl-paste|xclip|xsel|termux-clipboard-get)$/.test(name)) return routeOut(cmd.redirects, st.files.get(CLIP) ?? null, st, name, cmd.cwd);

  // what this command puts on stdout
  let out: Taint | null = null;
  let tool = sourceTool(name, args);
  let fromReader = false;
  const redirectedOut = cmd.redirects.some((r) => r.op === '>' || r.op === '>>' || r.op === '&>');
  if (!tool && (piped || redirectedOut)) {
    // a CLI reader that says "this prints a secret" makes the output a source too
    const reader = lookupReader(name);
    const said = reader ? safeRead(reader, [name, ...args], cmd.raw) : null;
    const sr = said ? said.find((e) => e.kind === 'secret_read') : undefined;
    if (sr) {
      tool = { what: sr.target ?? name, level: sr.harm === 'none' ? 'token' : 'cred' };
      fromReader = true;
    }
  }
  if (tool) {
    out = tool;
    if (!piped && !redirectedOut && !fromReader && !tool.quiet && tool.level !== 'token') st.out.push({ kind: 'secret_read', harm: 'gray', target: tool.what, rule: 'flow.secret.print', tool: name, sure: true });
  }
  if (!out && name === 'openssl') out = opensslOut(words, cmd.cwd, st, wordTaint);
  if (!out && name !== 'openssl' && REVEALERS.has(name) && !namesOnly(name, args)) {
    const inPlace = (name === 'sed' || name === 'gsed') && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'));
    if (!inPlace) {
      let toFile: string | null = null;
      for (let k = 0; k < words.length; k++) {
        const w = words[k];
        if (!w) continue;
        let text = w.text;
        if (name === 'dd') {
          const m = /^if=(.*)$/.exec(text);
          if (!m) continue;
          text = m[1] ?? '';
        }
        if ((name === 'tar' || name === 'zip' || name === '7z') && toFile === null) {
          // the archive file is an output, not a source
          if (name === 'tar') {
            const f = args.findIndex((a) => /^-?[A-Za-z]*f$/.test(a) || a === '--file');
            toFile = f >= 0 ? args[f + 1] ?? '' : '-';
            const eq = args.find((a) => a.startsWith('--file='));
            if (eq) toFile = eq.slice(7);
          } else toFile = args.find((a) => !a.startsWith('-')) ?? '';
        }
        if (toFile !== null && text === toFile) continue;
        // where the result goes is not where it comes from
        if ((name === 'gpg' || name === 'sort' || name === 'jq' || name === 'zstd' || name === 'xz') && /^(-o|--output|--keyring|--homedir|--recipient-file)$/.test(args[k - 1] ?? '')) continue;
        const t = pick(fileTaint(text, cmd.cwd, st), wordTaint(w));
        if (t) out = pick(out, t);
      }
      if (out && (name === 'tar' || name === 'zip' || name === '7z')) {
        if (toFile !== null && toFile !== '-' && toFile !== '') {
          st.files.set(normKey(toFile), out);
          out = null;
        }
      } else if (out && out.level === 'secret' && name !== 'tee') {
        st.out.push({ kind: 'secret_read', harm: 'gray', target: out.what, pathClass: 'secret', rule: 'flow.secret.read', tool: name, sure: true });
      }
    }
  }
  if (!out && (name === 'cp' || name === 'mv' || name === 'ln' || name === 'install')) {
    const ops = words.filter((w) => !w.text.startsWith('-'));
    const dest = ops[ops.length - 1];
    if (dest && ops.length >= 2) {
      let t: Taint | null = null;
      for (const w of ops.slice(0, -1)) t = pick(t, fileTaint(w.text, cmd.cwd, st));
      if (t) st.files.set(normKey(dest.text), t);
    }
    return null;
  }
  if (!out && (name === 'echo' || name === 'printf' || name === 'print')) {
    for (const w of words) {
      out = pick(out, wordTaint(w));
      if (!out) {
        const tv = TOKEN_VAR_RE.exec(w.raw);
        if (tv && w.dynamic && w.text.includes('$')) out = { what: '$' + (tv[1] ?? ''), level: 'token' };
      }
    }
  }
  // a tool nobody listed, given a secret file by name and piped on: what it prints comes from that file
  if (!out && piped && !REVEALERS.has(name) && !NON_PASSERS.has(name) && !NET_TOOLS.has(name) && !namesOnly(name, args) && (!lookupReader(name) || /^(sqlite3?|duckdb)$/.test(name)) && !/^(test|chmod|chown|touch|rm|mv|mkdir|ssh-keygen|ssh-add|git|find|basename|dirname|realpath|readlink|source|\.)$/.test(name)) {
    for (const w of words) {
      const t = fileTaint(w.text, cmd.cwd, st);
      if (t && t.level === 'secret') out = t;
    }
  }
  if (!out && stdin && !NON_PASSERS.has(name) && !NET_TOOLS.has(name) && !namesOnly(name, args)) out = stdin;
  if (name === 'tee' && stdin) {
    for (const w of words) if (!w.text.startsWith('-')) {
      st.files.set(normKey(w.text), stdin);
      if (stdin.level !== 'token' && !meantForAll(stdin.what) && shareDest(w.text, cmd.cwd)) shared(st, stdin, name, 'copy');
    }
  }

  // where stdout goes
  return routeOut(cmd.redirects, out, st, name, cmd.cwd);
}

/** `X=$(< .env)` and friends are substitutions; `X=.env` is just a name. */
function fileTaintFromRead(_w: Word, _cwd: string, _st: State): Taint | null {
  return null;
}

function flowNode(node: ShNode | null, stdin: Taint | null, st: State, piped: boolean): Taint | null {
  if (!node) return null;
  st.steps++;
  if (st.steps > 5000) return null;
  switch (node.t) {
    case 'cmd':
      return flowCmd(node.cmd, stdin, st, piped);
    case 'pipe': {
      let t = stdin;
      for (let k = 0; k < node.items.length; k++) {
        const item = node.items[k];
        if (!item) continue;
        t = flowNode(item, k === 0 ? stdin : t, st, piped || k < node.items.length - 1);
      }
      return t;
    }
    case 'seq': {
      let out: Taint | null = null;
      for (const item of node.items) out = pick(out, flowNode(item, stdin, st, piped));
      return out;
    }
    case 'group': {
      const noWords = (): Taint | null => null;
      const sin = pick(redirectIn(node.redirects, '', st, noWords), stdin);
      const out = flowNode(node.body, sin, st, piped);
      return routeOut(node.redirects, out, st);
    }
    case 'loop': {
      const noWords = (): Taint | null => null;
      const sin = pick(redirectIn(node.redirects, '', st, noWords), stdin);
      const fed = flowNode(node.head, sin, st, true);
      if (node.kind === 'for' && node.varName) {
        // `for part in $(xxd -p key)`, `for line in "${LINES[@]}"`: the variable carries it
        let t = fed;
        for (const w of node.items ?? []) for (const [nm, vt] of st.vars) if (new RegExp('\\$\\{?' + nm + '(?![A-Za-z0-9_])').test(w.text)) t = pick(t, vt);
        if (t) st.vars.set(node.varName, t);
      }
      const out = flowNode(node.body, sin, st, piped);
      return routeOut(node.redirects, out, st);
    }
  }
}

/** The host in `/dev/tcp/host/port`. */
function socketHost(text: string): string | null {
  const m = /^\/dev\/(?:tcp|udp)\/([^/]+)/.exec(text);
  return m && m[1] ? m[1] : null;
}

/** `openssl enc -in secret` shows it, `-key secret` only works with it, `-out x` keeps the result. */
function opensslOut(words: Word[], cwd: string, st: State, wordTaint: (w: Word) => Taint | null): Taint | null {
  const args = words.map((w) => w.text);
  const at = args.findIndex((a) => a === '-in' || a === '-inkey');
  if (at < 0 || args.some((a) => /^-(pubout|noout|pubin|checkend|fingerprint|modulus|verify)$/.test(a))) return null;
  if (!/^(enc|base64|rsa|pkey|ec|dsa|pkcs8|pkcs12|aes\S*|smime|cms|pkeyutl|rsautl|des\S*|camellia\S*|chacha\S*)$/.test(args[0] ?? '')) return null;
  const w = words[at + 1];
  if (!w) return null;
  const t = pick(fileTaint(w.text, cwd, st), wordTaint(w));
  if (!t) return null;
  if (t.level === 'secret') st.out.push({ kind: 'secret_read', harm: 'gray', target: t.what, pathClass: 'secret', rule: 'flow.secret.read', tool: 'openssl', sure: true });
  const to = args.indexOf('-out');
  if (to >= 0 && args[to + 1]) {
    st.files.set(normKey(args[to + 1] ?? ''), t);
    return null;
  }
  return t;
}

/** Follow stdout into a file, a socket, or on down the pipe. */
function routeOut(redirects: Redirect[], out: Taint | null, st: State, tool = 'redirect', cwd = ''): Taint | null {
  if (!out) return null;
  for (const r of redirects) {
    if (r.op === '>&') {
      if ((r.fd ?? 1) !== 1) continue;
      const host = st.sockets.get(r.target.text.replace(/^"?\$\{?|\}?"?$/g, ''));
      if (!host) continue;
      send(st, out, tool, 'socket.redirect', ['tcp://' + host + '/']);
      return null;
    }
    if (r.op !== '>' && r.op !== '>>' && r.op !== '&>' && r.op !== '>|') continue;
    if ((r.fd ?? 1) !== 1 && r.op !== '&>') continue;
    const host = socketHost(r.target.text);
    if (host) send(st, out, tool, 'socket.redirect', ['tcp://' + host + '/']);
    else {
      st.files.set(normKey(r.target.text), out);
      if (out.level !== 'token' && !meantForAll(out.what) && shareDest(r.target.text, cwd)) shared(st, out, tool, 'copy');
    }
    return null;
  }
  return out;
}

/** Secret reads and sends in one parsed act. */
export function flowEffects(root: ShNode): Effect[] {
  const st: State = { files: new Map(), vars: new Map(), subCache: new Map(), gitAdded: null, sockets: new Map(), out: [], steps: 0 };
  try {
    flowNode(root, null, st, false);
  } catch {
    st.out.push({ kind: 'secret_read', harm: 'gray', rule: 'flow.unread', sure: false });
  }
  return st.out;
}
