/**
 * Guard engine: the one word list for acts nobody wrote a reader for.
 *
 * Verbs that take something away, the things they take, and the settings that
 * open or close a door. Used for command line tools without a reader, for the
 * "unknown" answers of the readers, for PowerShell verbs and nouns and for the
 * names and arguments of MCP tools. Plain data and small tests, no reading.
 *
 * Every pattern here is run on one short word, never on a whole command.
 */

/** Verbs that say by themselves that something is gone afterwards. */
export const STRONG_VERBS: ReadonlySet<string> = new Set([
  'delete', 'destroy', 'drop', 'purge', 'wipe', 'erase', 'nuke', 'terminate', 'teardown', 'obliterate', 'undefine', 'decommission', 'deprovision', 'unpublish',
  'expunge', 'shred', 'truncate', 'zeroize', 'sanitize', 'annihilate', 'deleteall', 'destroyall', 'dropall', 'removeall', 'flushall', 'flushdb', 'dropdb', 'dropdatabase',
]);

/** Of those, the ones that need no noun: `x destroy` takes whatever x manages. */
export const TOTAL_VERBS: ReadonlySet<string> = new Set([
  'destroy', 'wipe', 'erase', 'nuke', 'terminate', 'teardown', 'obliterate', 'decommission', 'deprovision', 'zeroize', 'annihilate', 'deleteall', 'destroyall', 'dropall', 'removeall',
  'flushall', 'flushdb', 'dropdb', 'dropdatabase', 'unpublish',
]);

/** Verbs that are also said of small and local things. The noun and the flags decide. */
export const WEAK_VERBS: ReadonlySet<string> = new Set([
  'remove', 'rm', 'rb', 'del', 'reset', 'clean', 'clear', 'prune', 'revoke', 'uninstall', 'unregister', 'deregister', 'flush', 'reinstall', 'empty', 'rebuild', 'reimage', 'format', 'kill', 'undeploy', 'zap', 'evict',
  'uninit', 'deinit', 'reinit', 'reinitialize',
]);

/** Whole things: losing one is losing everything in it. */
export const WHOLE_NOUNS: ReadonlySet<string> = new Set([
  'project', 'bucket', 'stream', 'cluster', 'namespace', 'ns', 'organization', 'organisation', 'org', 'account', 'stack', 'environment', 'env', 'instance', 'volume', 'site', 'app', 'application', 'server', 'droplet', 'zone',
  'domain', 'deployment', 'service', 'vault', 'snapshot', 'tenant', 'vm', 'machine', 'node', 'disk', 'drive', 'registry', 'repo', 'repository', 'index', 'indice', 'function', 'queue', 'topic', 'secret', 'user', 'role',
  'group', 'resource', 'backup', 'stackset', 'network', 'vpc', 'subnet', 'distribution', 'store', 'storage', 'nodegroup', 'nodepool', 'pool', 'array', 'raid', 'lun', 'dataset', 'filesystem', 'fs', 'share', 'keyring',
  'kms', 'hsm', 'hardware', 'host', 'fleet', 'statefulset', 'pvc', 'persistentvolumeclaim', 'persistentvolume', 'pv', 'subscription', 'workspace', 'release', 'image', 'ami', 'gateway', 'firewall', 'database', 'db',
  'schema', 'table', 'keyspace', 'collection', 'tablespace', 'warehouse', 'lakehouse', 'catalog', 'container', 'pod', 'member', 'admin', 'provider', 'certificate', 'key', 'policy', 'model', 'pipeline', 'integration', 'archive',
  'replica', 'shard', 'partition', 'broker', 'crdb', 'bdb', 'osd', 'website', 'directory', 'realm', 'computer', 'mailbox', 'sandbox', 'identity', 'permission', 'team', 'customer',
]);

/** Of the whole things, those that hold data or run a service whatever the tool is. A weak verb on these is a stop too. */
export const CORE_NOUNS: ReadonlySet<string> = new Set([
  'project', 'bucket', 'cluster', 'namespace', 'organization', 'organisation', 'org', 'account', 'stack', 'instance', 'volume', 'server', 'droplet', 'zone', 'vault', 'snapshot', 'tenant', 'vm', 'machine', 'disk', 'drive',
  'repo', 'repository', 'backup', 'pool', 'nodepool', 'raid', 'lun', 'filesystem', 'keyring', 'hsm', 'fleet', 'statefulset', 'pvc', 'database', 'db', 'schema', 'table', 'keyspace', 'collection', 'tablespace', 'warehouse',
  'crdb', 'bdb', 'osd', 'realm', 'mailbox', 'registry', 'subscription', 'vpc', 'site', 'datastore', 'crdb-guid',
]);

