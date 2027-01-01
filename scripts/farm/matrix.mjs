// The public install farm matrix.
//
// A CELL is one fresh machine walking one install path to the first caught
// action: an OS image, a user, a Docker condition, an entry command, an agent.
// The SOURCE (published packages, or the candidate packed from this working
// tree) is chosen per run with `--source`, so the same cell id can be compared
// across both.
//
// The full cross product is several hundred cells. LINUX_CELLS is a covering
// set: every value of every dimension appears, the front door (`bare`) is
// walked on every image, and each agent is walked on more than one entry.
//
// Cell ids are stable. Never rename one: results are compared across runs by
// id. A failure found in the field becomes a new cell here (see README.md).

const distro = (base, nodeVersion, note) => ({ base, nodeVersion, image: `dashclaw-farm:${base.replace(/[^\w.]+/g, '-')}-node${nodeVersion}`, node: Number(nodeVersion.split('.')[0]), note });

export const IMAGES = {
  // Slim images: Node only. No Python, no git, no unzip. This is the machine
  // of someone who installed Node and nothing else.
  n20s: { image: 'node:20-bookworm-slim', node: 20, note: 'Debian 12 slim, no python, no git, no unzip' },
  n22s: { image: 'node:22-bookworm-slim', node: 22, note: 'Debian 12 slim, no python, no git, no unzip' },
  n24s: { image: 'node:24-bookworm-slim', node: 24, note: 'Debian 12 slim, no python, no git, no unzip' },
  // Full images: python3 (no `python`), git, unzip, curl. A developer machine.
  n20f: { image: 'node:20-bookworm', node: 20, note: 'Debian 12, python3 (no python), git, unzip' },
  n22f: { image: 'node:22-bookworm', node: 22, note: 'Debian 12, python3 (no python), git, unzip' },
  n24f: { image: 'node:24-bookworm', node: 24, note: 'Debian 12, python3 (no python), git, unzip' },
  // The full image plus a `python` command, as python-is-python3 or pyenv give.
  n22fp: { image: 'node:22-bookworm', node: 22, pythonAlias: true, note: 'Debian 12, python3 AND python, git, unzip' },
  n26s: { image: 'node:26-bookworm-slim', node: 26, note: 'Debian 12 slim, no python, no git, no unzip' },
  n26f: { image: 'node:26-bookworm', node: 26, note: 'Debian 12, python3 (no python), git, unzip' },
  // After `npm install -g npm`. npm 12 runs no install scripts of dependencies
  // that were not approved, and Node still ships npm 10 and 11.
  n22n: { image: 'node:22-bookworm', node: 22, npm: '12.2.3', note: 'Debian 12, python3, npm 12' },
  n26n: { image: 'node:26-bookworm-slim', node: 26, npm: '12.2.3', note: 'Debian 12 slim, no python, npm 12' },
  // musl libc, BusyBox, no bash, no python.
  n22a: { image: 'node:22-alpine', node: 22, note: 'Alpine (musl), no bash, no python' },
  // Other systems with the official Node build put on top, as nvm, fnm and a
  // download from nodejs.org do. run.mjs builds these images itself.
  u22n24: distro('ubuntu:22.04', '24.24.0', 'Ubuntu 22.04, nothing but Node'),
  u24n24: distro('ubuntu:24.04', '24.24.0', 'Ubuntu 24.04 (also WSL), nothing but Node'),
  d13n24: distro('debian:13-slim', '24.24.0', 'Debian 13, nothing but Node'),
  d11n22: distro('debian:11-slim', '22.24.0', 'Debian 11, nothing but Node'),
  f43n24: distro('fedora:43', '24.24.0', 'Fedora 43, python3'),
  d12n2011: distro('debian:12-slim', '20.11.0', 'an early Node 20 LTS'),
  d12n2212: distro('debian:12-slim', '22.12.0', 'an older Node 22 LTS'),
  al23n24: distro('amazonlinux:2023', '24.24.0', 'Amazon Linux 2023, python 3.9'),
  r9n22: distro('rockylinux:9', '22.24.0', 'Rocky Linux 9, python 3.9'),
  r8n22: distro('rockylinux:8', '22.24.0', 'Rocky Linux 8, the oldest glibc that Node 22 runs on'),
  py36n22: distro('python:3.6-slim-bullseye', '22.24.0', 'Python 3.6 as python3 and python'),
  py314n24: distro('python:3.14-slim', '24.24.0', 'Python 3.14 as python3 and python'),
  a320n22: { image: 'node:22-alpine3.20', node: 22, note: 'an older Alpine, with version 2 of its package manager' },
  al10n24: distro('almalinux:10', '24.24.0', 'AlmaLinux 10, no python'),
  ol9n22: distro('oraclelinux:9', '22.24.0', 'Oracle Linux 9, python 3.9'),
  sidn24: distro('debian:sid-slim', '24.24.0', 'Debian unstable, nothing but Node'),
  u20n22: distro('ubuntu:20.04', '22.24.0', 'Ubuntu 20.04, past its support'),
  u25n24: distro('ubuntu:25.10', '24.24.0', 'Ubuntu 25.10, with the Rust coreutils'),
  kalin24: distro('kalilinux/kali-rolling', '24.24.0', 'Kali, nothing but Node'),
  tumn24: distro('opensuse/tumbleweed', '24.24.0', 'openSUSE Tumbleweed, nothing but Node'),
  azln20: distro('mcr.microsoft.com/azurelinux/base/nodejs:20', '20.19.0', 'Azure Linux'),
  devcn22: distro('mcr.microsoft.com/devcontainers/javascript-node:22', '22.24.0', 'the dev container of VS Code and Codespaces'),
  cin22: distro('cimg/node:22.12', '22.12.0', 'the CircleCI image'),
  archn24: distro('archlinux:latest', '24.24.0', 'Arch, nothing but Node'),
  sus15n24: distro('opensuse/leap:15.6', '24.24.0', 'openSUSE Leap 15.6, nothing but Node'),
};

