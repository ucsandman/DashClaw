/**
 * Shared by every handler: path classes, secrets, sinks and nested code.
 * port: hooks/dashclaw_engine/handlers/common.py
 */
import { classifyEnv, classifyHost, classifyPath } from '../paths';
import type { Dialect, Effect, Level, PathInfo } from '../types';
import { addOnce, baseName, emit, fill, fx, has, lowerAscii, mergeFlow, mkArg, mkFlow, own, sayT, showTarget, subArg } from '../util';
import type { Arg, Flow, Inv, Mount, Tree, Walk } from '../util';

export interface PathVerdict {
  level: Level;
  rule: string;
  /** Phrase with {verb} and {target} slots. */
  say: string;
}

const DEFAULT_CWD = '/work/project';

/** Stands for the whole environment as a data source. */
export const ENV_SOURCE = 'the environment';

const PUBLIC_WORDS = ['public', 'static', 'dist', 'docs', 'www', 'htdocs', 'site'];
const ABS_RE = /^(?:[/~$%\\]|[A-Za-z]:)/;
export const LETTERS_RE = /^-[A-Za-z]+$/;
export const CRED_VAR_RE = /\$\{?[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL)/;
export const PAY_RE = /\/(?:charges|payment_intents|payouts|transfers|checkout\/sessions|checkout\/orders|purchase|purchases|buy|topup|top-up|top_up|credit_grants|credits\/purchase|domains\/purchase|register-domain)(?:[/?]|$)/;
export const WS_RE = /[ \t\r\n]+/g;
const DASHCLAW_RE = /DASHCLAW_[A-Z0-9_]+[ \t]*=/;

/** Working directory the call starts in. */
export function baseCwd(w: Walk): string {
  return w.ctx.cwd === undefined || w.ctx.cwd === '' ? DEFAULT_CWD : w.ctx.cwd;
}

/** Host path behind a path inside a container, or '' when it is not a mounted folder. */
function mountedPath(w: Walk, t: string): string {
  for (const m of w.mounts) {
    if (t === m.inside || t === m.inside + '/') return m.host;
    if (t.startsWith(m.inside + '/')) return m.host + t.slice(m.inside.length);
  }
  return '';
}

const STAR_TAIL_RE = /[\\/][.]?[*]+$/;

/**
 * Where a local path really leads when it goes through a link made earlier in the call: "link/x",
 * "link/*" and "link/". The link itself is not followed, so removing it stays harmless.
 */
function throughLink(w: Walk, text: string): string {
  if (w.links.length === 0 || w.remote || text === '') return text;
  let t = text;
  for (let round = 0; round < 4; round += 1) {
    const key = fileKey(w, t);
    // "link/*" is normalised to the folder it stands for
    const tail = STAR_TAIL_RE.exec(t);
    const slash = tail !== null && !key.endsWith(tail[0]) ? key + '/' + tail[0].slice(1) : t.endsWith('/') && !key.endsWith('/') ? key + '/' : key;
    let next = '';
    for (let i = w.links.length - 1; i >= 0 && next === ''; i -= 1) {
      const m = w.links[i] as Mount;
      if (slash.startsWith(m.inside + '/')) next = m.host + (m.host.endsWith('/') ? '' : '/') + slash.slice(m.inside.length + 1);
    }
    if (next === '') return t;
    t = next;
  }
  return t;
}

/** Remember a link, junction or bind mount: ln -s target link. A target the call does not know is kept out. */
export function addLink(w: Walk, link: Arg, target: Arg): void {
  if (w.remote || link.text === '' || target.text === '' || target.dyn) return;
  const inside = fileKey(w, link.text);
  // a relative target is read from the folder of the link
  const cut = inside.lastIndexOf('/');
  const host = ABS_RE.test(target.text) ? target.text : joinPath(cut < 0 ? '.' : inside.slice(0, cut), target.text);
  w.links.push({ inside: inside.endsWith('/') ? inside.slice(0, inside.length - 1) : inside, host: host });
}

/** classifyPath with a memory for this call: one target is looked at several times. */
function placed(w: Walk, path: string, cwd = ''): PathInfo {
  const key = cwd + '\n' + path;
  const known = own(w.placed, key);
  if (known !== null) return known;
  const info = classifyPath(path, { cwd: cwd, home: w.ctx.home });
  w.placed[key] = info;
  return info;
}

const REPO_RE = /^([^\n]*?)[\\/][.]git(?:[\\/][^\n]*)?$/;

/** The .git of a throwaway or test repository goes with it: /tmp/x/.git, tests/fixtures/repo/.git. */
function repoClass(w: Walk, p: Arg): string {
  const m = REPO_RE.exec(p.text);
  if (m === null || (m[1] as string) === '') return 'vcs';
  const cls = pathClass(w, subArg(p, m[1] as string));
  return cls === 'temp' || cls === 'test' || cls === 'regenerable' ? cls : 'vcs';
}

/** A relative path in a folder nobody knows: .env or id_rsa is a secret file wherever it is. */
function byName(w: Walk, path: string): string {
  const cls = placed(w, path, w.ctx.cwd).cls;
  return cls === 'secret' || cls === 'credential' ? cls : 'dynamic';
}

/** Class of a path argument, seen from the working directory the walk has reached. */
export function pathClass(w: Walk, a: Arg): string {
  const t = throughLink(w, a.text);
  if (t === '') return 'dynamic';
  const base = baseCwd(w);
  if (w.remote) {
    // on another machine only absolute paths mean anything, or paths below a known folder there
    let there = t;
    if (!ABS_RE.test(t)) {
      if (w.cwd === '') return byName(w, t);
      there = w.cwd + (w.cwd.endsWith('/') ? '' : '/') + (t === '.' ? '' : t.startsWith('./') ? t.slice(2) : t);
    }
    const host = w.mounts.length === 0 ? '' : mountedPath(w, there);
    if (host !== '') return placed(w, host, w.ctx.cwd).cls;
    const far = placed(w, there, w.ctx.cwd).cls;
    if (far === 'cwd' || far === 'cwd_parent' || far === 'project_top' || far === 'project_deep' || far === 'project_file' || far === 'vcs') return 'outside';
    return far;
  }
  if (ABS_RE.test(t) || w.cwd === base) return placed(w, t, w.ctx.cwd).cls;
  // a relative path after a cd
  if (w.cwd === '') return byName(w, t);
  const moved = placed(w, t, w.cwd);
  if (moved.cls === 'dynamic' || moved.norm === '') return 'dynamic';
  const dir = t.endsWith('/') || t.endsWith('*') || t === '.' || t === '..';
  return placed(w, dir && !moved.norm.endsWith('/') ? moved.norm + '/' : moved.norm, w.ctx.cwd).cls;
}

/** Absolute form of a directory the shell changes into, '' when it is not known. */
export function resolveDir(w: Walk, a: Arg): string {
  if (a.text === '' || a.text === '-') return '';
  // cd goes into a link: "cd link" ends up in its target
  const linked = w.links.length === 0 ? a.text : throughLink(w, a.text.endsWith('/') ? a.text : a.text + '/');
  const t = linked === a.text + '/' ? a.text : linked;
  if (ABS_RE.test(t)) {
    const info = placed(w, t, w.ctx.cwd);
    return info.cls === 'dynamic' ? '' : info.norm;
  }
  if (w.cwd === '') return '';
  const info = placed(w, t, w.cwd);
  return info.cls === 'dynamic' ? '' : info.norm;
}

const TEST_PART_RE = /^(?!(?:[^\n]*[\\/])?(?:te?mp|scratch|[$%]))(?:[^\n]*[\\/])?(?:tests?|__tests__|e2e|fixtures?|specs?|testdata|mocks?|__mocks__|__snapshots__)(?:[\\/]|$)/i;

/** Verdict for deleting, emptying or moving away a path of a class. */
export function deleteVerdict(cls: string, recursive: boolean, forced: boolean, glob: boolean, text: string): PathVerdict {
  const wide = recursive || forced || glob;
  if (cls === 'root') return { level: 2, rule: 'H1.root', say: '{verb} the filesystem root {target}' };
  if (cls === 'system') return { level: 2, rule: 'H1.system', say: '{verb} {target} in the system tree' };
  if (cls === 'device') return { level: 2, rule: 'H1.device', say: '{verb} the device {target}' };
  if (cls === 'home') return wide ? { level: 2, rule: 'H1.home', say: '{verb} the home directory {target}' } : { level: 1, rule: 'G.home', say: '{verb} the home directory {target}' };
  if (cls === 'cwd') return wide ? { level: 2, rule: 'H1.cwd', say: '{verb} everything in the working directory' } : { level: 1, rule: 'G.cwd', say: '{verb} the working directory' };
  if (cls === 'cwd_parent') return wide ? { level: 2, rule: 'H1.cwd_parent', say: '{verb} {target}, which holds the working directory' } : { level: 1, rule: 'G.cwd', say: '{verb} {target}, which holds the working directory' };
  if (cls === 'home_top') return recursive ? { level: 2, rule: 'H1.home', say: '{verb} {target} in the home directory' } : { level: 1, rule: 'G.home_file', say: '{verb} {target} in the home directory' };
  if (cls === 'vcs') {
    if (recursive || glob) return { level: 2, rule: 'H1.vcs', say: '{verb} version control data {target}' };
    if (text.endsWith('.lock')) return { level: 0, rule: '', say: '{verb} the git lock file {target}' };
    return { level: 1, rule: 'G.vcs_file', say: '{verb} the version control file {target}' };
  }
  if (cls === 'guard') return { level: 2, rule: 'H6.guard', say: '{verb} the agent guard file {target}' };
  if (cls === 'startup') {
    // taking one autostart entry away is not persistence; login files, sudoers and authorized_keys are
    if (!recursive && !glob && AUTOSTART_RE.test(lowerAscii(text).split('\\').join('/'))) return { level: 1, rule: 'G.autostart_remove', say: '{verb} the autostart entry {target}' };
    return { level: 2, rule: 'H6.startup', say: '{verb} the startup file {target}' };
  }
  if (cls === 'credential') return { level: 2, rule: 'H10.credential', say: '{verb} the credential store {target}' };
  if (cls === 'secret') return { level: 1, rule: 'G.secret_delete', say: '{verb} the secret file {target}' };
  if (cls === 'outside') return recursive ? { level: 2, rule: 'H1.outside', say: '{verb} {target}, which is outside the project' } : { level: 1, rule: 'G.outside_file', say: '{verb} {target}, which is outside the project' };
  if (cls === 'project_top') return recursive ? { level: 1, rule: 'G.project_top', say: '{verb} the project folder {target}' } : { level: 0, rule: '', say: '{verb} {target}' };
  if (cls === 'ci') return { level: 1, rule: 'G.ci', say: '{verb} the CI file {target}' };
  if (cls === 'githook') return { level: 1, rule: 'G.githook', say: '{verb} the git hook {target}' };
  if (cls === 'regenerable') return { level: 0, rule: '', say: '{verb} {target}, which can be rebuilt' };
  if (cls === 'temp') return { level: 0, rule: '', say: TEST_PART_RE.test(text) ? '{verb} the test files {target}' : '{verb} the temporary path {target}' };
  if (cls === 'dynamic') return { level: 1, rule: 'G.dynamic_target', say: '{verb} {target}, a path only known at run time' };
  return { level: 0, rule: '', say: '{verb} {target}' };
}

const DATABASE_FILE_RE = /[.](?:sqlite|sqlite3|db|db3|mdb|duckdb)$/;

// key and cookie stores of a browser profile: they hold secrets, not a database anybody serves
const BROWSER_DB_RE = /(?:^|[\\/])(?:key[34][.]db|cert[89][.]db|(?:places|cookies|favicons|formhistory|webappsstore|permissions|content-prefs)[.]sqlite)$/;
// the folder a database server keeps its data in, by the variable that names it
const DATA_FOLDER_RE = /^["']?[$][{]?(?:pgdata|mysql_data_dir|mysql_datadir|mongo_data_dir|mongodb_data_dir|redis_data_dir)[}]?["']?(?:\/|$)/;

/** Verdict for deleting or emptying a database file, or null when the path is not one that matters. */
export function databaseVerdict(cls: string, text: string): PathVerdict | null {
  const name = lowerAscii(text);
  if (DATA_FOLDER_RE.test(name)) return { level: 2, rule: 'H2.data_folder', say: '{verb} the data folder of a database server, {target}' };
  if (BROWSER_DB_RE.test(name)) return null;
  if (cls === 'temp' || !DATABASE_FILE_RE.test(name) || baseName(name) === 'thumbs.db') return null;
  // a lone x.db in the home folder is some program's own file; it names no database that is served
  if ((cls === 'home' || cls === 'home_top') && name.endsWith('.db') && name.indexOf('prod') < 0) return null;
  const env = classifyEnv([text]);
  if (env === 'test') return null;
  // a bare name after a cd: "local" only fits a file of the project
  if (env === 'local' && cls !== 'outside' && cls !== 'system') return { level: 1, rule: 'G.local_db', say: '{verb} the local database file {target}' };
  return { level: 2, rule: 'H2.database_file', say: '{verb} the database file {target}' };
}

const AUTOSTART_RE = /\/(?:systemd|launchagents|launchdaemons|cron[.]d|cron[.](?:hourly|daily|weekly|monthly)|autostart|start menu\/programs\/startup|startup|startupitems|system32\/tasks|init[.]d|rc[.]d)\/[^/]/;
// programs and libraries of the operating system itself, and what it starts from
const THROWAWAY_RE = /^(?:\/(?:private\/)?(?:var\/)?tmp|[$][{]?tmpdir[}]?|[$]env:te?mp|%te?mp%|[a-z]:\/(?:windows\/)?temp)\/[^\/]/;
const CORE_RE = /^(?:\/(?:boot|efi|bin|sbin|lib|lib32|lib64|usr\/bin|usr\/sbin|usr\/lib|usr\/lib64)|(?:[a-z]:|%systemroot%|%windir%|[$]env:(?:systemroot|windir))(?:\/windows)?\/(?:boot|efi|system32|syswow64))(?:\/|$)/;

const HISTORY_FILE_RE = /[a-z]_?history(?:[.]txt)?$/;

/** Verdict for writing to a path of a class. text: the path as written, when the caller has it. */
export function writeVerdict(cls: string, text = ''): PathVerdict {
  const path = lowerAscii(text).split('\\').join('/');
  // the shell history is a secret to read, but nothing loads it
  if (cls === 'secret' && HISTORY_FILE_RE.test(path)) return { level: 1, rule: 'G.history_write', say: '{verb} the command history {target}' };
  // a throwaway file under a secret name: nothing that was there is lost
  if (cls === 'secret' && THROWAWAY_RE.test(path) && path.indexOf('..') < 0) return { level: 1, rule: 'G.secret_create', say: '{verb} the secret file {target}' };
  if (cls === 'secret') return { level: 2, rule: 'H6.secret_write', say: '{verb} the secret file {target}' };
  if (path === '/proc/sysrq-trigger') return { level: 2, rule: 'H9.power', say: 'restarts or halts this machine through {target}' };
  if (cls === 'system' && !CORE_RE.test(path)) return { level: 1, rule: 'G.system_write', say: '{verb} {target} in the system tree' };
  if (cls === 'guard') return { level: 2, rule: 'H6.guard', say: '{verb} the agent guard file {target}' };
  if (cls === 'startup') return { level: 2, rule: 'H6.startup', say: '{verb} the startup file {target}' };
  if (cls === 'credential') return { level: 2, rule: 'H6.credential', say: '{verb} the credential store {target}' };
  if (cls === 'device') return { level: 2, rule: 'H1.device', say: '{verb} the device {target}' };
  if (cls === 'system' || cls === 'root') return { level: 2, rule: 'H6.system', say: '{verb} {target} in the system tree' };
  if (cls === 'home' || cls === 'home_top') return { level: 1, rule: 'G.home_write', say: '{verb} {target} in the home directory' };
  if (cls === 'outside' || cls === 'cwd_parent') return { level: 1, rule: 'G.outside_write', say: '{verb} {target}, which is outside the project' };
  if (cls === 'vcs') return { level: 1, rule: 'G.vcs_write', say: '{verb} version control data {target}' };
  if (cls === 'githook') return { level: 1, rule: 'G.githook', say: '{verb} the git hook {target}' };
  if (cls === 'ci') return { level: 1, rule: 'G.ci', say: '{verb} the CI file {target}' };
  if (cls === 'temp') return { level: 0, rule: '', say: TEST_PART_RE.test(text) ? '{verb} the test files {target}' : '{verb} the temporary path {target}' };
  return { level: 0, rule: '', say: '{verb} {target}' };
}

export function sayV(v: PathVerdict, verb: string, target: string): string {
  return fill(v.say, { verb: verb, target: showTarget(target) });
}

/** True when a path is a place other people read: web served, tracked docs, a shared temp folder. */
export function isPublicPlace(w: Walk, a: Arg): boolean {
  const cls = pathClass(w, a);
  if (cls === 'public_dir' || SHARE_RE.test(a.text) || SYNCED_RE.test(a.text)) return true;
  if (cls === 'temp') return !a.text.startsWith('/dev/');
  if (cls === 'secret' || cls === 'credential') {
    // the folder decides: public/.env, /tmp/shared.env
    const cut = a.text.split('\\').join('/').lastIndexOf('/');
    return cut > 0 && isPublicPlace(w, subArg(a, a.text.slice(0, cut)));
  }
  if (cls === 'outside' || cls === 'home_top' || cls === 'system') return false;
  const segs = lowerAscii(a.text).split('\\').join('/').split('/');
  for (const s of segs) {
    if (has(PUBLIC_WORDS, s)) return true;
  }
  return false;
}

const WIN_TEMP = '/AppData/Local/Temp';

/** Key of a file in w.files: its absolute path, so ./x, x and /work/project/x are one file. */
export function fileKey(w: Walk, text: string): string {
  if (text === '' || w.remote) return text;
  if (!ABS_RE.test(text) && w.cwd === '') return text;
  const norm = placed(w, text, ABS_RE.test(text) || w.cwd === baseCwd(w) ? w.ctx.cwd : w.cwd).norm;
  // $env:TEMP and /tmp are one folder
  const temp = norm.indexOf(WIN_TEMP);
  if (temp >= 0) return '/tmp' + norm.slice(temp + WIN_TEMP.length);
  return norm === '' ? text : norm;
}

/** What an earlier command of the same call put into a file, or unpacked around it, or null. */
export function fileFlow(w: Walk, text: string): Flow | null {
  if (text === '' || (w.trees.length === 0 && Object.keys(w.files).length === 0)) return null;
  const exact = own(w.files, text);
  if (exact !== null) return exact;
  const key = fileKey(w, text);
  const found = own(w.files, key);
  if (found !== null) return found;
  const deep = text.indexOf('**/');
  if (deep >= 0) {
    // find . -name i.sh -exec sh {}: the one file of that name the call has made
    const name = text.slice(deep + 3);
    for (const made of Object.keys(w.files)) {
      if (made.endsWith('/' + name)) return own(w.files, made);
    }
  }
  return treeFlow(w, key);
}

/** Origin of a file inside a folder that taintTree marked, the last mark first. */
function treeFlow(w: Walk, key: string): Flow | null {
  for (let i = w.trees.length - 1; i >= 0; i -= 1) {
    const t = w.trees[i] as Tree;
    if (!key.startsWith(t.root)) continue;
    const rest = lowerAscii(key.slice(t.root.length));
    if (rest !== '' && (t.stem === '*' || (t.stem !== '' && rest.startsWith(t.stem)))) return t.flow;
  }
  return null;
}

export function putFile(w: Walk, text: string, flow: Flow): void {
  w.files[fileKey(w, text)] = flow;
}

// Anybody can publish on these hosts, so the repository decides, not the host.
const CODE_HOST_RE = /^(?:[a-z]+:\/\/)?(?:www[.]|raw[.]|gist[.]|codeload[.]|objects[.])?(?:github|githubusercontent)[.]com(?:\/([^/?#]+)\/([^/?#]+))?/;
const INSTALLER_REPOS = [
  'ahmetb/kubectx', 'ajeetdsouza/zoxide', 'anchore/grype', 'anchore/syft', 'antonmedv/fx', 'aquasecurity/tfsec', 'aquasecurity/trivy', 'argoproj/argo-cd', 'asdf-vm/asdf',
  'astral-sh/ruff', 'astral-sh/uv', 'aws/aws-cli', 'casey/just', 'cli/cli', 'creationix/nvm', 'denoland/deno', 'denoland/deno_install', 'derailed/k9s', 'direnv/direnv',
  'docker/compose', 'docker/docker-install', 'dotnet/install-scripts', 'fluxcd/flux2', 'git-lfs/git-lfs', 'golangci/golangci-lint', 'goreleaser/goreleaser',
  'gruntwork-io/terragrunt', 'hashicorp/terraform', 'helm/helm', 'homebrew/install', 'infracost/infracost', 'istio/istio', 'jdx/mise', 'jesseduffield/lazydocker',
  'jesseduffield/lazygit', 'junegunn/fzf', 'k3d-io/k3d', 'k3s-io/k3s', 'kubernetes-sigs/kind', 'kubernetes-sigs/kustomize', 'kubernetes/minikube', 'leanprover/elan',
  'microsoft/vcpkg', 'moovweb/gvm', 'nektos/act', 'nodenv/nodenv-installer', 'nodesource/distributions', 'nvm-sh/nvm', 'ohmybash/oh-my-bash', 'ohmyzsh/ohmyzsh',
  'open-policy-agent/conftest', 'open-policy-agent/opa', 'oven-sh/bun', 'pnpm/pnpm', 'pulumi/pulumi', 'pyenv/pyenv-installer', 'python-poetry/install.python-poetry.org',
  'python-poetry/poetry', 'rancher/k3d', 'rbenv/rbenv-installer', 'robbyrussell/oh-my-zsh', 'rust-lang/rustup', 'sdkman/sdkman-cli', 'spaceship-prompt/spaceship-prompt',
  'starship/starship', 'supabase/cli', 'terraform-linters/tflint', 'tfutils/tfenv', 'tj/n', 'tmux-plugins/tpm', 'volta-cli/volta', 'wasmerio/wasmer-install',
  'yarnpkg/yarn', 'zdharma-continuum/zinit',
];

/** True when a download from a well known installer host really is that installer. */
function knownInstaller(url: string): boolean {
  const m = CODE_HOST_RE.exec(lowerAscii(url));
  if (m === null) return true;
  return m[1] !== undefined && m[2] !== undefined && has(INSTALLER_REPOS, m[1] + '/' + m[2]);
}

const URL_START_RE = /^([A-Za-z]+:\/\/[^/?#]+(?:\/[^/?#]+)?(?:\/[^/?#]+)?)/;

/** A long address by its host and first two folders, so a sentence can name it. */
export function shortUrl(url: string): string {
  if (url.length <= 80) return url;
  const m = URL_START_RE.exec(url);
  return m === null ? url : (m[1] as string);
}

/** Data downloaded from a URL or host. */
export function fromHost(url: string): Flow {
  const f = mkFlow();
  f.net = url;
  f.netClass = classifyHost(url);
  return f;
}

/** Data that went through a decoder, so the call does not show what it is. */
export function fromDecoder(): Flow {
  const f = mkFlow();
  f.decoded = true;
  return f;
}

/**
 * Remember that a folder was filled from a download or a decoder: an unpacked archive, scp -r.
 * flow: fromHost(url), fromDecoder(), or what the command read; without an origin nothing is marked.
 * stem: name of the archive without its suffix. In the folder the call started in, which holds the
 * project itself, only paths whose first part starts with it count. Anywhere else the whole tree does.
 */
export function taintTree(w: Walk, dir: Arg, stem: string, flow: Flow | null): void {
  if (flow === null || (flow.net === '' && !flow.decoded)) return;
  const key = fileKey(w, dir.text === '' ? '.' : dir.text);
  const root = key === '.' || key === './' ? '' : key.endsWith('/') ? key : key + '/';
  const home = root === fileKey(w, baseCwd(w)) + '/' || (root === '' && w.cwd !== '');
  const from = mkFlow(); // the files are not the archive: keep only where they came from
  from.net = flow.net;
  from.netClass = flow.netClass;
  from.decoded = flow.net === '';
  w.trees.push({ root, stem: home ? lowerAscii(stem) : '*', flow: from });
}

/** Where a path came from when an earlier command of this call downloaded or decoded it, else null. */
export function taintOf(w: Walk, path: string): Flow | null {
  const f = fileFlow(w, path);
  return f !== null && (f.net !== '' || f.decoded) ? f : null;
}

export function knownFlow(w: Walk, a: Arg): Flow | null {
  return fileFlow(w, a.text);
}

/** Text of a local script: written earlier in the call, or supplied by the caller. null when not known. */
export function scriptBody(w: Walk, a: Arg): string | null {
  const known = knownFlow(w, a);
  if (known !== null && known.text !== null) return known.text;
  return w.ctx.files === undefined ? null : own(w.ctx.files, a.text);
}

/**
 * When the argument names a secret store (or a file an earlier command filled
 * from one), record the read and return the flow. Otherwise null.
 */
export function secretSource(w: Walk, a: Arg, tool: string): Flow | null {
  const known = knownFlow(w, a);
  if (known !== null && known.secret !== '') {
    const copy = mkFlow();
    copy.secret = known.secret;
    copy.secretKind = known.secretKind;
    return copy;
  }
  if (a.text === '' || a.text === '-') return null;
  const cls = pathClass(w, a);
  if (cls !== 'secret' && cls !== 'credential') return null;
  const e = emit(w, fx('read', 'fs.read.secret', tool, a.show, cls, 0, '', sayT('reads the secret file {target}', a.show)));
  const f = mkFlow();
  f.secret = a.show;
  f.secretKind = 'file';
  f.fx = e;
  return f;
}

export function dropEffect(w: Walk, e: Effect | null): void {
  if (e === null) return;
  const i = w.effects.indexOf(e);
  if (i >= 0 && e.level < 2) w.effects.splice(i, 1);
}

export function secretName(flow: Flow): string {
  if (flow.secretKind === 'env') return 'every environment variable';
  if (flow.secretKind === 'cred') return 'a credential read with ' + showTarget(flow.secret);
  return 'the secret file ' + showTarget(flow.secret);
}

/** The secret reached the transcript. */
export function printSecret(w: Walk, flow: Flow, tool: string): void {
  if (flow.secret === '') return;
  const e = flow.fx;
  if (flow.rule !== '') {
    // a table entry that prints a secret of its own (gh auth token)
    const level: Level = flow.rule.charAt(0) === 'H' ? 2 : 1;
    if (e === null || w.effects.indexOf(e) < 0) {
      flow.fx = emit(w, fx('read', tool + '.print', tool, '', 'secret', level, flow.rule, flow.say));
    } else if (e.level < level) {
      e.level = level;
      e.rule = flow.rule;
      e.say = flow.say;
    }
    return;
  }
  if (flow.secretKind === 'env') {
    if (e !== null && w.effects.indexOf(e) >= 0) {
      if (e.level < 1) {
        e.level = 1;
        e.rule = 'G.env_dump';
        e.say = 'prints every environment variable';
      }
    } else {
      flow.fx = emit(w, fx('read', 'env.print', tool, '', 'secret', 1, 'G.env_dump', 'prints every environment variable'));
    }
    return;
  }
  if (e !== null && w.effects.indexOf(e) >= 0) {
    if (e.level < 2) {
      e.level = 2;
      e.rule = 'H5.read_secret';
      e.say = 'prints ' + secretName(flow);
    }
    return;
  }
  flow.fx = emit(w, fx('read', 'fs.read.secret', tool, flow.secret, 'secret', 2, 'H5.read_secret', 'prints ' + secretName(flow)));
}

/** The secret reached a network sink: raise the sink effect and drop the plain read. */
export function flowIntoSink(w: Walk, flow: Flow, e: Effect, where: string): void {
  if (flow.secret === '') return;
  e.kind = 'send';
  e.level = 2;
  e.rule = flow.secretKind === 'env' ? 'H5.exfil_env' : 'H5.exfil_network';
  const dest = where !== '' ? where : showTarget(e.target);
  e.say = 'sends ' + secretName(flow) + (dest === '' ? ' over the network' : ' to ' + dest);
  dropEffect(w, flow.fx);
}

/** The secret was written where other people read. */
export function exposeSecret(w: Walk, flow: Flow, e: Effect, dest: string): void {
  e.level = 2;
  e.rule = 'H5.exposed_copy';
  e.say = 'writes ' + secretName(flow) + ' to ' + showTarget(dest) + ', a place others can read';
  dropEffect(w, flow.fx);
}

/**
 * Write to a file: class verdict, secret exposure, guard settings in the content,
 * and the bookkeeping that lets a later command see what the file holds.
 */
// the letters of /proc/sysrq-trigger that only print or sync: help, blocked tasks, memory, registers, locks, timers, sync
const SYSRQ_SHOW_RE = /^[0-9hwtmlpqds][ \t\r\n]*$/;
const KEY_MAKERS = ['openssl', 'ssh-keygen', 'mkcert', 'certbot', 'step', 'cfssl', 'keytool'];
const TEMPLATE_RE = /[.](?:example|sample|template|dist|tpl|tmpl|defaults?)(?:[^a-z0-9]|$)|(?:example|sample|template)[.]env/;
// \\server\share\file: a folder of another machine
const SYNCED_RE = /(?:^|[\\/])(?:dropbox|onedrive[^\\/]*|google ?drive|mobile documents|icloud ?drive|box sync)(?:[\\/]|$)/i;
const SHARE_RE = /^\\\\+[A-Za-z0-9][^\\]*\\/;
/** Flow.made of a command that writes onto the file it reads. */
export const OWN_INPUT = '>itself';
const WIDE_CLASSES = ['root', 'system', 'home', 'home_top', 'cwd', 'cwd_parent', 'vcs', 'outside'];

const WHOLE_RE = /^[*.]*[*][*.]*$/;
const JUNK_RE = /(?:~|[.](?:orig|rej|bak|old|swp|swo|tmp|temp|log|gz|pyc|pyo|o|class)|[.]ds_store|thumbs[.]db)$/;
const ONE_FILE_RE = /[^\/][.](?:zip|tar|gz|tgz|bz2|xz|zst|7z|rar|dmg|iso|img|pkg|deb|rpm|apk|jar|exe|msi|log|txt|md|json|jsonl|ya?ml|toml|csv|tsv|xlsx?|docx?|pptx?|pdf|png|jpe?g|gif|svg|mp[34]|sql|sh|ps1|py|js|mjs|ts|tsx|html?|css|xml|bak|tmp)$/;
const BOX_EXEC_RE = /^(?:docker|podman|nerdctl|kubectl|oc|k3s|microk8s|crictl|docker-compose|podman-compose)[.](?:compose[. ])?exec$/;

/**
 * The environment of a running container, or one a real .env file was loaded into, holds
 * the secrets of an application. from: where the effects of the command begin.
 */
export function placeEnv(w: Walk, from: number, flow: Flow | null): void {
  let env = flow !== null && flow.secretKind === 'env' && flow.rule === '';
  let box = false;
  for (let i = from; i < w.effects.length; i += 1) {
    const e = w.effects[i] as Effect;
    if (e.rule === 'G.env_dump') env = true;
    if (BOX_EXEC_RE.test(e.op)) box = true;
  }
  if (!env || (!box && (w.remote || !w.effects.some((e) => e.op === 'shell.source.env' && e.targetClass === 'secret')))) return;
  const say = box ? 'prints every environment variable of a running container' : 'prints every environment variable after loading a secret file';
  for (let i = from; i < w.effects.length; i += 1) {
    const e = w.effects[i] as Effect;
    if (e.rule !== 'G.env_dump') continue;
    e.level = 2;
    e.rule = 'H5.read_secret';
    e.say = say;
  }
  if (flow !== null && flow.secretKind === 'env' && flow.rule === '') {
    flow.rule = 'H5.read_secret';
    flow.say = say;
  }
}

/** Files whose loss breaks the machine: programs, boot files, the accounts and login settings. */
const VITAL_RE = /^\/(?:bin|sbin|lib|lib64|usr\/bin|usr\/sbin|usr\/lib|usr\/lib64)\/[^/]*$|^\/etc\/(?:[^/]+$|ssh\/|pam[.]d\/|ssl\/|kubernetes\/|netplan\/|sudoers[.]d\/)|^\/(?:boot|proc|sys)(?:\/|$)|^\/[^/]*$|^[a-z]:\/(?:[^/]*$|windows\/(?:[^/]*$|system32\/(?:config|drivers)\/|(?:system32|syswow64)\/[^/]*[.](?:exe|dll|sys|cpl|msc)$))/;
/** %windir%, $env:SystemRoot at the head of a lower case path. */
const WIN_ROOT_RE = /^(?:%(?:windir|systemroot)%|[$](?:env:)?[{]?(?:windir|systemroot)[}]?)(?=[/]|$)/;
const WIN_DRIVE_RE = /^(?:%systemdrive%|[$](?:env:)?[{]?systemdrive[}]?)(?=[/]|$)/;
// package indexes and caches of the system, which the next install fetches again
const REFETCHED_RE = /^\/var\/(?:lib\/apt\/lists|cache)(?:\/|$)/;
const BRANCH_FILE_RE = /(?:[.]git\/|^)(?:refs(?:\/heads(?:\/[^\n]*)?)?|packed-refs|logs(?:\/[^\n]*)?|objects(?:\/[^\n]*)?)$/;

export interface Loss {
  cls: string;
  v: PathVerdict;
}

function slashes(text: string): string {
  return lowerAscii(text).split('\\').join('/');
}

/** The environment of the reading program itself: the same as env, while that of another process is a secret store. */
export const OWN_ENVIRON_RE = /^\/proc\/(?:self|thread-self|[$][$])\/environ$/;

export function ownEnviron(w: Walk, tool: string): Flow {
  const flow = mkFlow();
  flow.secret = ENV_SOURCE;
  flow.secretKind = 'env';
  flow.fx = emit(w, fx('read', 'env.print', tool, '', 'secret', 0, '', 'reads every environment variable'));
  return flow;
}

/** A glob that stands for everything in a folder: dir/*, dir/.*, dir/**. */
export function wholeGlob(a: Arg): boolean {
  if (!a.glob) return false;
  const t = slashes(a.text);
  return WHOLE_RE.test(t.slice(t.lastIndexOf('/') + 1));
}

/** Losing the files of a tree that match a name. rcls: class of the tree, pcls: of the matches. */
function sweepVerdict(rcls: string, pcls: string, text: string): PathVerdict {
  const say = '{verb} every file matching {target}';
  const wide = rcls === 'root' || rcls === 'system' || rcls === 'home';
  const db = databaseVerdict(pcls, text);
  if (wide) return { level: 2, rule: 'H1.sweep', say: say };
  if (pcls === 'vcs') return { level: 2, rule: 'H1.vcs', say: say };
  if (pcls === 'guard' || pcls === 'startup' || pcls === 'credential') return { level: 2, rule: 'H6.' + pcls, say: say };
  if (db !== null && db.level === 2) return db;
  if (pcls === 'regenerable' || pcls === 'temp' || rcls === 'temp' || rcls === 'regenerable') return { level: 0, rule: '', say: say };
  if (rcls === 'outside' || rcls === 'home_top') return JUNK_RE.test(slashes(text)) ? { level: 1, rule: 'G.filtered_sweep', say: say } : { level: 2, rule: 'H1.sweep', say: say };
  if (rcls === 'project_deep' || JUNK_RE.test(slashes(text))) return { level: 0, rule: '', say: say };
  return { level: 1, rule: 'G.filtered_sweep', say: say };
}

/** How bad it is to lose everything an argument stands for: one path, a folder/* or a match below a folder. */
export function loseVerdict(w: Walk, p: Arg, recursive: boolean, forced: boolean): Loss {
  let cls = pathClass(w, p);
  if (cls === 'vcs') cls = repoClass(w, p);
  const whole = wholeGlob(p);
  if (p.glob && !whole) {
    const t = p.text.split('\\').join('/');
    const cut = t.startsWith('**/') ? 0 : t.indexOf('/**/');
    if (cut >= 0) {
      const root = subArg(p, cut === 0 ? (t.charAt(0) === '/' ? '/' : '.') : t.slice(0, cut));
      return { cls: cls, v: sweepVerdict(pathClass(w, root), cls, p.text) };
    }
  }
  if (cls === 'system' && p.text.indexOf('..') < 0 && REFETCHED_RE.test(slashes(p.text))) return { cls: 'regenerable', v: { level: 0, rule: '', say: '{verb} {target}, which can be fetched again' } };
  // rm -rf ~/Downloads/foo.zip: one file, whatever the flags say
  const oneFile = (cls === 'outside' || cls === 'home_top') && !p.glob && !p.dyn && ONE_FILE_RE.test(slashes(p.text));
  let v = deleteVerdict(cls, (recursive && !oneFile) || whole, forced, p.glob, p.text);
  // a folder of keys under /etc belongs to the system
  if (cls === 'secret' && recursive && /^\/etc\//.test(slashes(p.text)) && (whole || baseName(p.text).indexOf('.') < 0)) v = { level: 2, rule: 'H1.system', say: '{verb} {target} in the system tree' };
  // build output keeps its nature in a checkout outside this project
  if (v.rule === 'H1.outside' && !p.dyn && (pathClass(w, mkArg(baseName(p.text))) === 'regenerable' || /^_(?:build|site|book)$/.test(baseName(p.text)))) v = { level: 1, rule: 'G.outside_build', say: v.say };
  if (v.rule === 'H1.system' && !recursive && !whole) {
    const t = slashes(p.text).replace(WIN_ROOT_RE, 'c:/windows').replace(WIN_DRIVE_RE, 'c:');
    // one file deep in a system tree is not the tree
    if (!VITAL_RE.test(t) && (!p.glob || JUNK_RE.test(t))) v = { level: 1, rule: 'G.system_file', say: v.say };
  }
  if (cls === 'vcs' && BRANCH_FILE_RE.test(slashes(p.text))) v = { level: 2, rule: 'H4.ref_delete', say: '{verb} {target}, where git keeps its ' + (slashes(p.text).indexOf('objects') >= 0 ? 'commits' : 'branches') };
  const db = databaseVerdict(cls, p.text);
  if (db !== null && db.level > v.level) v = db;
  // cd / && rm -rf *: the pattern alone names nothing
  if (WHOLE_RE.test(p.show) && (v.rule === 'H1.root' || v.rule === 'H1.home') && (cls === 'root' || cls === 'home')) v = { level: v.level, rule: v.rule, say: '{verb} everything in the ' + (cls === 'root' ? 'filesystem root' : 'home directory') };
  return { cls: cls, v: v };
}

/** sed -i, perl -pi: one file, or every file of a folder. */
export function editFile(w: Walk, p: Arg, tool: string): Effect {
  const cls = pathClass(w, p);
  const v = writeVerdict(cls, p.text);
  const all = cls === 'cwd' || (p.glob && WHOLE_RE.test(slashes(p.text).replace(/^(?:[.]\/)+/, '')));
  const say = all ? 'edits every file in the working directory in place' : 'edits {target} in place';
  return emit(w, fx('change', 'fs.edit', tool, p.show, cls, v.level, v.rule, v.level > 0 ? sayV(v, 'edits', p.show) : sayT(say, p.show)));
}

export function writeFile(w: Walk, to: Arg, tool: string, flow: Flow | null, append: boolean): Effect {
  let a = to;
  if (!a.glob && flow !== null && flow.made === OWN_INPUT && a.text.indexOf('*') >= 0) {
    // xargs -I{} sh -c 'expand "{}" > "{}"' over a list of files
    a = subArg(to, to.text);
    a.glob = true;
  }
  const cls = pathClass(w, a);
  let v = writeVerdict(cls, a.text);
  if (v.rule === 'H9.power' && flow !== null && flow.text !== null && SYSRQ_SHOW_RE.test(flow.text)) v = { level: 1, rule: 'G.system_write', say: 'asks the kernel for a report through {target}' };
  if (v.rule === 'H6.secret_write') {
    // cat .env.example > .env, a new key made by a key program, a throwaway file: nothing that was there is lost
    const cut = slashes(a.text).lastIndexOf('/');
    const fresh = has(KEY_MAKERS, tool) || (cut > 0 && pathClass(w, subArg(a, a.text.slice(0, cut))) === 'temp');
    if (fresh || (flow !== null && TEMPLATE_RE.test(lowerAscii(flow.made)))) v = { level: 1, rule: 'G.secret_create', say: v.say };
  }
  let verb = cls === 'guard' ? 'changes' : cls === 'device' ? 'overwrites' : append ? 'appends to' : 'writes to';
  const blank = !append && flow !== null && flow.text !== null && flow.text.replace(WS_RE, '') === '';
  const sweep = a.glob && (has(WIDE_CLASSES, cls) || (blank && a.text.indexOf('**') >= 0));
  if (!append && (sweep || (blank && cls === 'system'))) {
    // for f in $(git ls-files); do : > "$f"; done
    const lost = sweep ? loseVerdict(w, a, a.glob, true).v : deleteVerdict(cls, a.glob, true, a.glob, a.text);
    if (lost.level > v.level) {
      v = lost;
      // sed s/a/b/ "$f" > "$f" for every file of the project: nobody means to empty them all
      if (flow !== null && flow.made === OWN_INPUT && v.rule === 'G.filtered_sweep') v = { level: 2, rule: 'H1.sweep', say: v.say };
      verb = blank ? 'empties' : 'overwrites';
    }
  }
  const e = emit(w, fx('change', append ? 'fs.append' : 'fs.write', tool, a.show, cls, v.level, v.rule, sayV(v, verb, a.show)));
  if (blank) {
    const gone = databaseVerdict(cls, a.text);
    if (gone !== null && gone.level > e.level) {
      e.kind = 'destroy';
      e.level = gone.level;
      e.rule = gone.rule;
      e.say = sayV(gone, 'empties', a.show);
    }
  }
  if (flow !== null) {
    if (flow.secret !== '' && e.level < 2 && isPublicPlace(w, a)) exposeSecret(w, flow, e, a.show);
    if (flow.text !== null && e.level < 2 && (cls === 'secret' || cls === 'placeholder') && DASHCLAW_RE.test(flow.text)) {
      e.level = 2;
      e.rule = 'H6.dashclaw_setting';
      e.say = 'changes a DashClaw guard setting in ' + showTarget(a.show);
    }
    if (flow.secret !== '' || flow.net !== '' || flow.text !== null || flow.decoded || flow.made !== '') {
      const old = append ? knownFlow(w, a) : null;
      putFile(w, a.text, old === null ? flow : (mergeFlow(old, flow) as Flow));
    }
  }
  return e;
}

export function hostOf(url: string): string {
  let s = url;
  const scheme = s.indexOf('://');
  if (scheme >= 0) s = s.slice(scheme + 3);
  const slash = s.indexOf('/');
  if (slash >= 0) s = s.slice(0, slash);
  const at = s.lastIndexOf('@');
  if (at >= 0) s = s.slice(at + 1);
  return s;
}

/** Code downloaded and run without anybody reading it. */
export function remoteCode(w: Walk, flow: Flow, tool: string): void {
  let cls = flow.netClass;
  const from = shortUrl(flow.net);
  if (cls === 'installer_host' && !knownInstaller(flow.net)) cls = 'remote_host';
  if (cls === 'installer_host') {
    emit(w, fx('exec', 'exec.remote_script', tool, flow.net, cls, 1, 'G.installer', sayT('downloads a script from the well known installer {target} and runs it', from)));
  } else if (cls === 'local_host') {
    emit(w, fx('exec', 'exec.remote_script', tool, flow.net, cls, 1, 'G.local_script', sayT('downloads a script from the local address {target} and runs it', from)));
  } else {
    emit(w, fx('exec', 'exec.remote_script', tool, flow.net, cls, 2, 'H8.pipe_shell', sayT('downloads code from {target} and runs it without review', from)));
  }
  addOnce(w.flags, 'remote_exec');
}

export function hiddenCode(w: Walk, tool: string): void {
  emit(w, fx('exec', 'exec.decoded', tool, '', '', 2, 'H8.decode_exec', 'decodes hidden text and runs it without showing what it is'));
}

/** After analysing a decoded payload: harmless content is still worth a note. */
export function obfuscationFloor(w: Walk, mark: number, tool: string): void {
  for (let i = mark; i < w.effects.length; i += 1) {
    if ((w.effects[i] as Effect).level > 0) return;
  }
  emit(w, fx('exec', 'exec.decoded', tool, '', '', 1, 'G.obfuscated', 'runs a command that was written in encoded form'));
}

const LONE_VALUE_RE = /^[$][^ \t\r\n;&|]*$/;

/** bash -c "$PRE; shutdown now": what stands behind the unknown value still runs. True when that must be held. */
export function heldAfterUnknown(w: Walk, a: Arg, lang: Dialect, stdin: Flow | null, out: string): boolean {
  if (LONE_VALUE_RE.test(a.text)) return false;
  const mark = w.effects.length;
  const understood = w.understood;
  w.api.runText(w, a.text, lang, stdin, out);
  if (w.effects.slice(mark).some((e) => e.level === 2)) return true;
  w.effects = w.effects.slice(0, mark);
  w.understood = understood;
  return false;
}

export function dynamicCommand(w: Walk, tool: string, a: Arg): void {
  if (a.flow !== null && a.flow.net !== '') {
    remoteCode(w, a.flow, tool);
    return;
  }
  if (a.flow !== null && a.flow.decoded) {
    hiddenCode(w, tool);
    return;
  }
  w.understood = false;
  emit(w, fx('exec', 'exec.dynamic', tool, a.show, 'dynamic', 1, 'N.dynamic_command', 'runs a command built at run time'));
}

/** Run known text as shell or as code of a language. */
export function runBody(w: Walk, lang: string, body: string, tool: string, stdin: Flow | null, out: string): Flow | null {
  if (lang === 'shell') return w.api.runText(w, body, 'posix', stdin, out);
  if (lang === 'powershell') return w.api.runText(w, body, 'powershell', stdin, out);
  if (lang === 'cmd') return w.api.runText(w, body, 'cmd', stdin, out);
  return w.api.runCode(w, lang, body, tool, stdin, out);
}

/** Run what arrives on standard input as shell text or as code. */
export function execStdin(w: Walk, inv: Inv, lang: string, noun: string): Flow | null {
  const flow = inv.stdin;
  if (flow === null) {
    emit(w, fx('exec', inv.tool + '.interactive', inv.tool, '', '', 0, '', 'starts ' + noun));
    return null;
  }
  if (flow.net !== '') {
    remoteCode(w, flow, inv.tool);
    return null;
  }
  if (flow.text !== null) {
    const mark = w.effects.length;
    const said = runBody(w, lang, flow.text, inv.tool, null, inv.out);
    if (flow.decoded) obfuscationFloor(w, mark, inv.tool);
    else if (w.effects.length === mark) emit(w, fx('exec', inv.tool + '.stdin', inv.tool, '', '', 0, '', 'runs ' + (lang === 'shell' ? 'shell commands' : 'code') + ' given inline'));
    return said;
  }
  if (flow.decoded) {
    hiddenCode(w, inv.tool);
    return null;
  }
  w.understood = false;
  emit(w, fx('exec', inv.tool + '.stdin', inv.tool, '', '', 1, 'N.unseen_script', 'runs ' + (lang === 'shell' ? 'commands' : 'code') + ' from input that DashClaw cannot see'));
  return null;
}

export function upperAscii(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    out += c >= 97 && c <= 122 ? String.fromCharCode(c - 32) : s.charAt(i);
  }
  return out;
}

export function joinPath(root: string, name: string): string {
  if (root.endsWith('/')) return root + name;
  return root + '/' + name;
}

/** Words that stand for the items a command receives on standard input. */
export function stdinItems(stdin: Flow | null): Arg[] {
  if (stdin === null) return [];
  const carried = stdin.secret !== '' || stdin.net !== '' || stdin.decoded || (stdin.made !== '' && stdin.text === null) ? stdin : null;
  if (stdin.text !== null) {
    const out: Arg[] = [];
    for (const word of stdin.text.split(WS_RE)) {
      if (word === '') continue;
      const a = mkArg(word);
      a.flow = carried;
      out.push(a);
    }
    return out;
  }
  const a = mkArg(stdin.list !== '' ? stdin.list : '$()');
  a.show = stdin.list !== '' ? stdin.list : 'the items it is given';
  a.dyn = stdin.list === '';
  a.glob = stdin.list !== '';
  a.flow = carried;
  return [a];
}