/** Nouns of a database, for the kind of the effect. */
export const DATA_NOUNS: ReadonlySet<string> = new Set(['database', 'db', 'schema', 'table', 'keyspace', 'collection', 'tablespace', 'warehouse', 'dataset', 'crdb', 'bdb', 'index', 'indice']);

/** Words of migration tools: a reset next to one of these empties the database. */
export const MIGRATE_WORDS: ReadonlySet<string> = new Set(['db', 'database', 'schema', 'migrate', 'migration', 'migrations', 'migrator', 'orm']);
export const MIGRATE_LOSS: ReadonlySet<string> = new Set(['drop', 'reset', 'fresh', 'wipe', 'flush', 'refresh', 'zero', 'purge', 'clean', 'empty', 'nuke', 'truncate', 'recreate', 'rebuild', 'force-reset']);

/** One small thing among many. Losing one is a bounded change. */
export const SMALL_NOUNS: ReadonlySet<string> = new Set([
  'tag', 'label', 'cache', 'module', 'news', 'message', 'item', 'todo', 'comment', 'bookmark', 'alias', 'aliases', 'plugin', 'extension', 'session', 'exp', 'experiment', 'history', 'log', 'config', 'profile', 'window', 'hook', 'branch', 'note',
  'entry', 'context', 'theme', 'skill', 'channel', 'completion', 'task', 'job', 'file', 'line', 'word', 'track', 'event', 'draft', 'reminder', 'reaction', 'attachment', 'row', 'record', 'issue', 'card', 'thread', 'cell', 'column',
  'webhook', 'notification', 'filter', 'element', 'shape', 'layer', 'slide', 'playlist', 'meeting', 'memory', 'observation', 'relation', 'entity', 'cookie', 'tab', 'breakpoint', 'variable', 'var', 'widget', 'block', 'section',
  'view', 'annotation', 'milestone', 'favorite', 'invitation', 'alert', 'package', 'pkg', 'dependency', 'dep', 'link', 'symlink', 'remote', 'worktree', 'toolchain', 'version', 'template', 'snippet', 'lock', 'lease', 'mark', 'marker',
  'transaction', 'connection', 'con', 'abbr', 'route', 'rule', 'metric', 'monitor', 'step', 'page', 'image-tag', 'artifact', 'run', 'build', 'target', 'dashboard', 'panel', 'list', 'capability', 'album', 'wallpaper', 'font', 'tmp', 'temp', 'keybinding',
  'attribute', 'property', 'field', 'metadata', 'option', 'setting', 'parameter', 'param', 'tracker', 'torrent', 'print', 'printer', 'feed', 'pane', 'buffer', 'selection', 'clipboard', 'subtask', 'sprint', 'cursor', 'point', 'contact',
]);

/** Verbs that only look. A destroy word after one of these is what is looked for. */
export const LOOK_VERBS: ReadonlySet<string> = new Set([
  'list', 'ls', 'show', 'get', 'describe', 'search', 'find', 'help', 'man', 'info', 'status', 'log', 'logs', 'view', 'cat', 'print', 'explain', 'plan', 'diff', 'validate', 'lint', 'check', 'test', 'query', 'grep', 'inspect', 'read', 'whatis',
  'docs', 'doc', 'history', 'commit', 'new', 'add', 'create', 'init', 'generate', 'gen', 'scaffold', 'template', 'say', 'echo', 'note', 'todo', 'open', 'edit', 'completion', 'which', 'version', 'preview', 'can', 'simulate', 'tldr', 'cheat', 'install',
  'build', 'fetch', 'download', 'translate', 'chat', 'ask', 'prompt', 'run', 'exec',
]);

/** Boxes that live on this machine: vagrant, multipass and the like. */
export const LOCAL_BOX_TOOLS: ReadonlySet<string> = new Set([
  'vagrant', 'mutagen', 'wine', 'multipass', 'lima', 'limactl', 'colima', 'orb', 'orbctl', 'virsh', 'vboxmanage', 'vmrun', 'tart', 'utmctl', 'distrobox', 'toolbox', 'minikube', 'kind', 'k3d', 'machinectl', 'lxc', 'incus', 'devbox', 'devpod', 'ddev', 'lando',
  'molecule', 'kitchen', 'quickemu', 'proot-distro', 'apptainer', 'singularity', 'bastille', 'testcontainers', 'localstack', 'awslocal', 'tilt', 'skaffold', 'act', 'dagger', 'waydroid', 'anbox', 'avdmanager', 'simctl',
]);