export const ENTRIES = {
  bare: 'npx --yes dashclaw up --yes --no-browser',
  scoped: 'npx --yes @dashclaw/cli up --yes --no-browser',
  global: 'npm i -g @dashclaw/cli && dashclaw up --yes --no-browser',
  // Not in our documents, but what people type who use another package manager.
  pnpm: 'pnpm dlx @dashclaw/cli up --yes --no-browser',
  yarn: 'yarn dlx @dashclaw/cli up --yes --no-browser',
  bunx: 'bunx @dashclaw/cli up --yes --no-browser',
};

export const AGENTS = ['claude', 'codex', 'hermes', 'openclaw'];
export const USERS = ['root', 'user'];
// absent: no docker command at all. stopped: the docker command exists but no
// daemon answers, which is Docker Desktop installed and not started.
export const DOCKER = ['nodocker', 'stopped'];

// direct: the machine reaches the internet on its own. proxy: the machine sits
// on a network with no route out and must use HTTPS_PROXY, like a laptop on a
// corporate network. Tools that honour the variable (npm) work there. Code
// that opens its own connections does not.
export const NETS = ['direct', 'proxy'];

// Things a stranger's machine may have that no image has. `docker` is added to
// `docker run`, `before` runs in the container's shell before the first command.
export const CONDITIONS = {
  busyport: { before: `node -e 'require("http").createServer((q, r) => r.end("another app")).listen(3000)' & sleep 1`, note: 'another program already serves port 3000' },
  busydb: { before: `node -e 'require("net").createServer((s) => s.end()).listen(5433)' & sleep 1`, note: 'port 5433 is taken' },
  noexec: { docker: ['--tmpfs', '/tmp:rw,noexec,nosuid,mode=1777'], note: 'nothing may run from /tmp, as on hardened servers' },
  small: { docker: ['--memory', '1g', '--memory-swap', '1g', '--cpus', '1'], note: '1 CPU and 1 GB of memory' },
  smallshm: { docker: ['--shm-size', '1m'], note: 'almost no shared memory' },
  nameless: { docker: ['--user', '4321:4321', '-e', 'HOME=/tmp/me', '-w', '/tmp'], before: 'mkdir -p /tmp/me', note: 'a user id without a name, as in many CI and dev containers' },
  spaces: { before: 'mkdir -p "$HOME/My Files" && export HOME="$HOME/My Files" && cd "$HOME"', note: 'a home folder with a space in its name' },
  noscripts: { docker: ['-e', 'npm_config_ignore_scripts=true'], note: 'npm set to run no install scripts' },
  german: { docker: ['-e', 'LANG=de_DE.UTF-8', '-e', 'LC_ALL=de_DE.UTF-8'], note: 'a language that is not installed' },
  production: { docker: ['-e', 'NODE_ENV=production', '-e', 'CI=true', '-e', 'PORT=8080'], note: 'settings that other tools read' },
  configdir: { before: 'mkdir -p "$HOME/claude config" && export CLAUDE_CONFIG_DIR="$HOME/claude config" CODEX_HOME="$HOME/codex" && mkdir -p "$CODEX_HOME"', note: 'settings folders of the agents moved to another place' },
  umask: { before: 'umask 077', note: 'new files are readable by their owner only' },
  project: { before: `mkdir -p "$HOME/shop/app" && cd "$HOME/shop" && echo '{"name":"shop","type":"module","packageManager":"pnpm@9.0.0","workspaces":["app"],"engines":{"node":"18"}}' > package.json && echo 'DATABASE_URL=postgres://a:b@db.invalid/shop' > .env && printf 'engine-strict=true\nsave-exact=true\n' > .npmrc`, note: 'started inside a project with settings of its own' },
  oldkeys: { docker: ['-e', 'NEXTAUTH_SECRET=other', '-e', 'NEXTAUTH_URL=https://shop.invalid', '-e', 'ENCRYPTION_KEY=short'], note: 'server settings of another project in the shell' },
  nodeoptions: { docker: ['-e', 'NODE_OPTIONS=--max-old-space-size=2048 --trace-warnings', '-e', 'HOSTNAME=buildbox', '-e', 'HOST=0.0.0.0'], note: 'options for Node and server names that other tools set' },
  databaseurl: { docker: ['-e', 'DATABASE_URL=postgres://someone:else@db.invalid:5432/app'], note: 'the DATABASE_URL of another project in the shell' },
};

