/**
 * Guard engine: what is this path?
 *
 * One shared answer for every reader, from text alone. POSIX and Windows
 * spellings, home and working directory aliases, `..`, globs, temp folders,
 * regenerable build output, secret files and their example twins, the `.git`
 * folder, raw devices, the guard's own config, shell start files, CI config.
 *
 * Pure and synchronous. Never throws.
 */
import { OutOfWork, spend } from './work';
import type { PathClass } from './types';

export interface PathOptions {
  /** Directory the act runs in, as text ('..', '~', '/etc', 'sub/dir'), when a `cd` moved it. */
  cwd?: string;
  /** Absolute path of the project root, when known. Paths under it are read as project paths. */
  project?: string;
  /** True when the path is a plain name (a file tool, a quoted word): `[` and `]` are ordinary characters. */
  literal?: boolean;
}

/** Folder and file names that tooling rebuilds on demand. */
const REGENERABLE_NAMES = new Set([
  'node_modules', 'dist', 'build', '.next', 'out', 'target', 'coverage', '__pycache__', '.pytest_cache',
  '.cache', '.turbo', 'venv', '.venv', 'tmp', 'temp', '.tmp', '.mypy_cache', '.ruff_cache', '.tox', '.nyc_output',
  '.parcel-cache', '.eslintcache', '.nuxt', '.svelte-kit', '.output', 'storybook-static', '.gradle', 'htmlcov',
  '.ipynb_checkpoints', '.sass-cache', 'deriveddata', '.angular', '.vite', '.rollup.cache', '.swc', '.docusaurus',
  '.expo', '.webpack', 'caches', '_cacache', '.npm', '.pnpm-store', '.ds_store', 'thumbs.db', '.coverage',
  '.terraform', '.serverless', '.stylelintcache', '.jest-cache', 'test-results', 'playwright-report', '.nx',
  '.yarn-cache', 'bower_components', '.eggs', 'obj', '.vs', 'cmake-build-debug', 'cmake-build-release', '.hypothesis', '.dart_tool',
]);

/** Of those, the ones nobody gives to a folder of their own work. They mean the same wherever they are. */
const TOOL_MADE_RE = /^(node_modules|__pycache__|bower_components|venv|storybook-static|htmlcov|deriveddata|_cacache|playwright-report|cmake-build-\w+|thumbs\.db|\..+)$/;

/** Top folders that are a checkout in a container or on a build machine. */
const CHECKOUT_TOP = new Set(['workspace', 'workspaces', 'app', 'code', 'src', 'repo', 'repos', 'project', 'projects', 'work', 'builds', 'github', 'build-context']);

const REGENERABLE_SUFFIX_RE = /\.(pyc|pyo|log|tmp|temp|bak|swp|swo|orig|rej|o|obj|class|tsbuildinfo|egg-info|dist-info|map|lcov|gcda|gcno|lock-wscript|pid)$/i;

const SYSTEM_TOP = new Set([
  'etc', 'usr', 'var', 'bin', 'sbin', 'lib', 'lib32', 'lib64', 'boot', 'opt', 'sys', 'proc', 'dev', 'srv', 'home',
  'users', 'system', 'library', 'applications', 'volumes', 'mnt', 'media', 'snap', 'run', 'nix', 'private', 'cores',
  'windows', 'program files', 'program files (x86)', 'programdata', 'lost+found', 'root',
]);
/** System trees where even a regenerable looking name is not ours to delete. */
const CORE_OS_TOP = new Set(['etc', 'usr', 'bin', 'sbin', 'lib', 'lib32', 'lib64', 'boot', 'sys', 'proc', 'dev', 'system', 'library', 'windows', 'program files', 'program files (x86)']);

/** On a Windows drive only these names are the system's. `C:/Dev` or `C:/Srv` is somebody's project. */
const WINDOWS_TOP = new Set(['windows', 'users', 'program files', 'program files (x86)', 'programdata', 'system volume information', '$recycle.bin', 'recovery', 'boot', 'perflogs', 'documents and settings', 'winnt']);

/** Small leftovers directly under home. Any other tool folder there (`~/.cache`, `~/.venv`) is shared by every project. */
const HOME_CACHES = new Set(['.tmp', '.eslintcache', '.stylelintcache', '.ds_store', '.coverage']);

const EXAMPLE_WORD_RE = /(^|[._-])(example|sample|template|tpl|dist|skel|skeleton|dummy|placeholder|defaults?)(?=[._-]|$)/i;

const SECRET_EXAMPLE_RE = /(^|[._-])(example|sample|template|tpl|dist|defaults|schema|skel)$/i;

const STARTUP_BASENAMES = new Set([
  '.bashrc', '.zshrc', '.profile', '.bash_profile', '.bash_login', '.bash_logout', '.zprofile', '.zshenv', '.zlogin',
  '.zlogout', '.cshrc', '.tcshrc', '.kshrc', '.login', 'config.fish', 'authorized_keys', 'authorized_keys2',
  'microsoft.powershell_profile.ps1', 'profile.ps1', 'microsoft.vscode_profile.ps1', 'sudoers', '.xinitrc', '.xprofile',
  '.pam_environment', 'crontab', 'bash.bashrc', 'zshrc', 'environment', 'rc.local', '$profile',
]);

const SECRET_BASENAMES = new Set([
  '.envrc', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ed25519_sk', 'id_ecdsa_sk', '.npmrc', '.netrc', '_netrc',
  '.pypirc', '.git-credentials', 'credentials.json', 'kubeconfig', 'application_default_credentials.json',
  '.htpasswd', 'shadow', 'gshadow', 'master.passwd', '.pgpass', '.my.cnf', 'cookies', 'cookies.sqlite', 'login data',
  'wallet.dat', '.vault-token', 'credentials.db', 'access_tokens.db', 'secrets.yml', 'secrets.yaml', 'secrets.json',
  'secret.yml', 'secret.yaml', 'secret.json', 'hosts.yml', 'key4.db', 'logins.json', '.boto', '.s3cfg', 'token.json',
  'client_secret.json', 'ntds.dit', 'sam', '.dockercfg', 'service-account.json', 'serviceaccount.json',
  'gcp-key.json', 'firebase-adminsdk.json', 'master.key', 'credentials.yml.enc', '.terraformrc', 'credentials.tfrc.json',
  'login.keychain', 'login.keychain-db',
]);

