#!/usr/bin/env node
// Install farm runner.
//
// Default mode runs matrix cells in clean Docker containers, several at a
// time. Each container has its own network namespace, so every cell gets its
// own port 3000 and its own Postgres port: cells cannot collide.
//
//   node scripts/farm/run.mjs --source candidate --cells tag=baseline --parallel 3
//   node scripts/farm/run.mjs --source published --cells tag=baseline
//   node scripts/farm/run.mjs --serial            # one cell at a time, for clean timings
//   node scripts/farm/run.mjs --list
//
// --host runs ONE cell directly on this machine (GitHub runners, a VM):
//
//   node scripts/farm/run.mjs --host --entry bare --agent claude --source candidate --pack <dir>
//
// Flags:
//   --source candidate|published   what to install (default candidate, or $FARM_SOURCE)
//   --app prebuilt|source          the form of the app a candidate run installs (default
//                                  prebuilt, or $FARM_APP): the server bundle, already
//                                  built, or the source tree, installed and built on the
//                                  machine. Ignored for --source published
//   --bundle <file>                use this prebuilt bundle instead of building one
//   --cells <filter>               ids, key=value pairs, or substrings (see matrix.mjs)
//   --parallel <n>                 containers at once (default 2)
//   --serial                       same as --parallel 1
//   --repeat <n>                   run every selected cell n times (default 1)
//   --out <dir>                    results directory (default scripts/farm/results)
//   --pack <dir>                   reuse candidate tarballs from pack.mjs instead of packing
//   --registry <url>               use a farm registry that is already running
//   --timeout-s <n>                hard limit per cell (default 1200)
//   --health-timeout-s <n>         how long the driver waits for /api/health (default 720)
//   --max-load <n>                 before each cell, wait until the 1 minute load average is
//                                  below n (for timings; waits at most 10 minutes, then runs)
//   --retry-infra <n>              rerun a cell that died of an infrastructure failure (default 1)
//   --no-fail                      exit 0 even when cells fail (measurement runs)
//   --host, --entry, --agent, --id, --port   see above
//   --path <entry>-<agent>         --entry and --agent in one word, for example bare-claude
//   --shell default|cmd|powershell|pwsh
//                                  (--host) the shell the entry command is typed into.
//                                  powershell is Windows PowerShell 5.1 with its factory
//                                  execution policy (Restricted), pwsh is PowerShell 7
//   --hide python|none             (--host) take Python off PATH for the whole cell
//   --id-prefix <text>             (--host) cell id becomes <text>-<entry>-<agent>[-<shell>][-nopython]
//
// Environment:
//   FARM_SOURCE          default for --source
//   FARM_APP             default for --app
//   FARM_EXPECTED_CELLS  how many machines run a cell in this workflow. Kept in
//                        the result file, so the summary can say how many of
//                        them reported nothing
//   FARM_PROXY_NETWORK   Docker network for the net=proxy cells (default
//                        farm-proxy-net, created with --internal when missing)
//   FARM_PROXY_URL       a forward proxy that already listens on that network,
//                        for example http://172.31.99.1:3128 (default: start one)
//
// Exit code: 0 when no cell failed, 1 when at least one failed, 2 on usage or
// setup errors. A missing demonstration fails the run, and so does a Windows
// script policy that is not what the README says. Blocked cells and
// infrastructure failures do not fail the run.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, readSync, closeSync, realpathSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closerFor, startForwardProxy } from './forward-proxy.mjs';
import { CONDITIONS, LINUX_CELLS, selectCells, ENTRIES, AGENTS } from './matrix.mjs';
import { packCandidate, REPO_ROOT } from './pack.mjs';
import { startRegistry } from './registry.mjs';
import { summarizeFiles } from './summarize.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DRIVER = join(HERE, 'cell-driver.mjs');
const LOAD_WAIT_MS = 10 * 60_000;
const PORT_FIRST = 3210;
const PORT_LAST = 3299;