/**
 * `<image> <user> <docker> <entry> <agent>[@<version>] [tags...]`, one cell per line.
 * Without a version the cell takes the agent's newest release.
 *
 * Tags:
 *   baseline   also run against --source published, to show what a stranger
 *              gets today
 *   timing     the cells timed one at a time on a quiet machine
 *              (`--cells tag=timing --serial`)
 *   net=proxy  the cell runs behind a forward proxy (see NETS)
 *   wide       more systems and agent versions than the everyday run
 *   cond=<key> one of CONDITIONS
 */
const COVERING_SET = `
n22f  root nodocker bare   claude   baseline timing
n22f  user nodocker bare   claude   baseline timing
n22f  user nodocker scoped claude   baseline timing
n22f  root nodocker scoped claude   baseline
n22f  root nodocker global claude   baseline timing
n22f  user stopped  scoped claude   baseline timing
n22f  root stopped  bare   claude
n20f  user nodocker bare   claude   timing
n20f  root stopped  global claude
n24f  user nodocker bare   claude   timing
n24f  root nodocker scoped claude
n24f  user stopped  bare   claude
n20s  user nodocker bare   claude
n20s  root nodocker scoped claude
n22s  root nodocker bare   claude
n22s  user stopped  scoped claude
n24s  user nodocker bare   claude
n24s  root nodocker global claude
n26f  user nodocker bare   claude   timing
n26s  root nodocker scoped claude
n22n  user nodocker bare   claude
n22n  root nodocker global claude
n26n  user nodocker scoped codex
n22a  user nodocker bare   claude
n22a  root nodocker scoped claude
n22f  user nodocker bare   codex
n22f  root nodocker global codex
n24f  user nodocker scoped codex
n20f  root stopped  bare   codex
n22f  user nodocker bare   hermes
n22f  root nodocker global hermes
n24f  user nodocker scoped hermes
n22fp user nodocker scoped hermes
n22f  user nodocker bare   openclaw
n22f  root nodocker global openclaw
u24n24 user nodocker bare   claude   wide
u22n24 user nodocker scoped claude   wide
u24n24 root stopped  global claude   wide
d13n24 root nodocker global claude   wide
d11n22 user nodocker bare   claude   wide
f43n24 user nodocker bare   claude   wide
al23n24 user nodocker bare  claude   wide
r9n22  user nodocker bare   claude   wide
archn24 user nodocker bare  claude   wide
sus15n24 user nodocker bare claude   wide
f43n24 root nodocker bare   claude   wide
d12n2011 user nodocker bare  claude   wide
d12n2212 user nodocker bare claude   wide
n22f  user nodocker bare   claude   wide cond=busyport
n22f  user nodocker bare   claude   wide cond=busydb
n22f  user nodocker bare   claude   wide cond=noexec
n22f  user nodocker bare   claude   wide cond=small
n22f  user nodocker bare   claude   wide cond=smallshm
n22f  user nodocker bare   claude   wide cond=nameless
n22f  user nodocker bare   claude   wide cond=spaces
n22f  user nodocker bare   claude   wide cond=noscripts
n22f  user nodocker bare   claude   wide cond=german
n22f  user nodocker bare   claude   wide cond=production
n22f  user nodocker bare   claude   wide cond=databaseurl
n22f  user nodocker bare   claude   wide cond=configdir
n22f  user nodocker bare   claude   wide cond=umask
n22f  root nodocker bare   claude   wide cond=umask
n22f  user nodocker bare   claude   wide cond=project
n22f  user nodocker bare   claude   wide cond=oldkeys
n22f  user nodocker bare   claude   wide cond=nodeoptions
n22f  user nodocker bare   codex    wide cond=configdir
n22f  user nodocker pnpm   claude   wide
n22f  user nodocker yarn   claude   wide
n22f  user nodocker bunx   claude   wide
r8n22 user nodocker bare   claude   wide
py36n22 user nodocker bare claude   wide
py36n22 user nodocker bare codex    wide
py314n24 user nodocker bare claude  wide
py314n24 root nodocker bare codex   wide
al10n24 user nodocker bare claude   wide
ol9n22 user nodocker scoped claude  wide
sidn24 user nodocker bare claude    wide
u20n22 user nodocker bare claude    wide
u25n24 user nodocker bare claude    wide
u25n24 root nodocker bare codex     wide
kalin24 root nodocker bare claude   wide
tumn24 user nodocker bare claude    wide
azln20 user nodocker bare claude    wide
devcn22 user nodocker bare claude   wide
cin22 user nodocker bare claude     wide
a320n22 user nodocker bare claude   wide
a320n22 root nodocker bare claude   wide
u24n24 root nodocker bare   openclaw wide
u24n24 user nodocker bare   openclaw@2026.12.24 wide
n24f  user nodocker bare    openclaw wide
n24f  user nodocker bare    openclaw@2026.11.36 wide
n24f  user nodocker bare    openclaw@2026.12.12 wide
n24f  user nodocker bare    openclaw@2026.10.35 wide
n26s  user nodocker bare    openclaw wide
n24f  user nodocker bare    openclaw@2026.7.35 wide
n24f  user nodocker bare    openclaw@2026.6.35 wide
n22f  user nodocker bare   claude   baseline net=proxy
n22f  user nodocker scoped claude   baseline net=proxy
`;

