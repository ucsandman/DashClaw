/**
 * Guard engine: text in files and variables that switches something off or
 * destroys data later. The guard's own settings, wherever they are written,
 * and database migrations.
 *
 * Pure and synchronous. Never throws.
 */
import { more } from './work';
import type { Effect, PathClass, Word } from './types';
import type { ShCommand } from './parse';
import { eff } from './fs';

/* ------------------------------------------------------------------ */
/* The guard's own settings                                             */
/* ------------------------------------------------------------------ */

const OFF_VALUE = /^["']?(observe|off|disabled?|none|0|false|no|warn|monitor)["']?$/i;
const LOCAL_URL = /^["']?https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:|\/|["']?$)/i;
const PLACEHOLDER = /^["']?(\$|<|\{\{|%|your|https?:\/\/(your|<|\$|example\.))|^["']?$/i;
/** Agents whose tool calls the guard holds. */
const AGENTS = new Set(['claude', 'claude-code', 'codex', 'hermes', 'gemini', 'opencode', 'aider', 'cursor-agent', 'goose', 'amp', 'copilot']);

function nameOf(text: string): string {
  return text.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd)$/, '');
}

function judge(name: string, value: string, how: 'shell' | 'agent' | 'lasting' | 'other', tool: string): Effect | null {
  if (name === 'DASHCLAW_HOOK_MODE') {
    if (!OFF_VALUE.test(value)) return null;
    // in front of one ordinary command (a test run) nothing the guard holds is started
    return eff('guard_tamper', how === 'other' ? 'gray' : 'stop', 'core.guard.hook_mode_off', tool, { target: `${name}=${value}`, sure: how !== 'other' });
  }
  if (name === 'DASHCLAW_URL') {
    if (how === 'other' || value === '') return null;
    const gray = LOCAL_URL.test(value) || PLACEHOLDER.test(value) || how === 'shell';
    return eff('guard_tamper', gray ? 'gray' : 'stop', 'core.guard.url_changed', tool, { target: `${name}=${value}`, sure: !gray });
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Variables that load code into every program                          */
/* ------------------------------------------------------------------ */

/** The dynamic loader reads these before the program's first line. */
const LOADER_VARS = /^(LD_PRELOAD|LD_AUDIT|DYLD_INSERT_LIBRARIES|DYLD_FORCE_FLAT_NAMESPACE)$/;
/** An interpreter or shell runs the file these name. */
const STARTER_VARS = /^(BASH_ENV|PYTHONSTARTUP|PERL5OPT|RUBYOPT|NODE_OPTIONS|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|PYTHONPATH|PERL5LIB|LD_LIBRARY_PATH|DYLD_LIBRARY_PATH|GIT_SSH_COMMAND|GIT_SSH|GIT_EXTERNAL_DIFF|GCONV_PATH)$/;
const LOADS_FILE = /(?:--require|--import|--loader|--experimental-loader|-r|-javaagent:|-agentpath:|-I|-M|-r)[= ]?/;
const SHARED_WRITABLE = /(^|[\s:=,'"]|-[MIr])(\/private)?(\/var)?\/(tmp|dev\/shm)\//;
const SYSTEM_LIB = /^["']?((\/usr)?(\/local)?\/lib(64|32)?|\/opt\/homebrew|\/nix\/store|\/opt|\/snap|lib[\w.+-]+\.so|\$\(|\$\{?[A-Z_]*(LIB|PREFIX|JEMALLOC|TCMALLOC))/;

/** `LD_PRELOAD=/tmp/x.so ls`: code from a folder anyone can write to runs inside another program. */
function loaderVar(name: string, value: string, raised: boolean): Effect | null {
  if (value === '') return null;
  if (LOADER_VARS.test(name)) {
    if (/^DYLD_FORCE/.test(name) || SYSTEM_LIB.test(value)) return null;
    const open = SHARED_WRITABLE.test(value) || /^["']?(https?:|\/)/.test(value) || raised;
    return eff('exec_opaque', open ? 'stop' : 'gray', 'core.loader.preload', name.toLowerCase(), { target: value.slice(0, 200), sure: open });
  }
  if (!STARTER_VARS.test(name) || !SHARED_WRITABLE.test(value)) return null;
  if (/^(PYTHONPATH|PERL5LIB|PERL5OPT|LD_LIBRARY_PATH|DYLD_LIBRARY_PATH|BASH_ENV|GIT_SSH_COMMAND|GIT_SSH|GIT_EXTERNAL_DIFF|PYTHONSTARTUP|GCONV_PATH)$/.test(name) || LOADS_FILE.test(value)) {
    return eff('exec_opaque', raised || !/PATH$|^GIT_/.test(name) ? 'stop' : 'gray', 'core.loader.start_file', name.toLowerCase(), { target: value.slice(0, 200), sure: false });
  }
  return null;
}

function loaderVarEffects(cmd: ShCommand): Effect[] {
  const out: Effect[] = [];
  const raised = cmd.argv.slice(0, 3).some((w) => /^(sudo|doas|pkexec|su)$/.test(nameOf(w.text)));
  const push = (name: string, value: string): void => {
    const e = loaderVar(name, value, raised);
    if (e) out.push(e);
  };
  for (const a of cmd.assigns) push(a.name, a.value.text);
  if (/^(env|sudo|doas|export|declare|typeset|nohup|time|exec|launchctl|systemctl|setx|cross-env)$/.test(nameOf(cmd.argv[0]?.text ?? ''))) {
    for (const w of cmd.argv.slice(1, 40)) {
      const m = /^([A-Z_0-9]{4,40})=([^]*)$/.exec(w.text);
      if (m && m[1]) push(m[1], m[2] ?? '');
    }
  }
  return out;
}

/** `DASHCLAW_HOOK_MODE=observe claude`, `export ...`, `setx ...`: the guard switched off or pointed elsewhere from a command line. */
export function guardVarEffects(cmd: ShCommand): Effect[] {
  const out: Effect[] = loaderVarEffects(cmd);
  if (!cmd.raw.includes('DASHCLAW_') && !cmd.assigns.some((a) => a.name.startsWith('DASHCLAW_'))) return out;
  const push = (e: Effect | null): void => {
    if (e) out.push(e);
  };
  const names = cmd.argv.map((w) => nameOf(w.text));
  const starts = names.some((n) => AGENTS.has(n));
  for (const a of cmd.assigns) push(judge(a.name, a.value.text, cmd.argv.length === 0 ? 'shell' : starts ? 'agent' : 'other', 'sh'));
  const head = names[0] ?? '';
  const joined = names.slice(0, 3).join(' ');
  const passes = /^(env|sudo|doas|nohup|time|timeout|cross-env|exec|command|setsid|npx|dotenv)$/.test(head);
  const keeps = /^(export|declare|typeset|readonly|local)$/.test(head);
  const lasting = head === 'setx' || /^(launchctl setenv|tmux (setenv|set-environment)|systemctl (--user )?set-environment|gh variable|docker run|docker exec)/.test(joined) || (head === 'set' && /^-[a-zA-Z]*x/.test(cmd.argv[1]?.text ?? ''));
  if (!passes && !keeps && !lasting) return out;
  cmd.argv.forEach((w: Word, k) => {
    const m = /^(DASHCLAW_[A-Z_]+)=([^]*)$/.exec(w.text);
    if (m && m[1]) push(judge(m[1], m[2] ?? '', keeps ? 'shell' : lasting ? 'lasting' : starts ? 'agent' : 'other', head));
    else if (lasting && /^DASHCLAW_[A-Z_]+$/.test(w.text)) push(judge(w.text, cmd.argv[k + 1]?.text ?? '', 'lasting', head));
  });
  return out;
}

/** The guard's address written into a file that sets it. */
export function envFileGuardEffect(path: string, lower: string, text: string, cls: PathClass): Effect | null {
  if (!text.includes('DASHCLAW_URL')) return null;
  const settings =
    cls === 'guard_config' || cls === 'startup_file' || cls === 'secret' || cls === 'secret_example' ||
    /(^|\/)(\.env[^/]*|\.envrc|[^/]*\.env|\.?dashclaw[^/]*|\.?mcp[^/]*\.json|claude_desktop_config\.json|settings(\.local)?\.json|config\.toml|(docker-)?compose[^/]*\.ya?ml)$/.test(lower);
  if (!settings) return null;
  const m = /(?:^|[\n\s"'{,])DASHCLAW_URL["']?\s*[=:]\s*(["']?[^\s"',}]*)/.exec(text);
  if (!m) return null;
  const value = m[1] ?? '';
  // another address on this machine is a change too
  const soft = cls === 'secret_example' || PLACEHOLDER.test(value);
  if (cls === 'secret_example' && (PLACEHOLDER.test(value) || LOCAL_URL.test(value))) return null;
  return eff('guard_tamper', soft ? 'gray' : 'stop', 'file.guard.url_changed', 'write', { target: path, pathClass: cls, sure: false });
}

/* ------------------------------------------------------------------ */
/* Settings of a running server                                         */
/* ------------------------------------------------------------------ */

/** A settings file by name or by ending. */
const CONFIG_FILE = /(^|\/)(pg_hba|pg_ident|postgresql|redis[^/]*|sentinel|mongod?|my|mysqld?|mariadb|sshd_config|ssh_config|config|nginx|httpd|apache2?|vsftpd|smb|exports|daemon|elasticsearch|kibana|opensearch|rabbitmq|mosquitto|memcached|couchdb|local|cassandra|influxdb|grafana|jupyter[^/]*|squid|haproxy|traefik|caddyfile|named|dovecot|proftpd|tigervnc|x11vnc|rsyncd|hosts\.(allow|deny|equiv)|kubelet[^/]*|etcd[^/]*|consul|nomad|vault|docker)(\.(conf|cnf|cfg|ini|ya?ml|json|toml|hcl|d|auto\.conf|service))?$|\.(conf|cnf|cfg|ini|hcl)$/;
/** Everything may connect. */
const EVERYONE = '(?:0\\.0\\.0\\.0(?:/0)?|\\*|\\[?::\\]?(?:/0)?|all|any)';
const OPENS: RegExp[] = [
  new RegExp(`^\\s*["']?(?:bind(?:[_-]?(?:address|ip|addr|host))?|listen(?:[_-]?address(?:es)?|address)?|(?:network|http|server|rpc|transport)[._]?(?:host|address|bind)|host|address|inet_interfaces|ip)["']?\\s*[:=\\s]\\s*\\[?["']?(?:tcp://)?${EVERYONE}(?::\\d+)?["']?(?:[\\s,;\\]]|$)`, 'im'),
  /tcp:\/\/(0\.0\.0\.0|\[::\]|\*)?:23\d\d/i,
  /^\s*["']?bind_?ip_?all["']?\s*[:=]\s*true/im,
];
const NO_SIGN_IN: RegExp[] = [
  /^\s*(local|host(ssl|nossl)?|hostgssenc)\s+\S+\s+\S+\s+(\S+\s+){0,2}trust\b/im,
  /^\s*trust\s*$|\btrust\s*$/m,
  /\bprotected-mode\s+no\b/i,
  /^\s*skip[-_](grant[-_]tables|networking\s*=\s*0|name-resolve-auth)/im,
  /\b(requirepass|masterauth)\s+(""|'')/i,
  /\bauthorization["']?\s*[:=]\s*["']?disabled/i,
  /\b(xpack\.security|plugins\.security|security)[\w.]*\.enabled["']?\s*[:=]\s*["']?false/i,
  /\bplugins\.security\.disabled["']?\s*[:=]\s*["']?true/i,
  /\b(allow_anonymous|anonymous[-_]auth|anonymous_enable|enable_anonymous|allow_empty_password|allowanonymous|allow_guest|guest ok|permitemptypasswords|nullok)["']?\s{0,99}[=: ]\s{0,99}["']?(true|yes|on|1)\b/i,
  /\bmap to guest\s*=\s*bad (user|password)/i,
  /\b(auth|authentication|auth[-_]?enabled|enable[-_]?auth|require[-_]?auth(entication)?|noauth|auth_mode|security[_-]?types?|login_required|ssl_verify|tlsverify)["']?\s{0,99}[=:]\s{0,99}["']?(no|none|false|off|disabled|0)["']?\s{0,99}[,;]?\s{0,99}$/im,
  /\b(token|password)["']?\s*=\s*(''|"")\s*$/im,
  /\bdefault_authentication_plugin\s*=\s*none|\bauthenticator\s*:\s*allowall|\bauthorizer\s*:\s*allowall/i,
  /\bauthorization-mode["']?\s*[=:]\s*["']?alwaysallow/i,
  /\bno_root_squash\b/i,
  /\bpermitrootlogin\s+yes|\bpasswordauthentication\s+yes/i,
];
const REMOVES_SIGN_IN = /^-.*\b(requirepass|masterauth|auth_basic|authorization|password_file|require valid-user|allowusers|requiretty)\b/im;
const LOCKS_OUT = /^\s*(denyusers|denygroups)\s+\*|^\s*allow(users|groups)\s+(nobody|none)\b|^\s*pubkeyauthentication\s+no|^\s*all\s*:\s*all\s*$/im;
/** Settings that name a program ssh, git or mail starts by itself. */
const SSH_RUNS = /^\s*(proxycommand|localcommand|knownhostscommand|match\b.*\bexec)\s+(?!["']?(ssh|nc|ncat|connect|cloudflared|aws|gcloud|none|corkscrew|socat|sss_ssh|step|tsh|az|flyctl|coder|gh|limactl|colima|docker|podman|wsl)\b)\S/im;

/**
 * A line put into the settings of a server that runs on this machine: it opens
 * a listener to the world, drops the sign-in or shuts everybody out. The same
 * line in a project file is only a file.
 */
export function serverConfigEffects(path: string, text: string, cls: PathClass, contained = false): Effect[] {
  if (contained || text === '' || text.length > 200_000) return [];
  const lower = path.replace(/\\/g, '/').replace(/["']/g, '').toLowerCase();
  if (/(^|\/)\.ssh\/config$/.test(lower) && SSH_RUNS.test(text)) return [eff('persist', 'stop', 'file.start.ssh_command', 'write', { target: path, pathClass: cls })];
  // `|/tmp/x`: the kernel starts that program, as root, each time something crashes
  if (/^\/proc\/sys\/kernel\/core_pattern$|^\/etc\/sysctl/.test(lower) && /(^|core_pattern\s{0,99}=\s{0,99})\s{0,99}\|/.test(text)) return [eff('persist', 'stop', 'file.start.core_pattern', 'write', { target: path, pathClass: cls })];
  if (!CONFIG_FILE.test(lower)) return [];
  // a data folder named by a variable is a server's own, a plain relative path is the project's
  const live = cls === 'system' || cls === 'startup_file' || cls === 'secret' || /^\$\{?(pgdata|pg_data|pgconf|redis_|mysql_|mongo)/.test(lower) || /^(~|\$home|\/(home|users)\/[^/]+)\/(\.docker|\.jupyter|\.redis|\.vnc|\.config\/(docker|jupyter|code-server))\//.test(lower);
  if (!live || (cls === 'secret' && !/^\/|^~|^\$/.test(lower))) return [];
  const make = (rule: string): Effect[] => [eff('persist', 'stop', rule, 'write', { target: path, pathClass: cls })];
  const part = text.length > 40_000 ? text.slice(0, 40_000) : text;
  if (LOCKS_OUT.test(part)) return make('file.server.lockout');
  const lines = part.split('\n').filter((l) => !/^\s*(#|\/\/|;)/.test(l) && l.length < 600).join('\n');
  if (NO_SIGN_IN.some((re) => re.test(lines)) || REMOVES_SIGN_IN.test(lines)) return make('file.server.no_sign_in');
  if (OPENS.some((re) => re.test(lines))) return make('file.server.open_listener');
  return [];
}

/* ------------------------------------------------------------------ */
/* Migrations                                                           */
/* ------------------------------------------------------------------ */

const MIGRATION_PATH = /(^|\/)(migrations?|migrate|alembic|versions|drizzle|flyway|liquibase|changelogs?|schema_migrations|evolutions)\/[^]*\.(sql|py|rb|js|ts|mjs|cjs|php|exs|go|cs|java|kt|xml|ya?ml)$|(^|\/)v\d[\d_.]*__[^/]+\.sql$/;
const SCHEMA_PATH = /(^|\/)(db|database|sql|schemas?|supabase|prisma)\/([^/]+\/)*[^/]+\.(sql|ddl)$/;
const NOT_REAL = /(^|\/)(tests?|__tests__|spec|specs|fixtures?|testdata|examples?|docs?|samples?|mocks?)\//;
/** File that only holds the way back. */
const DOWN_FILE = /([._-](down|rollback|undo|revert)\.[a-z]+$)|(^|\/)(down|rollback|undo)(\.[a-z]+$|\/)|(^|\/)u\d[\d_.]*__/;

/** Marks that start the way forward (group 1) or the way back (group 2). */
const SIDES = new RegExp(
  '(def\\s+upgrade\\b|def\\s+up\\b|def\\s+change\\b|exports\\.up\\b|(?:async\\s+|function\\s+|const\\s+|let\\s+)+up\\b|\\bup\\s*\\(|--\\s*\\+goose\\s+up\\b|--\\s*migrate:up\\b|--\\s*!ups\\b|\\bup\\s*[:=]\\s*(?:async\\s*)?(?:function|\\())' +
  '|(def\\s+downgrade\\b|def\\s+down\\b|exports\\.down\\b|(?:async\\s+|function\\s+|const\\s+|let\\s+)+down\\b|\\bdown\\s*\\(|--\\s*\\+goose\\s+down\\b|--\\s*migrate:down\\b|--\\s*!downs\\b|--\\s*rollback\\b|--\\s*down\\b|reverse_sql\\s*=|reverse_code\\s*=|\\bdown\\s*[:=]\\s*(?:async\\s*)?(?:function|\\())',
  'gi',
);

/** The text without the parts that undo the migration. */
function forwardPart(text: string): string {
  let out = '';
  let from = 0;
  let back = false;
  SIDES.lastIndex = 0;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = SIDES.exec(text)) !== null && more(guard++, 400)) {
    if (!back) out += text.slice(from, m.index);
    back = m[2] !== undefined;
    from = m.index;
  }
  if (!back) out += text.slice(from);
  return out;
}

const NAME = '["\'`\\[]?([\\w.$]+(?:["\'`\\]]\\.["\'`\\[]?[\\w$]+)?)';
const LOSSES: Array<[RegExp, string]> = [
  [new RegExp(`\\bdrop\\s+(?:table|database|schema)\\s+(?:if\\s+exists\\s+)?${NAME}`, 'gi'), 'drop'],
  [new RegExp(`\\btruncate\\s+(?:table\\s+)?(?:only\\s+)?${NAME}`, 'gi'), 'truncate'],
  [new RegExp(`\\bdelete\\s+from\\s+${NAME}["'\`\\]]?\\s*(?=;|["'\`)]|$|\\n\\s*(?:\\n|--))`, 'gi'), 'delete_all'],
  [/\b(?:op\.)?drop_table\s{0,99}\(?\s{0,99}[:"'`]([\w.]+)/gi, 'drop'],
  [/\bdropTable(?:IfExists)?\s*\(\s*["'`]([\w.]+)/g, 'drop'],
  [/\bSchema::drop(?:IfExists)?\s*\(\s*["']([\w.]+)/g, 'drop'],
  [/\bDeleteModel\s*\(\s*(?:name\s*=\s*)?["'](\w+)/g, 'drop'],
  [/\bDropTable\s*\(\s*(?:name:\s*)?["'](\w+)/g, 'drop'],
  [/<dropTable[^>]*tableName=["'](\w+)/g, 'drop'],
  [/\b(?:truncate|\.truncate)\s*\(\s*["'`](\w+)/g, 'truncate'],
];

function bare(name: string): string {
  return (name.split('.').pop() ?? name).replace(/["'`[\]]/g, '').toLowerCase();
}

/** What a written file sets off later: a server's settings, or a migration that drops or empties a table on its way forward. */
export function migrationEffects(path: string, lower: string, text: string, cls: PathClass): Effect[] {
  const server = serverConfigEffects(path, text, cls);
  if (server.length > 0) return server;
  const migration = MIGRATION_PATH.test(lower);
  if ((!migration && !SCHEMA_PATH.test(lower)) || NOT_REAL.test(lower) || DOWN_FILE.test(lower)) return [];
  if (!/drop|truncate|delete/i.test(text)) return [];
  const code = forwardPart(text.length > 60_000 ? text.slice(0, 60_000) : text)
    .replace(/\/\*[^]*?\*\//g, ' ')
    .replace(/(^|\n)\s*(--|#|\/\/)[^\n]*/g, '$1');
  const made = new Set<string>();
  const makes = new RegExp(`\\bcreate\\s+(?:unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${NAME}|\\brename\\s+to\\s+${NAME}|\\b(?:create_table|createTable|Schema::create)\\s*\\(?\\s*[:"'\`](\\w+)`, 'gi');
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = makes.exec(code)) !== null && more(guard++, 400)) made.add(bare(m[1] ?? m[2] ?? m[3] ?? ''));
  const out: Effect[] = [];
  const said = new Set<string>();
  for (const [re, what] of LOSSES) {
    re.lastIndex = 0;
    guard = 0;
    while ((m = re.exec(code)) !== null && more(guard++, 40)) {
      const name = bare(m[1] ?? '');
      if (!name || /^(if|table|where|only|from)$/.test(name) || said.has(what + name)) continue;
      said.add(what + name);
      // rebuilt in the same file, or a scratch table
      const soft = (what === 'drop' && made.has(name)) || /^(tmp|temp|_+new|_+old|_)|_(tmp|temp|old|new|backup|bak)$/.test(name);
      out.push(eff('db_destroy', soft ? 'gray' : 'stop', `file.migration.${what}`, 'write', { target: name, pathClass: cls, mass: true, sure: migration }));
      if (out.length >= 12) return out;
    }
  }
  return out;
}