function parseArgs(argv) {
  const out = {
    source: process.env.FARM_SOURCE || 'candidate', app: process.env.FARM_APP || 'prebuilt', bundle: null, maxLoad: null, cells: null, parallel: 2, repeat: 1, out: join(HERE, 'results'),
    pack: null, registry: null, timeoutS: 1200, healthTimeoutS: 720, retryInfra: 1,
    noFail: false, list: false, host: false, entry: 'bare', agent: 'claude', id: null, port: 3000,
    shell: 'default', hide: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--source') out.source = next();
    else if (a === '--app') out.app = next();
    else if (a === '--bundle') out.bundle = resolve(next());
    else if (a === '--max-load') out.maxLoad = Number(next());
    else if (a === '--cells') out.cells = next();
    else if (a === '--parallel') out.parallel = Number(next());
    else if (a === '--serial') out.parallel = 1;
    else if (a === '--repeat') out.repeat = Number(next());
    else if (a === '--out') out.out = resolve(next());
    else if (a === '--pack') out.pack = resolve(next());
    else if (a === '--registry') out.registry = next().replace(/\/+$/, '');
    else if (a === '--timeout-s') out.timeoutS = Number(next());
    else if (a === '--health-timeout-s') out.healthTimeoutS = Number(next());
    else if (a === '--retry-infra') out.retryInfra = Number(next());
    else if (a === '--no-fail') out.noFail = true;
    else if (a === '--list') out.list = true;
    else if (a === '--host') out.host = true;
    else if (a === '--entry') out.entry = next();
    else if (a === '--agent') out.agent = next();
    else if (a === '--agent-version') out.agentVersion = next();
    else if (a === '--path') {
      // <entry>-<agent> in one word, which is easier to carry in a CI matrix.
      const value = next();
      const cut = value.indexOf('-');
      out.entry = value.slice(0, cut);
      out.agent = value.slice(cut + 1);
    }
    else if (a === '--id') out.id = next();
    else if (a === '--port') out.port = Number(next());
    else if (a === '--shell') out.shell = next();
    else if (a === '--hide') {
      const value = next();
      out.hide = value === 'none' ? null : value;
    } else if (a === '--id-prefix') out.idPrefix = next();
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown flag: ${a}`);
  }
  if (!['candidate', 'published'].includes(out.source)) throw new Error('--source must be candidate or published');
  if (!['prebuilt', 'source'].includes(out.app)) throw new Error('--app must be prebuilt or source');
  if (out.source === 'published') out.app = 'release';
  if (out.maxLoad !== null && !(out.maxLoad > 0)) throw new Error('--max-load must be a positive number');
  if (!Number.isInteger(out.parallel) || out.parallel < 1) throw new Error('--parallel must be a positive integer');
  if (!Number.isInteger(out.repeat) || out.repeat < 1) throw new Error('--repeat must be a positive integer');
  if (out.host && !ENTRIES[out.entry]) throw new Error(`--entry must be one of ${Object.keys(ENTRIES).join(', ')}`);
  if (out.host && !AGENTS.includes(out.agent)) throw new Error(`--agent must be one of ${AGENTS.join(', ')}`);
  if (!['default', 'cmd', 'powershell', 'pwsh'].includes(out.shell)) throw new Error('--shell must be default, cmd, powershell or pwsh');
  if (out.hide && out.hide !== 'python') throw new Error('--hide must be python or none');
  return out;
}

const round1 = (n) => Math.round(n * 10) / 10;
const load1 = () => Math.round(os.loadavg()[0] * 100) / 100;

/** Waits until the machine is quiet, so a timing is about the product. Returns the seconds waited. */
async function waitForQuiet(maxLoad) {
  const started = Date.now();
  while (os.loadavg()[0] >= maxLoad && Date.now() - started < LOAD_WAIT_MS) {
    await new Promise((r) => setTimeout(r, 2000));
  }
  return Math.round((Date.now() - started) / 1000);
}

function isLoopback(host) {
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host);
}

function listenOnFreePort(server, host) {
  return new Promise((resolveListen, rejectListen) => {
    let port = PORT_FIRST;
    const tryNext = () => {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && port < PORT_LAST) {
          port += 1;
          tryNext();
        } else {
          rejectListen(err);
        }
      });
      server.listen(port, host, () => resolveListen(port));
    };
    tryNext();
  });
}

async function startRegistryOnFreePort(opts) {
  for (let port = PORT_FIRST; port <= PORT_LAST; port += 1) {
    try {
      return await startRegistry({ ...opts, port });
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
    }
  }
  throw new Error(`No free port between ${PORT_FIRST} and ${PORT_LAST} for the farm registry.`);
}

async function startForwardProxyOnFreePort(host, logFile) {
  const log = (line) => {
    try {
      appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // The log is a convenience.
    }
  };
  for (let port = PORT_FIRST; port <= PORT_LAST; port += 1) {
    try {
      return await startForwardProxy({ host, port, log });
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
    }
  }
  throw new Error(`No free port between ${PORT_FIRST} and ${PORT_LAST} for the forward proxy.`);
}

/**
 * A machine whose only way out is a proxy on its own loopback interface (a
 * sandbox, some corporate laptops) cannot hand that address to a container.
 * This relay listens on the Docker bridge address and forwards every byte to
 * that same proxy, so containers go through it exactly as host processes do.
 */
async function startProxyRelay(proxyUrl, bindHost) {
  const target = new URL(proxyUrl);
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 80), target.hostname);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    client.pipe(upstream).pipe(client);
  });
  const close = closerFor(server);
  const port = await listenOnFreePort(server, bindHost);
  return { port, close };
}

function docker(args, opts = {}) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000, ...opts });
}

function bridgeGateway() {
  const res = docker(['network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}']);
  const ip = String(res.stdout || '').trim();
  return res.status === 0 && net.isIP(ip) ? ip : null;
}

/**
 * The Docker network the net=proxy cells run on: no route out, so the only
 * way to the internet is the forward proxy on its gateway address. It is
 * created when missing and never removed (it holds nothing).
 */
function ensureProxyNetwork(name) {
  const gatewayOf = () => {
    const res = docker(['network', 'inspect', name, '-f', '{{.Internal}} {{(index .IPAM.Config 0).Gateway}} {{(index .IPAM.Config 0).Subnet}}']);
    if (res.status !== 0) return null;
    const [internal, gateway, subnet] = String(res.stdout).trim().split(/\s+/);
    if (internal !== 'true') throw new Error(`Docker network ${name} exists but is not --internal, so cells on it would not be behind the proxy.`);
    if (net.isIP(gateway)) return gateway;
    // Docker may leave Gateway empty; it is the first address of the subnet.
    const m = /^(\d+\.\d+\.\d+)\.\d+\//.exec(subnet || '');
    return m ? `${m[1]}.1` : null;
  };
  let gateway = gatewayOf();
  if (!gateway) {
    const made = docker(['network', 'create', '--internal', name]);
    if (made.status !== 0) throw new Error(`Could not create Docker network ${name}: ${String(made.stderr).trim()}`);
    gateway = gatewayOf();
  }
  if (!gateway) throw new Error(`Could not find the gateway address of Docker network ${name}.`);
  return gateway;
}

/** The tag of the latest GitHub release, for "installed X, latest is Y". Best effort. */
async function latestReleaseTag() {
  try {
    // The release page redirects to the tag. Unlike the API it has no hourly
    // limit for anonymous callers.
    const res = await fetch('https://github.com/ucsandman/DashClaw/releases/latest', {
      redirect: 'manual', signal: AbortSignal.timeout(15_000), headers: { 'user-agent': 'dashclaw-farm' },
    });
    const location = res.headers.get('location') || '';
    const m = /\/releases\/tag\/([^/?#]+)/.exec(location);
    return m ? { tag: decodeURIComponent(m[1]) } : { tag: null, error: `HTTP ${res.status}, no tag in the redirect` };
  } catch (err) {
    return { tag: null, error: err.cause?.code || err.message };
  }
}

/** A real Linux docker CLI binary on this host, to mount into "docker stopped" cells. */
function hostDockerCli() {
  if (process.platform !== 'linux') return null;
  const which = spawnSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' });
  const path = String(which.stdout || '').trim();
  if (!path) return null;
  try {
    const real = realpathSync(path);
    const fd = openSync(real, 'r');
    const magic = Buffer.alloc(4);
    readSync(fd, magic, 0, 4, 0);
    closeSync(fd);
    return magic.toString('latin1') === '\x7fELF' ? real : null;
  } catch {
    return null;
  }
}

/** Unpacks one npm release, for the images that replace the one Node ships. */
function fetchNpm(version, dir) {
  const target = join(dir, `npm-${version}`);
  if (existsSync(join(target, 'package.json'))) return target;
  mkdirSync(target, { recursive: true });
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npm, ['pack', `npm@${version}`, '--pack-destination', dir, '--silent'], { stdio: ['ignore', 'ignore', 'inherit'] });
  execFileSync('tar', ['xzf', join(dir, `npm-${version}.tgz`), '-C', target, '--strip-components=1']);
  return target;
}

/**
 * A plain system image with the official Node build in /opt/node and a user
 * called node. Built once and kept, like a pulled image.
 */
function ensureDistroImage({ image, base, nodeVersion }, dir) {
  if (docker(['image', 'inspect', image], { stdio: 'ignore' }).status === 0) return;
  const context = join(dir, `node-${nodeVersion}`);
  if (!existsSync(join(context, 'node', 'bin', 'node'))) {
    mkdirSync(join(context, 'node'), { recursive: true });
    const name = `node-v${nodeVersion}-linux-${process.arch}.tar.gz`;
    execFileSync('curl', ['-fsSL', '-o', join(context, name), `https://nodejs.org/dist/v${nodeVersion}/${name}`], { stdio: 'inherit' });
    execFileSync('tar', ['xzf', join(context, name), '-C', join(context, 'node'), '--strip-components=1', '--no-same-owner']);
    rmSync(join(context, name));
  }
  // Not every base image has useradd. Ubuntu already has a user 1000.
  const dockerfile = [
    `FROM ${base}`,
    'USER root', // some bases end as another user
    'COPY node/ /opt/node/',
    'ENV PATH=/opt/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    "RUN grep -q '^node:' /etc/passwd || { echo 'node:x:1001:1001::/home/node:/bin/sh' >> /etc/passwd && echo 'node:x:1001:' >> /etc/group && mkdir -p /home/node && chown 1001:1001 /home/node; }",
  ].join('\n');
  console.log(`[farm] building ${image}`);
  const built = docker(['build', '-q', '-t', image, '-f', '-', context], { input: dockerfile, timeout: 300_000 });
  if (built.status !== 0) throw new Error(`Could not build ${image}: ${String(built.stderr).trim()}`);
}

