/**
 * Readers for docker, podman, nerdctl and compose.
 *
 * Guide: build, run, ps, logs, compose up, compose down without -v, rm -f,
 * rmi and image prune are harmless. compose down -v, volume rm and system
 * prune are gray, with --volumes and --all too. Decisions past the letter of the guide:
 *  - system prune --volumes and volume prune --all are stop: they delete every
 *    unused named volume on the machine (stopped local databases included).
 *  - a destructive verb aimed at a remote daemon (-H ssh://..., --context prod)
 *    is one step stronger than the same verb on the local daemon.
 *  - run with a writable mount of /, home, a system tree or the docker socket,
 *    --privileged or --pid=host is perm gray (rule docker.host_mount). The
 *    command inside the container is NOT judged here: dockerInner() hands it
 *    to the core reader together with the mount table.
 */
import type { CliReader, Effect, Harm } from '../../types';
import { type Args, classifyPath, destructiveVerb, flagOn, fx, has, isDynamic, joinWords, parseArgs, toolName } from './util';

export interface DockerMount {
  /** Host path or volume name, as written. */
  source: string;
  /** Path inside the container. */
  target: string;
  readOnly: boolean;
  /** True when the source is /, home, a home top level folder, a system tree or the docker socket, mounted writable. */
  dangerous: boolean;
  /** True for the docker or podman control socket. */
  socket: boolean;
}

export interface DockerInner {
  /** "run", "exec", "create", "compose run" or "compose exec". */
  mode: 'run' | 'exec' | 'create' | 'compose run' | 'compose exec';
  /** Image for run and create, container or service for exec. */
  subject: string;
  /** The command run inside the container as words. Empty when the image default runs. */
  innerArgv: string[];
  /** The same command as text a shell reader can parse. */
  inner: string;
  mounts: DockerMount[];
  /** --privileged, --pid=host, --cap-add=SYS_ADMIN|ALL, --userns=host or a raw host disk as --device. */
  privileged: boolean;
  /** True when any mount is dangerous or the container is privileged. */
  dangerousMount: boolean;
  /** True when the daemon is not the local one (-H, --context, DOCKER_HOST). */
  remote: boolean;
}