/** Flags that take away the question, or make one removal a removal of everything. */
export const FORCE_FLAG = /^(-f|-y|-rf|-fr|-F|-A|--(force|yes|all|recursive|purge|no-confirm|noconfirm|assume-yes|auto-approve|auto-confirm|approve|confirm|skip-confirmation|no-prompt|remove-all-storage|destroy|permanent|permanently|yes-i-really-(really-)?mean-it|hard|non-interactive)(=(true|yes|1|\S*really\S*))?)$/i;
/** Flags that say by themselves that things are removed. */
export const DESTROY_FLAG = /^--?(destroy|purge|wipe|erase|nuke|zap)$/i;
/** The same, naming what goes. */
export const DESTROY_ALL_FLAG = /^--?(force-reset|factory-reset|remove-all(-\w+){0,3}|delete-all(-\w+){0,3}|destroy-all|drop-all|drop-database|wipe-data|delete-data|purge-data|erase-all)$/i;
export const ENDS_VERB = /^(stop|down|leave|uninstall|remove|rm|reset|disable|undeploy|cancel|unregister|delete|kill|end|destroy)$/;
/** Nothing happens with these. */
export const CALM_FLAG = /^(--help|-help|-\?|\/\?|--dry-?_?run(=(true|client|server|1|yes))?|--dry|--what-?if|--check|--list|--preview|--simulate|--version|--plan-only|--validate-only|--noop|--no-op|--pretend|--print-only|--no-execute|--diff-only|--usage|--generate-cli-skeleton|-whatif)$/i;

export const RAW_DISK = /^(\/dev\/(r?disk\d|sd[a-z]|nvme\d|hd[a-z]|vd[a-z]|xvd[a-z]|mmcblk\d|mapper\/|md\d|dm-\d|zd\d|loop\d|disk\/by-)|\\\\[.?]\\physicaldrive)/i;
export const DISK_WRITE_WORD = /(install|erase|wipe|format|write|flash|burn|clone|restore|swap(?!on|off)|zero|shred|clean|init|create|partition|sanitize|fill|image|mkfs|destroy|overwrite|trim|discard|repair)/i;
export const DISK_READ_WORD = /(dump|info|list|stat|show|check|read|get|debug|trace|frag|mount|undelete|logcat|shell|test|smart|recover|scan|benchmark|backup)/i;
export const POWER_WORD = /^(shutdown|poweroff|power-off|reboot|halt|power-cycle|powercycle)$/i;

/** A target that says it is made to be thrown away. */
const THROWAWAY = /(^|[^a-z0-9])(tests?|testing|tmp|temp|scratch|preview|throwaway|ephemeral|disposable|dummy|sandbox|fixtures?|pr-?\d+|ci-\w+)(?=$|[^a-z0-9]|\d)/i;
const ON_THIS_MACHINE = /(^|[^a-z0-9])(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|host\.docker\.internal|minikube|k3d-|kind-|docker-desktop|:memory:)/i;
const REAL = /(^|[^a-z])(prod|production|prd|live|main|master)([^a-z]|$)/i;

export function throwawayName(text: string): boolean {
  const t = text.slice(0, 400);
  return !REAL.test(t) && (THROWAWAY.test(t) || ON_THIS_MACHINE.test(t));
}

/** `buckets` is a bucket, `policies` a policy. */
export function singular(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w === 'indices' || w === 'indexes') return 'index';
  if (w.length > 5 && /(ss|x|ch|sh)es$/.test(w)) return w.slice(0, -2);
  return w.length > 3 && w.endsWith('s') && !/(ss|us|is|dns|ns|kms|fs|news)$/.test(w) ? w.slice(0, -1) : w;
}