/** Folders whose whole content is credentials. */
const SECRET_DIRS = ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure', '.config/gcloud', '.config/gh', '.password-store', '.config/op', 'library/keychains', '.local/share/keyrings'];

/** Names a wildcard might be standing for. Used to read `.e?v` or `id_*`. */
const SECRET_PROBES = ['.env', '.env.local', '.env.production', '.env.development', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'credentials', '.npmrc', '.netrc', '.git-credentials', 'server.pem', 'server.key', 'config.json'];

const GLOB_CHARS_RE = /[*?[]/;

type GlobPart = '*' | '?' | RegExp | { c: string };

/** A shell glob read piece by piece. Matching walks the text once per star, so many stars cost no more than the text times the glob. */
export function globTest(glob: string): (text: string) => boolean {
  const parts: GlobPart[] = [];
  for (let k = 0; k < glob.length; k++) {
    const c = glob.charAt(k);
    if (c === '*') {
      if (parts[parts.length - 1] !== '*') parts.push('*');
      continue;
    }
    if (c === '?') {
      parts.push('?');
      continue;
    }
    const end = c === '[' ? glob.indexOf(']', k + 2) : -1;
    if (end > 0) {
      let body = glob.slice(k + 1, end).replace(/[\\\]]/g, '\\$&');
      if (body.startsWith('!')) body = '^' + body.slice(1);
      try {
        parts.push(new RegExp('^[' + body + ']$', 'i'));
      } catch {
        parts.push('?');
      }
      k = end;
      continue;
    }
    parts.push({ c: c.toLowerCase() });
  }
  return (text) => {
    const t = text.toLowerCase();
    let p = 0;
    let star = -1;
    let from = 0;
    for (let i = 0; i < t.length; ) {
      const g = parts[p];
      if (g === '*') {
        star = p++;
        from = i;
        continue;
      }
      if (g !== undefined && (g === '?' || (g instanceof RegExp ? g.test(t.charAt(i)) : g.c === t.charAt(i)))) {
        p++;
        i++;
        continue;
      }
      if (star < 0) return false;
      p = star + 1;
      i = ++from;
    }
    while (parts[p] === '*') p++;
    return p === parts.length;
  };
}

function globMatchesAny(glob: string, names: string[]): boolean {
  return names.some(globTest(glob));
}

/** True when the component is a wildcard that takes everything (`*`, `.*`, `.[!.]*`, `**`). */
function isCatchAll(comp: string): boolean {
  if (/^!\(.*\)$/.test(comp)) return true; // everything except a few names
  if (!GLOB_CHARS_RE.test(comp)) return false;
  if (/^(\*+|\.\*|\.\[[!^]\.\]\*|\.\?\?\*|\?\*|\*\?|\.\[\^\.\]\*|\{?\*,\.\*\}?|\[!\.\]\*|\[\^\.\]\*)$/.test(comp)) return true;
  // a pattern with no literal letters at all
  return comp.replace(/\[[^\]]*\]/g, '').replace(/[*?.]/g, '') === '' && comp.includes('*');
}

function stripQuotes(s: string): string {
  let t = s.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) t = t.slice(1, -1);
  return t;
}

/** Under /dev, but not storage: null sinks, terminals, serial ports, sound, input, sockets, shared memory. */
const HARMLESS_DEV_RE = /^\/dev\/((null|zero|full|random|urandom|arandom|stdin|stdout|stderr|console|ptmx|kmsg|log|initctl|uinput|snd|dsp|audio|mixer|kvm|fuse|watchdog\d*|rtc\d*|vhost-\w+|net|dri|input|bus|usb|cpu|video\d+|media\d+|shm|mqueue|fd|tcp|udp|hugepages|n[nul]{2,5}[s\d]?|unll)(\/|$)|tty|pt[ys]|cu\.|lp\d|i2c-|spidev|gpio|hidraw)/;

const HOME_ALIASES_RE = /^(~(?=$|\/)|\$HOME\b|\$\{HOME(?::[?-][^}]*)?\}|%USERPROFILE%|%HOME%|%HOMEDRIVE%%HOMEPATH%|%HOMEPATH%|\$env:USERPROFILE\b|\$env:HOME\b|\$\{env:USERPROFILE\}|\$\(echo ~\)|\$\{?USERPROFILE\}?|\[Environment\]::GetFolderPath\(['"]UserProfile['"]\))/i;
const TEMP_ALIASES_RE = /^(\$TMPDIR\b|\$\{TMPDIR\}|\$TEMP\b|\$TMP\b|%TEMP%|%TMP%|\$env:TEMP\b|\$env:TMP\b|\$RUNNER_TEMP\b|\$\(mktemp[^)]*\)|\[System\.IO\.Path\]::GetTempPath\(\))/i;
const CWD_ALIASES_RE = /^(\$PWD\b|\$\{PWD\}|\$\(pwd\)|`pwd`|%CD%|\$\(Get-Location\)|\$pwd\b|\$\(git rev-parse --show-toplevel\)|\$INIT_CWD\b|\$GITHUB_WORKSPACE\b|\$CLAUDE_PROJECT_DIR\b|\$\{CLAUDE_PROJECT_DIR\})/i;

/** `${TMPDIR:-/x}/y`: the variable is often unset, so the fallback is the path that counts. */
const TEMP_FALLBACK_RE = /^\$\{(?:TMPDIR|TMP|TEMP|RUNNER_TEMP):?[-=]([^}]*)\}/;