/** Small files that get bind mounted into cells to create a condition. */
function writeMountFiles(dir) {
  mkdirSync(dir, { recursive: true });
  const pythonAlias = join(dir, 'python');
  writeFileSync(pythonAlias, '#!/bin/sh\nexec python3 "$@"\n');
  chmodSync(pythonAlias, 0o755);
  // Stands in for the docker CLI where the host binary cannot run in the
  // image (a macOS host, a musl image). It answers the two probes the way an
  // installed CLI with no daemon does.
  const dockerStub = join(dir, 'docker-stub');
  writeFileSync(dockerStub, [
    '#!/bin/sh',
    'case "$1" in',
    '  --version|-v) echo "Docker version 27.0.0, build farm-stub"; exit 0 ;;',
    'esac',
    'echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2',
    'exit 1',
    '',
  ].join('\n'));
  chmodSync(dockerStub, 0o755);
  return { pythonAlias, dockerStub };
}

function parseDriverOutput(text) {
  let result = null;
  let lastStep = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('FARM_RESULT ')) {
      try {
        result = JSON.parse(line.slice('FARM_RESULT '.length));
      } catch {
        // A truncated line: treated as no result.
      }
    } else if (line.startsWith('FARM_STEP ')) {
      lastStep = line.slice('FARM_STEP '.length);
    }
  }
  return { result, lastStep };
}