function parseCells(text) {
  const cells = [];
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    if (parts.length < 5) continue;
    const [image, user, docker, entry, agentSpec, ...rawTags] = parts;
    const [agent, agentVersion = null] = agentSpec.split('@');
    const net = rawTags.includes('net=proxy') ? 'proxy' : 'direct';
    const condition = rawTags.find((t) => t.startsWith('cond='))?.slice(5) ?? null;
    if (condition && !CONDITIONS[condition]) throw new Error(`matrix: unknown condition ${condition}`);
    const tags = rawTags.filter((t) => !t.startsWith('net=') && !t.startsWith('cond='));
    if (!IMAGES[image]) throw new Error(`matrix: unknown image key ${image}`);
    if (!USERS.includes(user)) throw new Error(`matrix: unknown user ${user}`);
    if (!DOCKER.includes(docker)) throw new Error(`matrix: unknown docker state ${docker}`);
    if (!ENTRIES[entry]) throw new Error(`matrix: unknown entry ${entry}`);
    if (!AGENTS.includes(agent)) throw new Error(`matrix: unknown agent ${agent}`);
    cells.push({
      id: `lx-${image}-${user}-${docker}-${entry}-${agent}${agentVersion ? `-${agentVersion}` : ''}${net === 'proxy' ? '-proxy' : ''}${condition ? `-${condition}` : ''}`,
      os: 'linux',
      imageKey: image,
      image: IMAGES[image].image,
      base: IMAGES[image].base ?? null,
      nodeVersion: IMAGES[image].nodeVersion ?? null,
      pythonAlias: Boolean(IMAGES[image].pythonAlias),
      npm: IMAGES[image].npm ?? null,
      user,
      docker,
      entry,
      agent,
      agentVersion,
      net,
      condition,
      tags,
    });
  }
  const seen = new Set();
  for (const cell of cells) {
    if (seen.has(cell.id)) throw new Error(`matrix: duplicate cell id ${cell.id}`);
    seen.add(cell.id);
  }
  return cells;
}