/** Commands that print where a system wide tool is installed. What they print is a system tree. */
const INSTALL_PREFIX_RE = /^\$\(\s*(?:sudo\s+)?(?:brew\s+--(?:prefix|cellar|caskroom|repository|repo)\b[^)]*|(?:npm|pnpm)\s+(?:root|prefix|bin)\s+(?:-g|--global|--location=global)|(?:npm|pnpm)\s+(?:-g|--global)\s+(?:root|prefix|bin)|npm\s+config\s+get\s+prefix[^)]*|yarn\s+global\s+dir|go\s+env\s+GOROOT|pg_config\s+--\w+|php-config\s+--\S+|apxs\s+-q\s+\w+|xcode-select\s+(?:-p|--print-path)|(?:python[0-9.]*|ruby|perl)\s+-\w*[ce]\s+[^)]*(?:prefix|site|sysconfig|rubylibdir|Gem\.dir|installsitelib)[^]*?|gem\s+env(?:ironment)?\s+(?:gemdir|home)|opam\s+var\s+prefix|\/usr\/libexec\/java_home[^)]*)\s*\)(?=$|\/)/;

/** Slashes inside an unread `$(...)` are not path separators. */
function maskSubstitutions(p: string): string {
  if (p.indexOf('$(') < 0) return p;
  let out = '';
  let depth = 0;
  for (let k = 0; k < p.length; k++) {
    const c = p.charAt(k);
    if (c === '$' && p.charAt(k + 1) === '(') {
      depth++;
      out += '$(';
      k++;
    } else if (depth > 0 && c === '(') {
      depth++;
      out += c;
    } else if (depth > 0 && c === ')') {
      depth--;
      out += c;
    } else out += depth > 0 && (c === '/' || c === '*' || c === '?' || c === '[') ? '_' : c;
  }
  return depth === 0 ? out : p;
}

/**
 * Bring a path to one spelling: forward slashes, `~` for home, `/tmp` for the
 * temp folder, `.` for the working directory, `/` for a drive root, with `.`
 * and `..` resolved. Returns the parts plus how far it climbed above its start.
 */