const GLOBAL_VALUE = new Set(['-H', '--host', '--context', '-c', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey', '--connection', '--url', '--identity', '--root', '--runroot', '--storage-driver', '--namespace', '-n', '--address', '-a', '--cgroup-manager', '--snapshotter', '--data-root', '--cni-path']);
const LOCAL_CONTEXT = /^(default|desktop-linux|desktop-windows|colima.*|orbstack|rancher-desktop|podman-machine.*|minikube|lima.*|local.*|docker-desktop)$/i;

const RUN_BOOL = new Set([
  '-d', '--detach', '-i', '--interactive', '-t', '--tty', '--rm', '--privileged', '-P', '--publish-all', '--init', '--read-only',
  '--no-healthcheck', '--oom-kill-disable', '--sig-proxy', '--help', '-q', '--quiet', '--disable-content-trust', '--replace',
  '--rmi', '--systemd', '--tls-verify', '--no-hosts', '--http-proxy', '--no-TTY', '-T', '--no-deps', '--service-ports',
  '--use-aliases', '--build', '--quiet-pull', '--remove-orphans', '-Q', '--latest', '--no-log-prefix',
]);
const SHORT_BOOL = 'ditPqTQ';

interface RunSplit {
  flags: Map<string, string[]>;
  subject: string;
  inner: string[];
}

/** Split `run`/`exec` words into flags, the image or container, and the inner command. */
function splitRun(words: readonly string[]): RunSplit {
  const flags = new Map<string, string[]>();
  const add = (k: string, v: string): void => {
    const cur = flags.get(k);
    if (cur) cur.push(v);
    else flags.set(k, [v]);
  };
  let i = 0;
  while (i < words.length) {
    const w = words[i] ?? '';
    if (w === '--') {
      i += 1;
      break;
    }
    if (w.startsWith('--') && w.length > 2) {
      const eq = w.indexOf('=');
      if (eq > 0) {
        add(w.slice(0, eq), w.slice(eq + 1));
        i += 1;
      } else if (RUN_BOOL.has(w)) {
        add(w, '');
        i += 1;
      } else {
        add(w, words[i + 1] ?? '');
        i += 2;
      }
      continue;
    }
    if (w.startsWith('-') && w.length > 1) {
      let consumedNext = false;
      for (let k = 1; k < w.length; k += 1) {
        const c = w[k] ?? '';
        if (SHORT_BOOL.includes(c)) {
          add(`-${c}`, '');
          continue;
        }
        const restOf = w.slice(k + 1).replace(/^=/, '');
        if (restOf) add(`-${c}`, restOf);
        else {
          add(`-${c}`, words[i + 1] ?? '');
          consumedNext = true;
        }
        break;
      }
      i += consumedNext ? 2 : 1;
      continue;
    }
    break;
  }
  const subject = words[i] ?? '';
  return { flags, subject, inner: words.slice(i + 1) };
}

const SOCKET = /(^|\/)(docker\.sock|podman\.sock|containerd\.sock|crio\.sock)$|^\/\/\.\/pipe\/docker_engine$|^npipe:/i;
const RO_SAFE = /^\/(etc\/(localtime|timezone|hosts|resolv\.conf|passwd|group|ssl(\/.*)?|ca-certificates(\/.*)?|pki(\/.*)?|machine-id|os-release)|usr\/share\/(zoneinfo|ca-certificates)(\/.*)?|sys\/fs\/cgroup|tmp\/\.X11-unix|dev\/shm|etc\/apt(\/.*)?)$/;

function mountOf(source: string, target: string, readOnly: boolean): DockerMount {
  const src = source.trim();
  const socket = SOCKET.test(src);
  const looksLikePath = /^([/~.$%`]|[a-zA-Z]:[\\/])/.test(src);
  let dangerous = false;
  if (socket) dangerous = true;
  else if (looksLikePath && !RO_SAFE.test(src) && !/^\/tmp\/\.X11-unix/.test(src)) {
    const c = classifyPath(src);
    const cache = /^(~|\$HOME|\$\{HOME\})\/\.(cache|npm|m2|gradle|cargo|pnpm-store|yarn|ivy2|sbt|nuget|local\/share\/pnpm|bun|rustup|terraform\.d\/plugin-cache|composer|gem|bundle|ccache|conan|docker\/cli-plugins)(\/|$)/.test(src);
    if (!cache && (c === 'root' || c === 'system' || c === 'home' || c === 'home_child' || c === 'device' || c === 'parent' || c === 'startup_file' || c === 'guard_config')) {
      dangerous = !readOnly || c === 'root' || c === 'home';
    } else if (!cache && c === 'secret' && !readOnly) dangerous = true;
    else if (c === 'unknown' && isDynamic(src) && !/^\$(\{?PWD\}?|\(pwd\))/.test(src)) dangerous = false;
  }
  return { source: src, target, readOnly, dangerous, socket };
}

function parseMounts(flags: Map<string, string[]>): DockerMount[] {
  const out: DockerMount[] = [];
  for (const v of [...(flags.get('-v') ?? []), ...(flags.get('--volume') ?? [])]) {
    // Windows drive letters hold a colon of their own.
    const m = /^([a-zA-Z]:[\\/][^:]*|[^:]*)(?::([^:]*))?(?::(.*))?$/.exec(v);
    if (!m) continue;
    const source = m[1] ?? '';
    const target = m[2];
    if (target === undefined) continue; // anonymous volume
    const opts = (m[3] ?? '').split(',');
    out.push(mountOf(source, target, opts.includes('ro') || opts.includes('readonly')));
  }
  for (const v of flags.get('--mount') ?? []) {
    const kv = new Map<string, string>();
    for (const part of v.split(',')) {
      const eq = part.indexOf('=');
      if (eq > 0) kv.set(part.slice(0, eq).toLowerCase(), part.slice(eq + 1));
      else kv.set(part.toLowerCase(), 'true');
    }
    const type = kv.get('type') ?? 'volume';
    const source = kv.get('source') ?? kv.get('src') ?? '';
    const target = kv.get('target') ?? kv.get('dst') ?? kv.get('destination') ?? '';
    const ro = kv.has('readonly') || kv.has('ro');
    if (type === 'bind' || source.startsWith('/') || source.startsWith('~') || source.startsWith('$')) out.push(mountOf(source, target, ro));
    else out.push({ source, target, readOnly: ro, dangerous: false, socket: false });
  }
  return out;
}

function isPrivileged(flags: Map<string, string[]>): boolean {
  const on = (k: string): boolean => {
    const v = flags.get(k);
    return !!v && (v[v.length - 1] ?? '').toLowerCase() !== 'false';
  };
  const eq = (k: string, re: RegExp): boolean => (flags.get(k) ?? []).some((v) => re.test(v));
  return (
    on('--privileged') ||
    eq('--pid', /^host$/i) ||
    eq('--userns', /^host$/i) ||
    eq('--cap-add', /^(ALL|SYS_ADMIN|SYS_MODULE|SYS_RAWIO|SYS_PTRACE|DAC_READ_SEARCH|CAP_SYS_ADMIN)$/i) ||
    eq('--device', /^\/dev\/(sd|nvme|vd|xvd|hd|mmcblk|disk|mapper|dm-|mem|kmem)/) ||
    eq('--security-opt', /^(apparmor|seccomp)[=:]unconfined$/i) ||
    eq('--cgroupns', /^host$/i)
  );
}

interface DockerCall {
  tool: string;
  /** Words after the global flags. */
  words: string[];
  remote: boolean;
  compose: boolean;
}

function splitDocker(argv: readonly string[], raw: string): DockerCall {
  const tool = toolName(argv[0]);
  let remote = false;
  const envHost = /\bDOCKER_HOST=(\S+)/.exec(raw);
  if (envHost && !/^['"]?(unix:|npipe:|tcp:\/\/(localhost|127\.0\.0\.1))/.test(envHost[1] ?? '')) remote = true;
  if (tool === 'docker-compose' || tool === 'podman-compose') return { tool, words: argv.slice(1), remote, compose: true };
  let i = 1;
  while (i < argv.length) {
    const a = argv[i] ?? '';
    if (!a.startsWith('-')) break;
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(0, eq) : a;
    const value = eq > 0 ? a.slice(eq + 1) : GLOBAL_VALUE.has(name) ? (argv[i + 1] ?? '') : '';
    if (name === '-H' || name === '--host' || name === '--url' || name === '--connection') {
      if (!/^(unix:|npipe:|fd:|tcp:\/\/(localhost|127\.0\.0\.1))/.test(value)) remote = true;
    }
    if ((name === '--context' || name === '-c') && value && !LOCAL_CONTEXT.test(value)) remote = true;
    i += eq > 0 || !GLOBAL_VALUE.has(name) ? 1 : 2;
  }
  const words = argv.slice(i);
  if (words[0] === 'compose') return { tool, words: words.slice(1), remote, compose: true };
  return { tool, words, remote, compose: false };
}

const COMPOSE_GLOBAL_VALUE = new Set(['-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory', '--ansi', '--parallel', '--progress', '-c', '--context', '-H', '--host']);

function splitCompose(words: readonly string[]): { verb: string; rest: string[] } {
  let i = 0;
  while (i < words.length) {
    const a = words[i] ?? '';
    if (!a.startsWith('-')) break;
    i += a.includes('=') || !COMPOSE_GLOBAL_VALUE.has(a) ? 1 : 2;
  }
  return { verb: words[i] ?? '', rest: words.slice(i + 1) };
}

/**
 * For `docker run`, `exec`, `create`, `compose run` and `compose exec`: the
 * command that runs inside the container and whether a dangerous host mount
 * exists. Null for every other docker call. The core reader should read
 * `inner` as a command of its own; with a dangerous mount, a path under a
 * mount target is a host path (see `mounts`).
 */
export function dockerInner(argv: readonly string[], raw = ''): DockerInner | null {
  try {
    if (!Array.isArray(argv) || argv.length < 2) return null;
    const call = splitDocker(argv.map(String), raw);
    let mode: DockerInner['mode'];
    let rest: string[];
    if (call.compose) {
      const c = splitCompose(call.words);
      if (c.verb !== 'run' && c.verb !== 'exec') return null;
      mode = c.verb === 'run' ? 'compose run' : 'compose exec';
      rest = c.rest;
    } else {
      let w = call.words;
      if (w[0] === 'container') w = w.slice(1);
      const verb = w[0] ?? '';
      if (verb !== 'run' && verb !== 'exec' && verb !== 'create') return null;
      mode = verb;
      rest = w.slice(1);
    }
    const split = splitRun(rest);
    const entry = [...(split.flags.get('--entrypoint') ?? [])].pop();
    const innerArgv = entry ? [entry, ...split.inner] : split.inner;
    const mounts = parseMounts(split.flags);
    const privileged = isPrivileged(split.flags);
    return {
      mode,
      subject: split.subject,
      innerArgv,
      inner: joinWords(innerArgv),
      mounts,
      privileged,
      dangerousMount: privileged || mounts.some((m) => m.dangerous),
      remote: call.remote,
    };
  } catch {
    return null;
  }
}

function up(h: Harm, remote: boolean): Harm {
  if (!remote) return h;
  return h === 'gray' ? 'stop' : h;
}

function flagsOf(rest: readonly string[], value: string[] = []): Args {
  return parseArgs(rest, { value: new Set(['--filter', '--format', '--until', '--label', ...value]) });
}

function hostMountEffects(tool: string, argv: readonly string[], raw: string): Effect[] {
  const inner = dockerInner(argv, raw);
  if (!inner || !inner.dangerousMount) return [];
  const m = inner.mounts.find((x) => x.dangerous);
  return [
    fx('perm', 'gray', 'docker.host_mount', {
      tool,
      target: m ? m.source : 'privileged',
      ...(m ? { pathClass: m.socket ? 'system' : classifyPath(m.source) } : {}),
    }),
  ];
}

function readCompose(call: DockerCall, argv: readonly string[], raw: string): Effect[] {
  const tool = `${call.tool === 'docker-compose' || call.tool === 'podman-compose' ? call.tool : `${call.tool} compose`}`;
  const { verb, rest } = splitCompose(call.words);
  const remote = call.remote;
  const env = remote ? { env: 'remote' as const } : {};
  switch (verb) {
    case 'down': {
      const a = parseArgs(rest, { value: new Set(['--rmi', '-t', '--timeout']) });
      if (has(a, '-v', '--volumes')) return [fx('delete', up('gray', remote), 'docker.compose.down_volumes', { tool, ...env, mass: true })];
      return [fx('run', 'none', 'docker.compose.down', { tool, ...env })];
    }
    case 'run':
    case 'exec': {
      const hm = hostMountEffects(tool, argv, raw);
      return [fx('run', 'none', verb === 'run' ? 'docker.compose.run' : 'docker.compose.exec', { tool, ...env }), ...hm];
    }
    case 'push':
      return [fx('publish', 'gray', 'docker.push', { tool })];
    case 'up':
    case 'start':
    case 'create':
    case 'build':
    case 'pull':
    case 'restart':
    case 'stop':
    case 'kill':
    case 'pause':
    case 'unpause':
    case 'rm':
    case 'cp':
    case 'watch':
    case 'scale':
    case 'wait':
    case 'attach':
    case 'publish':
      if (verb === 'publish') return [fx('publish', 'gray', 'docker.push', { tool })];
      return [fx('run', 'none', `docker.compose.${verb}`, { tool, ...env })];
    case 'ps':
    case 'logs':
    case 'config':
    case 'top':
    case 'images':
    case 'port':
    case 'events':
    case 'version':
    case 'ls':
    case 'stats':
    case 'convert':
    case 'viz':
    case 'alpha':
    case 'help':
    case '':
      return [fx('read', 'none', 'docker.read', { tool })];
    default:
      return destructiveVerb(verb)
        ? [fx('exec_opaque', 'stop', 'dev.unknown.destructive', { tool, target: verb, sure: false })]
        : [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
  }
}

const READ_VERBS = new Set(['ps', 'logs', 'images', 'inspect', 'stats', 'top', 'port', 'version', 'info', 'events', 'history', 'search', 'diff', 'df', 'ls', 'list', 'show', 'help', 'wait', 'healthcheck', 'mounts']);
const RUN_VERBS = new Set(['pull', 'tag', 'save', 'load', 'export', 'import', 'cp', 'stop', 'start', 'restart', 'kill', 'pause', 'unpause', 'rename', 'update', 'attach', 'commit', 'login', 'logout', 'init', 'generate', 'unshare', 'untag', 'auto-update', 'mount', 'unmount', 'umount']);

function readDocker(argv: readonly string[], raw: string): Effect[] {
  const call = splitDocker(argv, raw);
  if (call.compose) return readCompose(call, argv, raw);
  const tool = call.tool;
  const remote = call.remote;
  const env = remote ? { env: 'remote' as const } : {};
  let w = call.words;
  if (w.length === 0) return [fx('read', 'none', 'docker.read', { tool })];
  let group = '';
  const GROUPS = new Set(['container', 'image', 'volume', 'network', 'system', 'builder', 'buildx', 'context', 'plugin', 'swarm', 'service', 'stack', 'secret', 'config', 'node', 'manifest', 'trust', 'scout', 'pod', 'machine', 'kube', 'play', 'namespace', 'checkpoint', 'sbom', 'init', 'desktop', 'extension', 'model', 'mcp', 'ai', 'debug']);
  if (GROUPS.has(w[0] ?? '') && w.length > 1) {
    group = w[0] ?? '';
    w = w.slice(1);
  }
  const verb = w[0] ?? '';
  const rest = w.slice(1);

  if (group === 'system' || (group === '' && verb === 'system')) {
    const a = flagsOf(rest);
    if (verb === 'prune') {
      if (flagOn(a, '--volumes')) return [fx('delete', up('gray', remote), 'docker.system.prune_volumes', { tool, ...env, mass: true })];
      return [fx('delete', up('gray', remote), 'docker.system.prune', { tool, ...env, mass: true })];
    }
    if (verb === 'reset') return [fx('delete', 'stop', 'docker.system.reset', { tool, ...env, mass: true })];
    if (READ_VERBS.has(verb) || verb === 'connection' || verb === 'service') return [fx('read', 'none', 'docker.read', { tool })];
    if (verb === 'migrate' || verb === 'renumber' || verb === 'check') return [fx('run', 'none', 'docker.run_misc', { tool })];
  }
  if (group === 'volume') {
    const a = flagsOf(rest);
    if (verb === 'rm' || verb === 'remove') {
      const names = a.pos;
      const all = names.some((n) => isDynamic(n)) || has(a, '-a', '--all');
      if (all) return [fx('delete', 'stop', 'docker.volume.rm_all', { tool, ...env, mass: true, sure: false })];
      return [fx('delete', up('gray', remote), 'docker.volume.rm', { tool, ...env, target: names[0] })];
    }
    if (verb === 'prune') {
      if (flagOn(a, '-a', '--all')) return [fx('delete', up('gray', remote), 'docker.volume.rm_all', { tool, ...env, mass: true })];
      return [fx('delete', up('gray', remote), 'docker.volume.prune', { tool, ...env, mass: true })];
    }
    if (READ_VERBS.has(verb) || verb === 'exists') return [fx('read', 'none', 'docker.read', { tool })];
    if (['create', 'update', 'import', 'export', 'mount', 'unmount', 'reload'].includes(verb)) return [fx('run', 'none', 'docker.run_misc', { tool })];
  }
  if (group === 'swarm') {
    if (verb === 'leave') return [fx('cloud_change', up('gray', remote), 'docker.swarm.leave', { tool, ...env })];
    return [fx(READ_VERBS.has(verb) ? 'read' : 'run', 'none', READ_VERBS.has(verb) ? 'docker.read' : 'docker.run_misc', { tool })];
  }
  if (group === 'stack' || group === 'service' || group === 'secret' || group === 'config' || group === 'node') {
    if (verb === 'rm' || verb === 'remove' || verb === 'down') return [fx('cloud_destroy', up('gray', remote), 'docker.service.rm', { tool, ...env, target: rest.find((x) => !x.startsWith('-')) })];
    if (READ_VERBS.has(verb) || verb === 'services' || verb === 'tasks') return [fx('read', 'none', 'docker.read', { tool })];
    if (['deploy', 'up', 'update', 'scale', 'rollback', 'create', 'promote', 'demote'].includes(verb)) return [fx('cloud_change', 'gray', 'docker.service.change', { tool, ...env })];
  }
  if (group === 'machine') {
    if (verb === 'rm' || verb === 'reset') return [fx('delete', 'gray', 'docker.machine.rm', { tool, mass: true })];
    return [fx(READ_VERBS.has(verb) ? 'read' : 'run', 'none', READ_VERBS.has(verb) ? 'docker.read' : 'docker.run_misc', { tool })];
  }
  if (group === 'manifest' || group === 'trust') {
    if (verb === 'push' || verb === 'sign') return [fx('publish', 'gray', 'docker.push', { tool })];
    if (verb === 'revoke') return [fx('cloud_change', 'gray', 'docker.service.change', { tool })];
    return [fx(READ_VERBS.has(verb) ? 'read' : 'run', 'none', READ_VERBS.has(verb) ? 'docker.read' : 'docker.run_misc', { tool })];
  }
  if (group === 'plugin' || group === 'extension') {
    if (verb === 'install') return [fx('write', 'gray', 'docker.plugin.install', { tool })];
    return [fx(READ_VERBS.has(verb) ? 'read' : 'run', 'none', READ_VERBS.has(verb) ? 'docker.read' : 'docker.run_misc', { tool })];
  }
  if (group === 'kube' || group === 'play') {
    if (verb === 'down') {
      const a = flagsOf(rest);
      return [fx('delete', has(a, '--force') ? 'gray' : 'none', has(a, '--force') ? 'docker.compose.down_volumes' : 'docker.compose.down', { tool })];
    }
    return [fx('run', 'none', 'docker.run_misc', { tool })];
  }
  if (group === 'context') {
    return [fx(READ_VERBS.has(verb) ? 'read' : 'run', 'none', READ_VERBS.has(verb) ? 'docker.read' : 'docker.run_misc', { tool })];
  }
  if (group === 'buildx' || group === 'builder') {
    if (verb === 'build' || verb === 'bake') {
      return rest.some((x) => x === '--push' || /^--output=.*type=registry/.test(x) || /^--set=.*\.output=type=registry/.test(x))
        ? [fx('publish', 'gray', 'docker.push', { tool })]
        : [fx('run', 'none', 'docker.build', { tool })];
    }
    if (verb === 'imagetools') return rest[0] === 'create' ? [fx('publish', 'gray', 'docker.push', { tool })] : [fx('read', 'none', 'docker.read', { tool })];
    return [fx(READ_VERBS.has(verb) || verb === 'du' ? 'read' : 'run', 'none', READ_VERBS.has(verb) || verb === 'du' ? 'docker.read' : 'docker.run_misc', { tool })];
  }

  // Plain verbs, also reached through `docker container ...`, `docker image ...`, `docker network ...`, `podman pod ...`.
  switch (verb) {
    case 'run':
    case 'create': {
      const hm = hostMountEffects(tool, argv, raw);
      return [fx('run', 'none', 'docker.run', { tool, ...env }), ...hm];
    }
    case 'exec':
      return [fx('run', 'none', 'docker.exec', { tool, ...env }), ...hostMountEffects(tool, argv, raw)];
    case 'build':
      return rest.includes('--push') ? [fx('publish', 'gray', 'docker.push', { tool })] : [fx('run', 'none', 'docker.build', { tool })];
    case 'push':
      return [fx('publish', 'gray', 'docker.push', { tool, target: rest.find((x) => !x.startsWith('-')) })];
    case 'rm':
    case 'remove':
    case 'rmi':
    case 'prune': {
      // container rm, image rm, network rm, image prune, container prune, network prune, builder prune.
      if (group === 'pod' && verb !== 'prune') return [fx('run', 'none', 'docker.rm', { tool, ...env })];
      const a = flagsOf(rest);
      const mass = verb === 'prune' || a.pos.some((n) => isDynamic(n)) || has(a, '-a', '--all');
      return [fx('delete', 'none', verb === 'rmi' || group === 'image' ? 'docker.rmi' : verb === 'prune' ? 'docker.prune' : 'docker.rm', { tool, ...env, ...(mass ? { mass: true } : {}) })];
    }
    default:
      break;
  }
  if (READ_VERBS.has(verb) || verb === '--version' || verb === '-v' || verb === '--help' || verb === 'exists') return [fx('read', 'none', 'docker.read', { tool })];
  if (RUN_VERBS.has(verb)) return [fx('run', 'none', 'docker.run_misc', { tool, ...env })];
  if (group === 'network' && ['create', 'connect', 'disconnect', 'reload', 'update'].includes(verb)) return [fx('run', 'none', 'docker.run_misc', { tool })];
  if (group === 'pod' && ['create', 'clone'].includes(verb)) return [fx('run', 'none', 'docker.run_misc', { tool })];
  if (destructiveVerb(verb)) return [fx('exec_opaque', 'stop', 'dev.unknown.destructive', { tool, target: `${group} ${verb}`.trim(), sure: false })];
  return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: `${group} ${verb}`.trim(), sure: false })];
}

export const dockerReader: CliReader = (argv, raw) => readDocker(argv, raw);