export const LINUX_CELLS = parseCells(COVERING_SET);

/**
 * Picks cells. `filter` is a comma separated list; a cell is kept when it
 * matches ANY item. An item is an exact id (which then selects that one cell
 * only), a `key=value` pair (image, user, docker, entry, agent, net, tag), or a
 * plain substring of the id. Several pairs
 * joined with `+` must all match, for example `agent=codex+user=root`.
 */
export function selectCells(filter, cells = LINUX_CELLS) {
  if (!filter || filter === 'all') return cells;
  const items = filter.split(',').map((s) => s.trim()).filter(Boolean);
  const ids = new Set(cells.map((cell) => cell.id));
  const matchesOne = (cell, item) => {
    // Some ids are the start of another one (`...-claude` and `...-claude-proxy`).
    if (ids.has(item)) return cell.id === item;
    if (!item.includes('=')) return cell.id.includes(item);
    return item.split('+').every((pair) => {
      const [key, value] = pair.split('=');
      if (key === 'tag') return cell.tags.includes(value);
      if (key === 'image') return cell.imageKey === value || cell.image === value;
      return String(cell[key]) === value;
    });
  };
  return cells.filter((cell) => items.some((item) => matchesOne(cell, item)));
}

/** Every dimension value that no selected cell exercises. Empty means covered. */
export function coverageGaps(cells = LINUX_CELLS) {
  const gaps = [];
  const has = (key, value) => cells.some((c) => c[key] === value);
  for (const key of Object.keys(IMAGES)) if (!has('imageKey', key)) gaps.push(`image ${key}`);
  for (const user of USERS) if (!has('user', user)) gaps.push(`user ${user}`);
  for (const docker of DOCKER) if (!has('docker', docker)) gaps.push(`docker ${docker}`);
  for (const entry of Object.keys(ENTRIES)) if (!has('entry', entry)) gaps.push(`entry ${entry}`);
  for (const agent of AGENTS) if (!has('agent', agent)) gaps.push(`agent ${agent}`);
  for (const net of NETS) if (!has('net', net)) gaps.push(`net ${net}`);
  return gaps;
}