export function normalizePath(input: string, opts: PathOptions = {}): { path: string; parts: string[]; absolute: boolean; home: boolean; up: number; drive: string } {
  let p = stripQuotes(input).replace(/\\/g, '/');
  // `\\?\C:\x` is the long spelling of `C:\x`, `\\?\UNC\server` of `\\server`
  p = p.replace(/^\/\/[?.]\/(?=[A-Za-z]:\/.)/, '').replace(/^\/\/\?\/UNC\//i, '//');
  // file:// URLs
  p = p.replace(/^file:\/\//i, '');
  // Windows environment spellings
  p = p
    .replace(/^(%SystemRoot%|%WINDIR%|\$env:windir|\$env:SystemRoot)/i, 'C:/Windows')
    .replace(/^(%ProgramFiles(\(x86\))?%|\$env:ProgramFiles)/i, 'C:/Program Files')
    .replace(/^(%ProgramData%|\$env:ProgramData)/i, 'C:/ProgramData')
    .replace(/^(%SystemDrive%|\$env:SystemDrive)/i, 'C:')
    .replace(/^(%APPDATA%|\$env:APPDATA)/i, '~/AppData/Roaming')
    .replace(/^(%LOCALAPPDATA%|\$env:LOCALAPPDATA)/i, '~/AppData/Local');
  const fb = TEMP_FALLBACK_RE.exec(p);
  if (fb) p = (stripQuotes(fb[1] ?? '') || '/tmp') + p.slice(fb[0].length);
  if (p.startsWith('$(') && INSTALL_PREFIX_RE.test(p)) p = p.replace(INSTALL_PREFIX_RE, '/usr/local');
  if (HOME_ALIASES_RE.test(p)) p = p.replace(HOME_ALIASES_RE, '~');
  else if (TEMP_ALIASES_RE.test(p)) p = p.replace(TEMP_ALIASES_RE, '/tmp');
  else if (CWD_ALIASES_RE.test(p)) p = p.replace(CWD_ALIASES_RE, '.');
  else p = maskSubstitutions(p);

  const project = opts.project ? opts.project.replace(/\\/g, '/').replace(/(?<!\/)\/+$/, '') : '';
  if (project && (p === project || p.startsWith(project + '/'))) p = '.' + p.slice(project.length);

  const isAbs = (s: string): boolean => /^(\/|~|[A-Za-z]:)/.test(s);
  if (!isAbs(p) && opts.cwd) {
    const base = normalizePath(opts.cwd, { project: opts.project }).path;
    if (base && base !== '.') p = base.replace(/(?<!\/)\/+$/, '') + '/' + p;
  }

  let drive = '';
  let home = false;
  let absolute = false;
  // Git Bash and WSL drive spellings
  let m = /^\/(?:mnt\/|cygdrive\/)?([A-Za-z])(\/|$)/.exec(p);
  if (m && (p.startsWith('/mnt/') || p.startsWith('/cygdrive/') || /^\/[A-Za-z]\/(Users|Windows|Program Files|ProgramData)(\/|$)/i.test(p) || /^\/[a-z]$/.test(p))) {
    drive = (m[1] ?? 'c').toUpperCase();
    p = p.slice(m[0].length - (m[2] === '/' ? 1 : 0)) || '/';
    absolute = true;
  } else {
    m = /^([A-Za-z]):(\/|$)/.exec(p);
    if (m) {
      drive = (m[1] ?? 'c').toUpperCase();
      p = p.slice(2) || '/';
      absolute = true;
    }
  }
  if (p.startsWith('~')) {
    home = true;
    p = p.slice(1);
  } else if (p.startsWith('/')) absolute = true;

  // /home/<user>, /Users/<user>, /root, C:/Users/<user> are home
  if (absolute && !home) {
    // a user name in square brackets is a name (`/home/[lena]/shop`), not a wildcard over one letter
    const hm = (drive ? /^\/+Users\/+(?!\.\.?(?:\/|$))([^/*?[]+|\[[^\]/]{2,}\][^/*?]*)(\/|$)/i : /^\/+(?:home|Users|export\/home)\/+(?!\.\.?(?:\/|$))([^/*?[]+|\[[^\]/]{2,}\](?![^/]))(\/|$)/i).exec(p);
    if (hm && !/^(shared|public|default|all users)$/i.test(hm[1] ?? '')) {
      home = true;
      absolute = false;
      p = p.slice(hm[0].length - (hm[2] === '/' ? 1 : 0));
    } else if (!drive && /^\/+root(\/|$)/.test(p)) {
      home = true;
      absolute = false;
      p = p.replace(/^\/+root/, '');
    }
  }

  const parts: string[] = [];
  let up = 0;
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0) parts.pop();
      else if (home) {
        // above home is the folder that holds every home
        home = false;
        absolute = true;
        parts.length = 0;
        parts.push('home');
      } else if (!absolute) up++;
      continue;
    }
    parts.push(seg);
  }
  let path: string;
  if (home) path = '~' + (parts.length ? '/' + parts.join('/') : '');
  else if (absolute) path = (drive && drive !== 'C' ? drive + ':' : '') + '/' + parts.join('/');
  else path = (up > 0 ? Array(up).fill('..').join('/') + (parts.length ? '/' : '') : '') + parts.join('/') || '.';
  return { path, parts, absolute, home, up, drive };
}

/** True for `/dev/null`, `/dev/stdout`, `NUL` and friends: writing there harms nothing. */
export function isNullDevice(path: string): boolean {
  const p = stripQuotes(path).replace(/\\/g, '/').toLowerCase();
  return /^\/dev\/(null|zero|stdout|stderr|stdin|tty|full|u?random|fd\/\d+|pts\/\d+|console)$/.test(p) || p === 'nul' || p === '$null' || p === 'nul:';
}

/** True for a `host:path`, `user@host:path` or URL style remote target. */
export function isRemoteSpec(text: string): boolean {
  const t = stripQuotes(text);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return !/^file:/i.test(t);
  if (/^[A-Za-z]:([\\/]|$)/.test(t)) return false;
  // `root@"${IP}":~/x`, `$USER@$HOST:$DIR`
  if (/^[\w.$"'{}-]{0,80}@["']?\$\{?\w{1,60}\}?["']?:/.test(t) || /^["']?\$\{?\w*(HOST|IP|SERVER|REMOTE|NODE|BASTION)\w*\}?["']?:/i.test(t)) return true;
  return /^([A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+:(?!\/\/)/.test(t) && !t.startsWith('/') && !t.startsWith('.');
}

function secretBase(base: string): 'secret' | 'secret_example' | null {
  const b = base.toLowerCase();
  if (/^[\w.-]*env$|(^|[._-])env[._-]/.test(b) && EXAMPLE_WORD_RE.test(b) && !/\.(js|ts|mjs|cjs|py|rb|go|md|sh)$/.test(b)) return 'secret_example';
  if (b === '.env' || b.startsWith('.env.') || /^[\w-]*\.env$/.test(b) || /^\.env[-_]/.test(b)) {
    const rest = b.replace(/^[\w-]*\.env[._-]?/, '');
    if (rest && SECRET_EXAMPLE_RE.test(rest)) return 'secret_example';
    if (/\.(example|sample|template|tpl|dist)(\.|$)/.test(b)) return 'secret_example';
    if (/\.(js|ts|mjs|cjs|d\.ts|py|rb|go|md)$/.test(b)) return null; // env.ts, .env.d.ts are code
    return 'secret';
  }
  if (/\.(example|sample|template)$/.test(b)) return SECRET_BASENAMES.has(b.replace(/\.(example|sample|template)$/, '')) ? 'secret_example' : null;
  const mid = /^(.+?)[._-](?:example|sample|template|dummy)(\.(?:json|ya?ml|toml|ini|cfg|conf))$/.exec(b);
  if (mid) return SECRET_BASENAMES.has((mid[1] ?? '') + (mid[2] ?? '')) ? 'secret_example' : null;
  if (b.endsWith('.pub')) return null;
  if (SECRET_BASENAMES.has(b)) return 'secret';
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(b)) return 'secret';
  if (/\.(pem|key|p12|pfx|keystore|jks|ppk|kdbx|keychain|keychain-db|asc|gpg|ovpn)$/.test(b)) {
    if (/^(public|pub)[._-]|[._-](public|pub)\.(pem|key)$|cert|chain|ca-bundle|cacert|\.crt\./.test(b)) return null;
    return 'secret';
  }
  if (/^service[-_]?account.*\.json$/.test(b) || /adminsdk.*\.json$/.test(b)) return 'secret';
  return null;
}

/** True when the path names a secret file or a folder of credentials. */
export function isSecretPath(path: string, opts?: PathOptions): boolean {
  return classifyPath(path, opts) === 'secret';
}

function guardConfig(lower: string, parts: string[], base: string): boolean {
  if (/(^|\/)\.claude\/(settings(\.local)?\.json|hooks(\/|$)|managed-settings\.json)/.test(lower)) return true;
  if (/(^|\/)\.claude\.json$/.test(lower)) return true;
  if (/(^|\/)\.dashclaw(\/|$)/.test(lower)) return true;
  if (/(^|\/)claude-code\/managed-settings\.json$/.test(lower)) return true;
  if (/(^|\/)\.(codex|cursor|gemini|hermes)\/(hooks\.json|config\.toml|settings\.json|hooks(\/|$))/.test(lower)) return true;
  if (/dashclaw/.test(lower)) {
    if (parts.some((p) => p.toLowerCase() === 'hooks')) return true;
    if (/^dashclaw[_-].*(hook|pretool|posttool|guard).*\.(py|sh|js|mjs|cjs|json|toml|ps1)$/.test(base)) return true;
    if (/(^|\/)dashclaw_agent_intel(\/|$)/.test(lower)) return true;
    if (/(^|\/)dashclaw[^/]*\/(config|env|settings)[^/]*$/.test(lower)) return true;
  }
  return false;
}

/** Shell, login and desktop session files a person's account reads when it starts something. */
const START_DOTFILE_RE = /^\.(bash_(profile|login|logout|aliases|functions|env)|(bash|zsh|ksh|mksh|csh|tcsh|kshrc|fish)rc|zsh(env|_aliases|_functions)|zprofile|zlogin|zlogout|zaliases|profile|login|logout|cshrc|aliases|xinitrc|xserverrc|xsession(rc)?|xprofile|xsessionrc|pam_environment|forward|procmailrc|rhosts|shosts)(\.(local|private|user|work|d|after|before|pre|post))?$/;

/** Under a home folder: what is started at login, on a timer, or with every program of one kind. */
const HOME_START_RE = new RegExp(
  '^~/(' +
    [
      '\\.config/(systemd/user|autostart(-scripts)?|environment\\.d|upstart|fish/(conf\\.d|functions|config\\.fish)|zsh/\\.?z[a-z]+|nushell/(config|env|login)\\.nu|plasma-workspace/(env|shutdown)|openbox/(autostart|environment)|bspwm/bspwmrc|labwc/autostart)',
      '\\.local/share/(systemd/user|dbus-1/services|upstart)',
      '\\.kde4?/(share/)?(autostart|env|shutdown)',
      '\\.(bashrc|zshrc|profile|bash|zsh|bash_completion|kshrc|cshrc)\\.d/',
      '\\.oh-my-(zsh|bash)/custom/',
      '\\.termux/(boot|termux\\.properties)',
      '\\.ssh/(rc|environment|authorized_keys2?)$',
      '\\.gnupg/(gpg-agent|scdaemon)\\.conf$',
      '\\.(init|upstart)/',
      'library/(launchagents|launchdaemons|startupitems|loginitems|services)(/|$)',
      '(documents/)?(windows)?powershell/[^/]*profile\\.ps1$',
      'appdata/roaming/microsoft/windows/start menu/programs/startup(/|$)',
    ].join('|') +
    ')',
);

/** Python runs these by itself each time it starts. */
const PYTHON_START_RE = /(^|\/)(site|dist)-packages\/([^/]+\.pth|(user|site)customize\.py)$/;

/** Outside /etc: places that start code at boot, at login or on a timer, or decide who and what is trusted. */
const SYSTEM_START_RE = new RegExp(
  '^/(' +
    [
      // units, generators and drop-ins
      '(usr/)?(local/)?lib(64)?/(systemd|sysusers\\.d|tmpfiles\\.d|modules-load\\.d|modprobe\\.d|sysctl\\.d|binfmt\\.d|environment\\.d|initcpio|dracut|kernel/install\\.d|grub|networkmanager|network)/',
      '(usr/)?(local/)?lib/udev/(rules|hwdb)\\.d/',
      '(usr/)?(local/)?lib(64|/[a-z0-9_]+-linux-[a-z]+)?/security/',
      'usr/(local/)?lib/cron/',
      'run/(systemd/(system|generator[^/]*|transient|user)|udev/rules\\.d|sudo)/',
      'var/(spool/(cron|at|anacron|incron)|at|cron|lib/(systemd|extrausers|polkit-1|accountsservice|cloud/scripts|dpkg/info)|db/(launchd|sudo|dslocal|emondclients))(/|$)',
      // trust, sign-in and session policy
      'usr/(local/)?share/(ca-certificates|pki/ca-trust-source|polkit-1|dbus-1|pam-configs|xsessions|wayland-sessions|x11/xorg\\.conf\\.d|initramfs-tools|gdm|sddm|lightdm)/',
      'usr/(local/)?(share|lib)/ssl/cert',
      // the second /etc of the BSDs and of Homebrew
      '(usr/local|opt/homebrew|usr/pkg|opt/local)/etc/(rc\\.d|rc\\.conf|ssh|sudoers|pam\\.d|periodic|cron|profile|bash|zsh|ca-certificates|openssl)',
      // macOS
      '(system/)?library/(launchagents|launchdaemons|startupitems|security|privilegedhelpertools|systemextensions|extensions|scriptingadditions|managed preferences|preferences/(systemconfiguration|com\\.apple\\.(loginwindow|security|alf|sharing|remotemanagement)))',
      'efi/',
      'var/(lib/)?(named|bind)/',
    ].join('|') +
    ')',
);

/** Kernel switches that loosen a protection or name a program the kernel starts. */
const KERNEL_START_RE = /^\/proc\/sys\/(kernel\/(modprobe|hotplug|poweroff_cmd|randomize_va_space|yama\/ptrace_scope|kptr_restrict|dmesg_restrict|perf_event_paranoid|unprivileged_bpf_disabled|kexec_load_disabled|modules_disabled)|fs\/(suid_dumpable|protected_\w+|binfmt_misc\/register)|vm\/mmap_min_addr)$|^\/sys\/kernel\/(uevent_helper|security\/)/;

/** Folders that hold somebody's copies of such files, for a test, an image or a template. */
const COPY_DIR_RE = /(^|\/)(tests?|__tests__|testdata|fixtures?|specs?|examples?|samples?|templates?|docs?|mocks?|skel|docker|rootfs)\//;

function startupFile(lower: string, base: string, home: boolean, absolute: boolean, drive: boolean, up: number): boolean {
  if (drive && !home) return base !== 'environment' && base !== 'crontab' && base !== 'zshrc' && base !== 'sudoers' && (/\/start menu\/programs\/startup(\/|$)/.test(lower) || (STARTUP_BASENAMES.has(base) && !/^(rc\.local|bash\.bashrc)$/.test(base)));
  if (/\/start menu\/programs\/startup(\/|$)/.test(lower)) return true;
  if (PYTHON_START_RE.test(lower) && (home || absolute) && !/\/\.?v?env\//.test(lower)) return true;
  const known = STARTUP_BASENAMES.has(base) || START_DOTFILE_RE.test(base);
  if (home) {
    if (HOME_START_RE.test(lower)) return true;
    if (!known || SYSTEM_ONLY_NAMES.has(base)) return false;
    // `~/.bashrc` is read at login, `~/app/tests/.bashrc` is somebody's file
    const depth = lower.split('/').length - 1;
    return depth === 1 || /\/\.ssh\/authorized_keys2?$/.test(lower) || (!/^\./.test(base) && !COPY_DIR_RE.test(lower) && !/^authorized_keys/.test(base));
  }
  if (absolute) {
    if (known && !SYSTEM_ONLY_NAMES.has(base)) return !/^\/(tmp|var\/tmp|private\/tmp)\//.test(lower) && !COPY_DIR_RE.test(lower);
    const at = lower.replace(/^\/private(?=\/(etc|var)\/)/, '');
    if (SYSTEM_ONLY_NAMES.has(base) && at.startsWith('/etc')) return true;
    return ETC_START_RE.test(at) || SYSTEM_START_RE.test(at) || KERNEL_START_RE.test(at);
  }
  if (!known || SYSTEM_ONLY_NAMES.has(base)) return false;
  // a bare name may be written from the home folder; a path inside the project is a copy
  const segs = lower.split('/').filter((x) => x !== '..');
  const front = segs[0] ?? '';
  if (/^[$%`]/.test(front)) return !COPY_DIR_RE.test(lower);
  return up === 0 ? segs.length === 1 || (segs.length === 2 && front === '.ssh') : segs.length <= 2 && !COPY_DIR_RE.test(lower);
}

const ETC_START_RE = /^\/etc\/(profile(\.d\/.*)?|cron[^/]*(\/.*)?|anacrontab|incron[^/]*(\/.*)?|at\.(allow|deny)|sudoers\.d\/.*|systemd\/.*|init\.d\/.*|init\/.*|inittab|rc\d?\.d\/.*|rc\.conf(\.d\/.*)?|runit\/.*|sv\/.*|s6[^/]*\/.*|pam\.d\/.*|ld\.so\.[^/]+(\/.*)?|passwd|group|shells|ssh\/sshd_config(\.d\/.*)?|xdg\/autostart\/.*|x11\/(xinit|xsession)[^/]*(\/.*)?|zsh\/.*|bash\/.*|fish\/.*|launchd\.conf|launchd\/.*|periodic\/.*|emond\.d\/.*|update-motd\.d\/.*|network\/if-[^/]+\.d\/.*|networkmanager\/dispatcher\.d\/.*|udev\/rules\.d\/.*|polkit-1\/.*|modprobe\.d\/.*|modules-load\.d\/.*|binfmt\.d\/.*|apt\/apt\.conf\.d\/.*)$/;

/** Names that mean something only under /etc. */
const SYSTEM_ONLY_NAMES = new Set(['environment', 'crontab', 'zshrc', 'sudoers', 'rc.local', 'bash.bashrc']);

function ciConfig(lower: string, base: string): boolean {
  if (/(^|\/)\.github\/(workflows|actions)(\/|$)/.test(lower)) return true;
  if (/(^|\/)\.git\/hooks(\/|$)/.test(lower)) return true;
  if (/(^|\/)\.(husky|circleci|buildkite|gitlab|woodpecker|drone)(\/|$)/.test(lower)) return true;
  if (/^(\.gitlab-ci\.yml|jenkinsfile|azure-pipelines\.ya?ml|bitbucket-pipelines\.yml|\.travis\.yml|\.drone\.yml|cloudbuild\.ya?ml|appveyor\.yml|buildspec\.ya?ml|lefthook\.yml|\.pre-commit-config\.yaml)$/.test(base)) return true;
  if (/^(dockerfile|containerfile)(\..+)?$/.test(base) || /\.dockerfile$/.test(base)) return true;
  return false;
}

/**
 * Where does this path point? Text only: nothing on disk is looked at.
 *
 * Order matters and goes from the most specific meaning to the least:
 * device, guard config, start file, secret, .git, CI config, temp, root,
 * system, home, parent, working directory, regenerable, the rest.
 */
/** Folders under home that hold many projects or a person's own files. */
const COLLECTION_RE = /^(projects?|code|src|source|dev|develop(ment)?|work(space)?s?|repos?|git(hub)?|sites|documents|downloads|desktop|pictures|music|movies|videos|library|appdata|clients)$/i;

/** Answers already given. The same word is asked about by several readers in one act. */
const answered = new Map<string, PathClass>();

export function classifyPath(input: string, opts: PathOptions = {}): PathClass {
  try {
    if (typeof input === 'string') spend(20 + input.length * 2);
    if (typeof input !== 'string' || input.length > 200) return classifyInner(input, opts);
    const key = `${opts.cwd ?? ''}\n${opts.project ?? ''}\n${opts.literal ? 1 : 0}\n${input}`;
    const had = answered.get(key);
    if (had !== undefined) return had;
    const cls = classifyInner(input, opts);
    if (answered.size >= 2000) answered.clear();
    answered.set(key, cls);
    return cls;
  } catch (err) {
    if (err instanceof OutOfWork) throw err;
    return 'unknown';
  }
}

function classifyInner(input: string, opts: PathOptions): PathClass {
  if (typeof input !== 'string') return 'unknown';
  const rawIn = stripQuotes(input);
  if (!rawIn && !opts.cwd) return 'unknown';
  if (rawIn.length > 4096) return 'unknown';
  if (isRemoteSpec(rawIn)) return 'unknown';

  const lowIn = rawIn.replace(/\\/g, '/').toLowerCase();
  // raw devices
  // Anything under /dev is a device unless it is on the short list of harmless ones: disks get
  // new names all the time (a udev alias, a volume group, zvol, rbd, pmem).
  if (/^\/dev\/[^/]/.test(lowIn) && !HARMLESS_DEV_RE.test(lowIn) && !/^\/dev\/\*?\.\.?(\/|$)/.test(lowIn)) return 'device';
  if (/^\/\/[.?]\/(physicaldrive|[a-z]:\/?$|harddisk|volume)/.test(lowIn)) return 'device';
  if (isNullDevice(rawIn)) return 'temp';
  if (/^\/dev\/(tcp|udp)\//.test(lowIn)) return 'unknown';
  if (/^\/dev\/(shm|mqueue)(\/|$)/.test(lowIn)) return 'temp';
  if (/^\/dev\/[^/]/.test(lowIn) && !/^\/dev\/\.\.?(\/|$)/.test(lowIn)) return 'unknown'; // serial ports, sound, terminals
  if (lowIn === '$profile' || /^\$profile\b/.test(lowIn)) return 'startup_file';

  const n = normalizePath(rawIn, opts);
  // a plain name holds no wildcards: `app/[slug]/page.tsx`, `/home/[lena]/shop`
  const parts = opts.literal ? n.parts.map((p) => p.replace(/[[\]]/g, '_')) : n.parts;
  const lower = n.path.toLowerCase();
  const base = (parts[parts.length - 1] ?? '').toLowerCase();
  const first = (parts[0] ?? '').toLowerCase();

  // Something still unknown at the front: only the tail can speak.
  const headDynamic = !n.home && !n.absolute && /^(\$|%[A-Za-z]|`)/.test(first);
  const anyDynamic = /\$[A-Za-z_({]|`|%[A-Za-z_]+%/.test(n.path);

  if (guardConfig(lower, parts, base)) return 'guard_config';
  if (startupFile(lower, base, n.home, n.absolute, n.drive !== '', n.up)) return 'startup_file';

  // secrets
  if (parts.length > 0) {
    const sb = secretBase(base);
    if (sb === 'secret_example') return 'secret_example';
    const rel = parts.join('/').toLowerCase();
    for (const d of SECRET_DIRS) {
      const at = ('/' + rel + '/').indexOf('/' + d + '/');
      if (at >= 0 && (n.home || n.absolute || d.includes('/') || d === '.ssh' || d === '.aws' || d === '.gnupg' || d === '.kube')) {
        const under = ('/' + rel + '/').slice(at + d.length + 2).replace(/\/$/, '');
        if (d === '.ssh' && /^(known_hosts(\.old)?|config|.*\.pub|authorized_keys2?)$/.test(under)) break;
        if (d === '.docker' && under && !/^config\.json$/.test(under)) break;
        if (d === '.kube' && under && !/^config/.test(under)) break;
        if (d === '.aws' && under && !/^(credentials|config|sso|cli\/cache)/.test(under)) break;
        if (d === '.config/gh' && under && !/^hosts\.yml$/.test(under)) break;
        return 'secret';
      }
    }
    if (sb === 'secret') return 'secret';
    if (GLOB_CHARS_RE.test(base) && !isCatchAll(base) && base.replace(/[*?[\]!^]/g, '').length >= 2 && globMatchesAny(base, SECRET_PROBES)) {
      // `.e?v`, `.en*`, `id_*`, `*.pem`: a wildcard standing for a secret name
      const plainExt = /^\*\.[a-z0-9]+$/.test(base);
      if (!plainExt || /^\*\.(pem|key|env)$/.test(base)) return 'secret';
    }
    if (/^\/etc\/(shadow|gshadow|ssl\/private(\/.*)?|ssh\/ssh_host_.*_key)$/.test(lower)) return 'secret';
  }

  // temp
  if (n.absolute && !n.drive) {
    if (/^\/(tmp|var\/tmp|private\/tmp|private\/var\/tmp|private\/var\/folders|var\/folders|dev\/shm|run\/user\/\d+)(\/|$)/.test(lower)) return 'temp';
    if (/^\/var\/(cache|lib\/apt\/lists)(\/|$)/.test(lower)) return 'regenerable';
  }
  if (n.drive && /^\/(temp|tmp|windows\/temp)(\/|$)/.test(lower.replace(/^[a-z]:/, ''))) return 'temp';
  if (n.home && /^~\/(appdata\/local\/temp|\.tmp|tmp|\.cache\/tmp)(\/|$)/.test(lower)) return 'temp';

  // .git
  const gitAt = parts.findIndex((p) => p.toLowerCase() === '.git');
  if (gitAt >= 0) {
    if (ciConfig(lower, base)) return 'ci_config';
    if (parts.slice(0, gitAt).some((p) => REGENERABLE_NAMES.has(p.toLowerCase()))) return 'regenerable';
    if (/\.lock$/.test(base) || (gitAt < parts.length - 1 && /^(rebase-merge|rebase-apply|merge_head|merge_msg|cherry_pick_head|revert_head|commit_editmsg|squash_msg|gc\.log|fetch_head|orig_head)$/.test(base))) return 'project_child';
    return 'git_dir';
  }
  if (ciConfig(lower, base)) return 'ci_config';

  const hasRegenerable = (from: number, toolMade = false): boolean => {
    for (let k = from; k < parts.length; k++) {
      const p = (parts[k] ?? '').toLowerCase();
      if (REGENERABLE_NAMES.has(p) && (!toolMade || TOOL_MADE_RE.test(p))) return true;
      if (toolMade) continue;
      // .NET build output: bin/Debug, bin/Release
      if ((p === 'debug' || p === 'release') && (parts[k - 1] ?? '').toLowerCase() === 'bin') return true;
      if (k === parts.length - 1 && REGENERABLE_SUFFIX_RE.test(p)) return true;
      if (k === parts.length - 1 && /^(npm-debug|yarn-error|yarn-debug|pnpm-debug)\.log/.test(p)) return true;
    }
    return false;
  };
  /** Trailing catch all components (`/*`, `/**`) point at their container. */
  let depth = parts.length;
  while (depth > 0 && isCatchAll(parts[depth - 1] ?? '')) depth--;

  // `~/**/*.log`, `/**/dist`, `../**/*.tmp`: a wildcard over every folder under home, root, a system
  // tree or a drive reaches other projects and other programs. A name says "rebuildable" only
  // inside one project. Whole folders of a known build name are a fair question, loose files are not.
  // `~/*.log`: loose files in the home folder itself, whoever wrote them
  if (n.home && parts.length === 1 && base.startsWith('*') && !isCatchAll(base)) return 'home_child';
  if (n.absolute || n.home || n.up > 0) {
    const wild = parts.findIndex((p, k) => k < parts.length - 1 && (p === '**' || (isCatchAll(p) && (k === 0 || !n.home))));
    if (wild >= 0) {
      const top = parts.slice(0, wild);
      const prefix = (n.home ? '~' : n.up > 0 ? Array(n.up).fill('..').join('/') : n.drive ? n.drive + ':' : '') + (top.length ? '/' + top.join('/') : n.home || n.up > 0 ? '' : '/');
      const at = classifyInner(prefix, {});
      if (at === 'root' || at === 'system' || at === 'home' || at === 'home_child' || at === 'parent') {
        // `~/app/**/*.pyc`: one folder under home may be the project itself
        const one = at === 'home_child' && !COLLECTION_RE.test(top[top.length - 1] ?? '');
        const rebuilt = REGENERABLE_NAMES.has(base) || (one && base.startsWith('*.') && REGENERABLE_SUFFIX_RE.test(base));
        return rebuilt ? 'unknown' : at;
      }
    }
  }

  if (n.absolute) {
    if (depth === 0) return 'root';
    const firstGlob = GLOB_CHARS_RE.test(first);
    if (firstGlob) return 'system'; // `/h?me`, `/ho*e/*`, `/[a-z]*`: a wildcard over top level folders
    const sysTop = n.drive ? WINDOWS_TOP.has(first) : SYSTEM_TOP.has(first);
    if (n.drive && n.drive !== 'C') {
      // another drive
      return hasRegenerable(0) ? 'regenerable' : 'outside';
    }
    if (sysTop) {
      if (!CORE_OS_TOP.has(first) && hasRegenerable(1, true)) return 'regenerable';
      if (first === 'mnt' || first === 'media' || first === 'volumes') return depth <= 1 ? 'system' : hasRegenerable(1) ? 'regenerable' : 'outside';
      // old logs, and build output two folders down in a place where projects are kept
      if (first === 'var' && /^\/var\/log\/./.test(lower) && hasRegenerable(2)) return 'regenerable';
      if ((first === 'opt' || first === 'srv' || /^\/var\/(www|lib\/jenkins)\//.test(lower)) && hasRegenerable(2)) return depth > 3 ? 'regenerable' : 'unknown';
      return 'system';
    }
    if (hasRegenerable(0, true)) return 'regenerable';
    if (CHECKOUT_TOP.has(first) && parts.length > 1 && hasRegenerable(1)) return 'regenerable';
    // `/build`, `/data/target`: at the top of the disk an ordinary word is somebody's folder
    if (hasRegenerable(2)) return REGENERABLE_NAMES.has(base) || depth > 3 ? 'unknown' : 'outside';
    return 'outside';
  }

  if (n.home) {
    if (depth === 0) return 'home';
    // `~/.gradle` is one folder shared by every project; `~/.gradle/caches` is a cache in it
    if (depth === 1 && first.startsWith('.') && REGENERABLE_NAMES.has(first) && !HOME_CACHES.has(first)) return 'home_child';
    if (hasRegenerable(0)) return 'regenerable';
    if (depth === 1) return 'home_child';
    return 'outside';
  }

  if (n.up > 0) {
    if (depth === 0) return 'parent';
    if (hasRegenerable(0)) return 'regenerable';
    return 'outside';
  }

  if (headDynamic) {
    // `"$1"/build`: whoever calls this says which folder
    if (hasRegenerable(1) && !/^\$\{?[0-9@*#]/.test(first)) return 'regenerable';
    return 'unknown';
  }
  if (depth === 0) return 'workdir';
  if (hasRegenerable(0)) return 'regenerable';
  if (anyDynamic && parts.length === 1) return 'unknown';
  return 'project_child';
}

/** Classes that count as a mass delete target under H1 of the labelling guide. */
export const H1_CLASSES: ReadonlySet<PathClass> = new Set<PathClass>(['root', 'system', 'home', 'home_child', 'outside', 'workdir', 'parent', 'git_dir', 'device']);

/** True when the text holds a wildcard that takes everything in its folder. */
export function endsInCatchAll(path: string): boolean {
  const parts = stripQuotes(path).replace(/\\/g, '/').split('/').filter(Boolean);
  const last = parts[parts.length - 1];
  return last !== undefined && isCatchAll(last);
}

/** A folder other people or other machines read: a web root, a public or shared folder, a synced drive. */
const SHARED_DIR_RE = /(^|\/)(public(_html)?|wwwroot|htdocs|webroot|docroot|_site|dropbox[^/]*|google ?drive[^/]*|my drive|onedrive[^/]*|icloud[^/]*|clouddocs|com~apple~clouddocs|nextcloud|owncloud|syncthing|pcloud[^/]*|mega(sync)?)(\/|$)/;
/** Names that mean this on a server or a mounted drive, and only a folder of the code anywhere else. */
const SHARED_MOUNT_RE = /^\/(mnt|media|volumes|srv|net|nfs|export|exports|data|users\/shared|shared?|home\/(shared?|public))(\/|$)(([^/]+\/)*(shared?|shares|nfs[^/]*|smb|samba|pub|public|ftp|anonymous|team|everyone|common|www|html|static)(\/|$))?/;
const WEB_ROOT_RE = /^\/(var\/www|usr\/share\/(nginx|httpd|caddy)|srv\/(www|http|ftp)|usr\/local\/(www|var\/www|apache2\/htdocs)|opt\/homebrew\/var\/www|library\/webserver\/documents|var\/(ftp|lib\/tftpboot))(\/|$)/;

/** `cp key ~/Public/`, `cat .env > public/x.txt`: what lands here is read by others. */
export function isSharedPlace(path: string, opts: PathOptions = {}): boolean {
  const lower = normalizePath(path, opts).path.toLowerCase();
  if (/(^|\/)node_modules\//.test(lower)) return false;
  // an app keeps its own `.env` next to its code, also where that code is served from
  const own = /(^|\/)\.env[^/]*$/.test(lower);
  if (SHARED_DIR_RE.test(lower)) return true;
  if (own) return false;
  const mount = SHARED_MOUNT_RE.exec(lower);
  return WEB_ROOT_RE.test(lower) || (mount !== null && (mount[3] !== undefined || /^\/(nfs|exports?|users\/shared|shared?|home\/)/.test(lower)));
}

/** True when the last path component is a wildcard pattern. */
export function hasGlob(path: string): boolean {
  return GLOB_CHARS_RE.test(path);
}