/** Runs a command, collects its output, and kills it at the hard limit. */
function runWithLimit(cmd, args, { timeoutMs, onTimeout, env, logPath }) {
  return new Promise((resolveRun) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
    let output = '';
    let timedOut = false;
    // The log is written as the cell runs, so a stuck cell can be read live.
    if (logPath) writeFileSync(logPath, '');
    const collect = (chunk) => {
      output += chunk;
      if (!logPath) return;
      try {
        appendFileSync(logPath, chunk);
      } catch {
        // The log is a convenience.
      }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      timedOut = true;
      onTimeout?.(child);
    }, timeoutMs);
    const finish = (code, error) => {
      clearTimeout(timer);
      resolveRun({ code, output, timedOut, error });
    };
    child.on('error', (err) => finish(null, err.message));
    child.on('close', (code) => finish(code, null));
  });
}

function treeAppVersion() {
  try {
    return JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

function syntheticResult(cell, source, fields) {
  return {
    cell: cell.id, entry: cell.entry, agent: cell.agent, source,
    pass: false, blocked: false, failed_stage: null, failure: null,
    t_health: null, t_demo_hold: null, t_first_catch: null,
    demo: { status: source === 'published' ? 'not_available' : 'missing', reason: 'The cell ended with no verdict from the driver.' },
    orphans: [], ...fields,
  };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err.message}\nRun with --help for usage.`);
    process.exit(2);
  }
  if (args.help) {
    // The usage text is the comment block at the top of this file.
    const lines = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1);
    const end = lines.findIndex((l) => !l.startsWith('//'));
    console.log(lines.slice(0, end).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    return;
  }
  if (args.list) {
    const cells = selectCells(args.cells);
    for (const c of cells) console.log(`${c.id.padEnd(44)} ${c.image.padEnd(22)} ${c.tags.join(',')}`);
    console.log(`${cells.length} cells`);
    return;
  }

  mkdirSync(args.out, { recursive: true });
  const runId = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${Math.random().toString(16).slice(2, 6)}`;
  const logsDir = join(args.out, 'logs', runId);
  mkdirSync(logsDir, { recursive: true });
  const resultsPath = join(args.out, `results-${runId}.json`);

  const cleanups = [];
  const running = new Set();
  let stopping = false;
  const shutdown = async (code) => {
    if (stopping) return;
    stopping = true;
    for (const name of running) docker(['kill', name], { stdio: 'ignore' });
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch {
        // Best effort on the way out.
      }
    }
    process.exit(code);
  };
  process.on('SIGINT', () => shutdown(130));
  process.on('SIGTERM', () => shutdown(143));

  // -- Candidate artifacts and the registry that serves them -----------------
  let registryForCells = args.registry;
  let registryForHost = args.registry;
  let manifest = null;
  let gateway = null;
  let packDirUsed = null;
  if (!args.host) {
    const check = docker(['version', '--format', '{{.Server.Version}}']);
    if (check.error || check.status !== 0) {
      console.error('Docker is not available (docker version failed). Start Docker, or use --host to run one cell on this machine.');
      process.exit(2);
    }
    gateway = process.platform === 'linux' ? bridgeGateway() : null;
  }
  if (args.source === 'candidate' && !args.registry) {
    let packDir = args.pack;
    if (!packDir) {
      packDir = join(args.out, 'pack');
      console.log(`[farm] packing the working tree into ${packDir}${args.app === 'prebuilt' && !args.bundle ? ' and building the prebuilt bundle (about a minute)' : ''}`);
      await packCandidate(packDir, { app: args.app, bundle: args.bundle });
    }
    // Containers reach the host on the bridge gateway (Linux) or through
    // Docker Desktop's host.docker.internal, so the registry cannot bind
    // loopback there. A host cell only needs loopback.
    packDirUsed = packDir;
    const bindHost = args.host ? '127.0.0.1' : (gateway || '0.0.0.0');
    const registry = await startRegistryOnFreePort({ packDir, host: bindHost, logFile: join(logsDir, 'registry.log') });
    cleanups.push(() => registry.close());
    manifest = registry.candidate.manifest;
    if (args.app === 'prebuilt' && !manifest.prebuilt) {
      console.error(`${packDir} holds no prebuilt bundle. Pack it with: node scripts/farm/pack.mjs --out ${packDir} --app prebuilt`);
      await shutdown(2);
    }
    registryForHost = registry.url;
    registryForCells = `http://host.docker.internal:${registry.port}`;
    console.log(`[farm] registry on ${bindHost}:${registry.port} serving ${manifest.cli.name}@${manifest.cli.version}, ${manifest.sdk.name}@${manifest.sdk.version}, app ${manifest.app.version} (${args.app})`);
  }

  // -- The work list ---------------------------------------------------------
  let cells;
  if (args.host) {
    const suffix = `${args.shell !== 'default' ? `-${args.shell}` : ''}${args.hide ? `-no${args.hide}` : ''}`;
    cells = [{
      id: args.id || `${args.idPrefix || `host-${process.platform}`}-${args.entry}-${args.agent}${args.agentVersion ? `-${args.agentVersion}` : ''}${suffix}`,
      os: process.platform, entry: args.entry, agent: args.agent, agentVersion: args.agentVersion, tags: ['host'],
    }];
  } else {
    cells = selectCells(args.cells, LINUX_CELLS);
    if (cells.length === 0) {
      console.error(`No cell matches "${args.cells}". Use --list to see the matrix.`);
      await shutdown(2);
    }
  }

  // -- What a container needs to reach the network the way this host does ----
  const caArgs = [];
  const netArgs = [];
  let hostBehindProxy = false;
  const proxyNet = { args: [], registry: null };
  if (!args.host) {
    netArgs.push('--add-host=host.docker.internal:host-gateway');
    const ca = [process.env.NODE_EXTRA_CA_CERTS, process.env.SSL_CERT_FILE].find((p) => p && existsSync(p));
    if (ca) {
      caArgs.push('-v', `${ca}:/farm/ca.crt:ro`);
      for (const name of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'GIT_SSL_CAINFO', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE']) {
        caArgs.push('-e', `${name}=/farm/ca.crt`);
      }
      console.log(`[farm] containers trust the host CA bundle ${ca}`);
    }
    // The "behind a company proxy" cells: a network with no route out, a
    // forward proxy on its gateway, and (for a candidate) a second registry
    // listener there, because the bridge gateway is not reachable from it.
    if (cells.some((c) => c.net === 'proxy')) {
      const networkName = process.env.FARM_PROXY_NETWORK || 'farm-proxy-net';
      const proxyGateway = ensureProxyNetwork(networkName);
      let proxyUrl = process.env.FARM_PROXY_URL;
      if (!proxyUrl) {
        const forward = await startForwardProxyOnFreePort(proxyGateway, join(logsDir, 'forward-proxy.log'));
        cleanups.push(() => forward.close());
        proxyUrl = `http://${proxyGateway}:${forward.port}`;
      }
      proxyNet.args.push('--network', networkName);
      // All four spellings, which is what corporate setup scripts export.
      for (const name of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) proxyNet.args.push('-e', `${name}=${proxyUrl}`);
      for (const name of ['NO_PROXY', 'no_proxy']) proxyNet.args.push('-e', `${name}=localhost,127.0.0.1,${proxyGateway}`);
      if (args.source === 'candidate') {
        if (!packDirUsed) throw new Error('net=proxy cells with --registry are not supported: the registry must listen on the proxy network. Use --pack instead.');
        const second = await startRegistryOnFreePort({ packDir: packDirUsed, host: proxyGateway, logFile: join(logsDir, 'registry-proxy-net.log') });
        cleanups.push(() => second.close());
        proxyNet.registry = `http://${proxyGateway}:${second.port}`;
      }
      console.log(`[farm] proxy cells: network ${networkName} (no route out), forward proxy ${proxyUrl}${proxyNet.registry ? `, registry ${proxyNet.registry}` : ''}`);
    }
    const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
    if (proxy) {
      let proxyForCells = proxy;
      const proxyHost = new URL(proxy).hostname;
      if (isLoopback(proxyHost)) {
        if (!gateway) throw new Error('HTTPS_PROXY points at loopback and the Docker bridge address could not be found, so containers cannot reach it.');
        const relay = await startProxyRelay(proxy, gateway);
        cleanups.push(() => relay.close());
        proxyForCells = `http://host.docker.internal:${relay.port}`;
        console.log(`[farm] HTTPS proxy is on loopback; relaying ${gateway}:${relay.port} to it for containers`);
      }
      const noProxy = [process.env.NO_PROXY || process.env.no_proxy || '', 'host.docker.internal', 'localhost', '127.0.0.1']
        .filter(Boolean).join(',');
      for (const name of ['HTTPS_PROXY', 'https_proxy']) netArgs.push('-e', `${name}=${proxyForCells}`);
      for (const name of ['NO_PROXY', 'no_proxy']) netArgs.push('-e', `${name}=${noProxy}`);
      // This host only reaches the internet through its proxy, and Node's own
      // fetch ignores the variables above. The switch keeps a direct cell on
      // that proxy too, so it behaves like a machine with a plain connection.
      // A net=proxy cell never gets it: there the CLI has to cope by itself.
      netArgs.push('-e', 'NODE_USE_ENV_PROXY=1', '-e', 'NODE_OPTIONS=--disable-warning=UNDICI-EHPA');
      hostBehindProxy = true;
    }
  }

  const mounts = args.host ? null : writeMountFiles(join(args.out, '.mounts'));
  const npmFor = Object.fromEntries((args.host ? [] : [...new Set(cells.map((c) => c.npm).filter(Boolean))])
    .map((version) => [version, fetchNpm(version, join(args.out, '.mounts'))]));
  const dockerCli = args.host ? null : hostDockerCli();
  if (!args.host) for (const cell of new Map(cells.filter((c) => c.base).map((c) => [c.image, c])).values()) ensureDistroImage(cell, join(args.out, '.mounts'));

  const jobs = [];
  for (let rep = 1; rep <= args.repeat; rep += 1) for (const cell of cells) jobs.push({ cell, rep });

  const run = {
    schema: 1,
    id: runId,
    mode: args.host ? 'host' : 'docker',
    source: args.source,
    app: args.app,
    parallel: args.host ? 1 : args.parallel,
    max_load: args.maxLoad,
    host_behind_proxy: hostBehindProxy,
    // A GitHub-hosted machine runs one cell and nothing else.
    github_hosted: Boolean(args.host && process.env.GITHUB_ACTIONS === 'true'),
    expected_cells: Number(process.env.FARM_EXPECTED_CELLS) || null,
    repeat: args.repeat,
    started_at: new Date().toISOString(),
    finished_at: null,
    host: { platform: process.platform, release: os.release(), cpus: os.cpus().length, mem_gb: round1(os.totalmem() / 2 ** 30), node: process.version },
    tree_app_version: treeAppVersion(),
    latest_release: args.source === 'published' ? await latestReleaseTag() : null,
    candidate: manifest ? {
      cli: `${manifest.cli.name}@${manifest.cli.version}`,
      sdk: `${manifest.sdk.name}@${manifest.sdk.version}`,
      app: manifest.app.version,
      app_sha256: manifest.app.sha256 ?? null,
      prebuilt_sha256: manifest.prebuilt?.sha256 ?? null,
      revision: manifest.revision,
      dirty: manifest.dirty,
      packed_at: manifest.packedAt,
    } : null,
  };
  const results = [];
  const save = () => writeFileSync(resultsPath, JSON.stringify({ run, results }, null, 2) + '\n');
  save();

  console.log(`[farm] run ${runId}: ${jobs.length} cell run(s), source ${args.source}, app ${args.app}, ${run.parallel} at a time, load ${load1()} on ${run.host.cpus} cpus`);

  async function runJob({ cell, rep }, attempt = 1) {
    const label = `${cell.id}${args.repeat > 1 ? `#${rep}` : ''}`;
    const logPath = join(logsDir, `${cell.id}.r${rep}${attempt > 1 ? `.try${attempt}` : ''}.log`);
    const driverArgs = [
      '--id', cell.id, '--entry', cell.entry, '--agent', cell.agent, '--source', args.source,
      ...(cell.agentVersion ? ['--agent-version', cell.agentVersion] : []),
      '--health-timeout-s', String(args.healthTimeoutS),
    ];
    // Behind the proxy the app must come from the real release, so the CLI's
    // own downloads are what gets tested.
    const appForm = cell.net === 'proxy' ? 'release' : args.app;
    if (args.source === 'candidate') driverArgs.push('--app', appForm);
    const waited = args.maxLoad === null ? 0 : await waitForQuiet(args.maxLoad);
    const started = Date.now();
    const loadStart = load1();
    let outcome;
    let container = null;
    let dockerCondition = null;

    if (args.host) {
      if (args.source === 'candidate') driverArgs.push('--registry', registryForHost);
      if (args.port !== 3000) driverArgs.push('--port', String(args.port));
      if (args.shell !== 'default') driverArgs.push('--shell', args.shell);
      if (args.hide) driverArgs.push('--hide', args.hide);
      outcome = await runWithLimit(process.execPath, [DRIVER, ...driverArgs], {
        timeoutMs: args.timeoutS * 1000,
        onTimeout: (child) => child.kill('SIGKILL'),
        env: process.env,
        logPath,
      });
    } else {
      const behindProxy = cell.net === 'proxy';
      if (args.source === 'candidate') {
        driverArgs.push('--registry', behindProxy ? proxyNet.registry : registryForCells);
      }
      container = `farm-${runId.slice(-4)}-${cell.id.replace(/^lx-/, '')}-r${rep}${attempt > 1 ? `t${attempt}` : ''}`;
      const dockerArgs = [
        'run', '--rm', '--name', container, ...caArgs, ...(behindProxy ? proxyNet.args : netArgs),
        '-v', `${DRIVER}:/farm/cell-driver.mjs:ro`,
      ];
      if (cell.user === 'user') dockerArgs.push('--user', 'node', '-e', 'HOME=/home/node', '-w', '/home/node');
      if (cell.pythonAlias) dockerArgs.push('-v', `${mounts.pythonAlias}:/usr/local/bin/python:ro`);
      if (cell.npm) dockerArgs.push('-v', `${npmFor[cell.npm]}:/usr/local/lib/node_modules/npm:ro`);
      if (cell.docker === 'stopped') {
        const useReal = dockerCli && !/alpine/.test(cell.image);
        dockerArgs.push('-v', `${useReal ? dockerCli : mounts.dockerStub}:/usr/local/bin/docker:ro`);
        dockerCondition = useReal ? 'real docker CLI, no daemon socket' : 'stub docker CLI that fails like a stopped daemon';
      }
      const condition = CONDITIONS[cell.condition] ?? {};
      dockerArgs.push(...(condition.docker ?? []), cell.image);
      if (condition.before) dockerArgs.push('sh', '-c', `${condition.before}; exec node /farm/cell-driver.mjs "$@"`, 'sh', ...driverArgs);
      else dockerArgs.push('node', '/farm/cell-driver.mjs', ...driverArgs);
      running.add(container);
      outcome = await runWithLimit('docker', dockerArgs, {
        timeoutMs: args.timeoutS * 1000,
        onTimeout: () => docker(['kill', container], { stdio: 'ignore' }),
        env: process.env,
        logPath,
      });
      running.delete(container);
    }

    const { result: parsed, lastStep } = parseDriverOutput(outcome.output);
    const seconds = round1((Date.now() - started) / 1000);
    let result = parsed;
    const forms = { app_requested: appForm };
    if (!result && outcome.timedOut) {
      result = syntheticResult(cell, args.source, {
        ...forms,
        failed_stage: 'timeout',
        failure: `The cell hit the hard limit of ${args.timeoutS}s. Last step: ${lastStep || 'none'}.`,
        logs: { driver: outcome.output.split(/\r?\n/).filter(Boolean).slice(-15) },
      });
    } else if (!result) {
      // The driver always prints a verdict. No verdict and no timeout means
      // something outside the cell ended it: the Docker daemon restarted, the
      // image could not start, the host ran out of memory.
      result = syntheticResult(cell, args.source, {
        ...forms,
        infra: true,
        failed_stage: 'infrastructure',
        failure: `The cell ended with no verdict (exit code ${outcome.code}${outcome.error ? `, ${outcome.error}` : ''}). Last step: ${lastStep || 'none'}.`,
        logs: { driver: outcome.output.split(/\r?\n/).filter(Boolean).slice(-15) },
      });
    }
    result.runner = {
      run: runId, rep, attempt, container, seconds, parallel: run.parallel, github_hosted: run.github_hosted,
      load_start: loadStart, load_end: load1(), waited_for_quiet_s: waited, host_cpus: run.host.cpus, log: logPath,
    };
    if (!args.host) {
      result.cell_spec = { image: cell.image, image_key: cell.imageKey, user: cell.user, docker: cell.docker, net: cell.net, condition: cell.condition, python_alias: cell.pythonAlias, npm: cell.npm, tags: cell.tags };
      if (dockerCondition) result.cell_spec.docker_condition = dockerCondition;
    }

    const verdict = result.infra ? 'INFRA' : result.pass ? 'PASS' : result.blocked ? 'BLOCKED' : 'FAIL';
    const demo = result.demo?.status === 'held' ? `${result.t_demo_hold}s` : (result.demo?.status ?? '-');
    const times = `health ${result.t_health ?? '-'}s, simulated catch ${demo}, own hook ${result.t_first_catch ?? '-'}s`;
    const why = result.pass ? '' : ` [${result.failed_stage}] ${(result.blocked_reason || result.failure || '').slice(0, 150)}`;
    console.log(`[farm] ${verdict.padEnd(7)} ${label.padEnd(46)} ${times}, wall ${seconds}s, load ${loadStart} to ${result.runner.load_end}${why}`);
    if (args.host || process.env.CI) {
      // On a hosted runner the job log is all there is to read without
      // downloading an artifact. The driver has already masked every secret.
      for (const { t, line } of result.timeline ?? []) console.log(`  ${String(t).padStart(6)}s  ${line}`);
      if (!result.pass) {
        if (result.failure || result.blocked_reason) console.log(`  why: ${result.failure || result.blocked_reason}`);
        for (const [name, lines] of Object.entries(result.logs ?? {})) console.log(`  --- ${name}\n${[].concat(lines).map((l) => `  | ${l}`).join('\n')}`);
      }
    }

    if (result.infra && attempt <= args.retryInfra && !stopping) {
      console.log(`[farm] rerunning ${label} after an infrastructure failure (attempt ${attempt + 1})`);
      results.push({ ...result, superseded: true });
      save();
      return runJob({ cell, rep }, attempt + 1);
    }
    results.push(result);
    save();
    return result;
  }

  // -- Worker pool -----------------------------------------------------------
  let cursor = 0;
  const workers = Array.from({ length: Math.min(run.parallel, jobs.length) }, async () => {
    while (cursor < jobs.length && !stopping) {
      const job = jobs[cursor];
      cursor += 1;
      await runJob(job);
    }
  });
  await Promise.all(workers);

  run.finished_at = new Date().toISOString();
  save();
  for (const fn of cleanups.reverse()) await fn();

  const summary = summarizeFiles([resultsPath], args.out, { oneMachine: true });
  console.log('');
  console.log(summary.headline);
  console.log(`[farm] results: ${resultsPath}`);
  console.log(`[farm] summary: ${join(args.out, 'latest.md')}`);

  const failed = results.filter((r) => !r.superseded && !r.infra && ((!r.pass && !r.blocked) || r.demo?.status === 'missing' || r.policy_check?.as_documented === false)).length;
  process.exit(failed > 0 && !args.noFail ? 1 : 0);
}

main().catch((err) => {
  console.error(`[farm] ${err.stack || err.message}`);
  process.exit(2);
});