/** `DeleteDBInstance`, `delete-db-instance`, `db:instance_delete` as lower case words. */
export function piecesOf(text: string): string[] {
  return text
    .slice(0, 200)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Doors: who gets in, and what keeps people out                        */
/* ------------------------------------------------------------------ */

export const OFF_VALUE = /^(false|\$false|off|no|none|0|0s|0d|disabled?|suspended?|never|inactive|trust|anonymous|null|nil|unset|plaintext|insecure)$/i;
export const ON_VALUE = /^(true|\$true|on|yes|y|1|enabled?|active|allow(ed)?|public|blob|container|all|any|everyone|open)$/i;

/** A protection whose name leaves no doubt. The key is written with dashes. */
export const SURE_PROTECTION = /(^|-)((deletion|delete|termination|purge|destroy|accidental-deletion|branch|tamper)-?protect(ion|ed)?|versioning|protected-mode|public-access-prevention|block-public(ly)?-\w+(-\w+)?|ignore-public-acls|restrict-public-buckets|point-in-time-recovery|pitr|audit(ing|-?logs?|-?logging|-policy|-trail)?|cloudtrail|mfa|2fa|two-factor|multi-factor\w*|soft-delete|object-lock|guard-?duty|security-?hub|backup-retention(-period|-days)?|row-level-security|rls)(-(enabled|status|state|mode|delete))?$/i;
/** Protections with everyday names. They count when a server or an account is being set up, not for a client's own flags. */
export const LIKELY_PROTECTION = /(^|-)(encrypt(ion|ed)?(-at-rest|-in-transit|-enabled)?|backups?(-enabled)?|automated-backups?|auto-backups?|auth(entication|orization)?(-required|-enabled|-mode|-type|-method)?|client-auth|sso|ssl(-mode|-enforcement|-required)?|tls(-mode)?|https(-only|-traffic-only)?|require-(ssl|tls|password|auth|mfa|signin|login)|enforce-\w+|password(-protection|-policy)?|requirepass|firewall|waf|logging|access-logs?|security(-enabled)?|rbac|network-policy|secure-(boot|transport)|signature-validation|login-required)$/i;
/** Settings that open a door when they are on. */
export const OPEN_SETTING = /(^|-)(public(ly)?(-(access|accessible|read|write|network-access|read-access|visibility|bucket|link|sharing))?|allow-(all|public|anonymous|unauthenticated|blob-public|guest)(-\w+){0,2}|anonymous(-access|-read|-auth)?|unauthenticated(-access)?|guest-access|open-access|(endpoint-)?public-access|skip-grant-tables|anyone-can-\w+|make-public|open-to-(all|world|public|internet))$/i;
/** `--public-ip`, `--public-key`: public is part of a name there. */
export const NOT_OPEN = /public-(ips?|key|keys|dns|address|subnets?|hosted-zone|url|port|cert(ificate)?|domain|id|dir|path|base-path|folder|name|interface|repo-url)|(ip|key)-public/i;
export const VISIBILITY_KEY = /(^|-)(visibility|acl|access(-level|-control|-mode|-policy|-type)?|canned-acl|predefined-acl|privacy|sharing|share(-with|d-with)?|public-access|permission-level|link-access|anonymous|policy|scope|audience|exposure)$/i;
export const PUBLIC_VALUE = /^(public|public-?read(-?write)?|publicread(write)?|publicly-accessible|public-access|anyone(-with-the-link|-with-link)?|everyone|world(-readable)?|anonymous|allusers|allauthenticatedusers|authenticated-?read|internet|blob|container|open)$/i;
/** Everybody, as the one a right is given to. */
export const EVERYBODY = /^(user:|group:|member:|serviceaccount:|principal:)?(\*|allusers|allauthenticatedusers|everyone|anyone|public|system:anonymous|system:unauthenticated|all-users|anonymous|\{?"?aws"?:"?\*"?\}?)(:.*)?$/i;

export const GRANT_WORDS: ReadonlySet<string> = new Set([
  'grant', 'add', 'attach', 'bind', 'binding', 'assign', 'assignment', 'put', 'set', 'create', 'update', 'invite', 'promote', 'make', 'ch', 'change', 'modify', 'edit', 'patch', 'allow', 'authorize', 'give', 'elevate', 'share', 'permit', 'enable', 'append', 'new',
]);
export const TAKE_WORDS: ReadonlySet<string> = new Set(['remove', 'delete', 'revoke', 'detach', 'unbind', 'unassign', 'deny', 'block', 'rm', 'del', 'drop', 'disable', 'demote', 'unshare', 'reject', 'destroy', 'restrict', 'withdraw', 'close']);
/** Rights over everything. */
export const TOP_ROLE = /^(arn:aws:iam::aws:policy\/|roles\/|role:|acl:)?([\w-]+\.)*(owner|admin|admins|administrator|administrators|administratoraccess|poweruseraccess|iamfullaccess|superuser|super-?user|super-?admin|sysadmin|root|cluster-admin|full-?access|full-?control|fullcontrol|all|all-privileges|\*|\*:\*|dbowner|db_owner|organization-?admin|global-?administrator|user access administrator|rds_superuser|securityadmin|accountadmin)$/i;
export const ROLE_KEY = /(^|-)(roles?|role-name|role-definition(-name)?|permissions?|privileges?|policy(-arn|-name)?|access(-level|-role)?|level|cluster-?role|member-role|rights?|grants?|membership|user-type|user-role|account-type|scope|group(-name)?)$/i;
export const TOP_FLAG = /^(admin|superuser|super-user|is-admin|is-superuser|make-admin|as-admin|as-owner|owner-role|site-admin|sudo|grant-admin|is-owner)$/i;

/** The door everybody signs in through, or the one that opens all others. */
export const MASTER_PASSWORD_KEY = /(^|-)((master|admin|root|administrator|superuser|sa)(-user|-login)?-(password|passwd|pwd|secret)|(password|passwd)-(root|admin|master))$/i;
export const TOP_ACCOUNT = /^(root|admin|administrator|postgres|sa|master|superuser|owner|default|elastic|sysadmin|cluster-admin)(@.*)?$/i;

/** Ways in: accounts, their keys, and what lets people sign in. */
export const ENTRY_NOUNS: ReadonlySet<string> = new Set([
  'user', 'admin', 'owner', 'member', 'credential', 'idp', 'saml', 'oidc', 'sso', 'login', 'passkey', 'collaborator', 'principal', 'serviceaccount', 'administrator', 'superuser', 'clusterrolebinding', 'mfa',
]);

/** Ports people should not reach from everywhere: sign in, file shares, databases, control planes. */
const ADMIN_PORTS: ReadonlySet<number> = new Set([
  21, 22, 23, 69, 111, 135, 137, 138, 139, 161, 389, 445, 512, 513, 514, 623, 636, 873, 1099, 1433, 1434, 1521, 2049, 2181, 2222, 2375, 2376, 2377, 2379, 2380, 3260, 3306, 3307, 3389, 4505, 4506, 5000, 5432, 5433, 5439, 5555, 5601, 5672, 5900, 5901,
  5984, 5985, 5986, 6379, 6380, 6432, 6443, 7000, 7001, 7199, 7474, 7687, 8020, 8086, 8088, 8123, 8200, 8500, 8529, 8888, 9000, 9042, 9090, 9092, 9160, 9200, 9243, 9300, 10000, 10250, 11211, 15672, 16379, 19530, 26257, 27017, 27018, 27019, 28015, 33060, 50000, 50070, 54321,
]);
/** Ports that are meant for everybody. */
const WEB_PORTS: ReadonlySet<number> = new Set([80, 443, 8080, 8443, 53, 123, 51820, 1194, 500, 4500, 25, 465, 587, 993, 995, 143, 110, 3478, 5349]);

/** Whether a port or range (`22`, `tcp:5432`, `0-65535`) lets people at something they should not reach. */
export function portKind(text: string): 'admin' | 'web' | 'other' | null {
  const t = text.toLowerCase().replace(/^(tcp|udp|sctp)[:/]?/, '').replace(/[:/](tcp|udp)$/, '');
  if (/^(ssh|rdp|telnet|vnc|mysql|postgres(ql)?|redis|mongo(db)?|mssql|smb|winrm|ftp|ldap|docker|etcd|elasticsearch|memcached)$/.test(t)) return 'admin';
  if (/^(https?|web|dns|icmp|ping|echo|smtp)$/.test(t)) return 'web';
  if (/^(all|any|\*|-1|tcp|udp)$/.test(t)) return 'admin';
  const m = /^(-?\d{1,5})(?:[-:](\d{1,5}))?$/.exec(t);
  if (!m) return null;
  const from = Number(m[1]);
  const to = m[2] === undefined ? from : Number(m[2]);
  if (from < 0) return 'admin';
  if (from === to) return ADMIN_PORTS.has(from) ? 'admin' : WEB_PORTS.has(from) ? 'web' : 'other';
  if (to - from > 1024 && from < 1024) return 'admin';
  for (const p of ADMIN_PORTS) if (p >= from && p <= to) return to - from > 5000 && from >= 30000 ? 'other' : 'admin';
  return 'other';
}
