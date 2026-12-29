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
};

export const ENTRIES = {
  bare: 'npx --yes dashclaw up --yes --no-browser',
  scoped: 'npx --yes @dashclaw/cli up --yes --no-browser',
  global: 'npm i -g @dashclaw/cli && dashclaw up --yes --no-browser',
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

/**
 * `<image> <user> <docker> <entry> <agent> [tags...]`, one cell per line.
 *
 * Tags:
 *   baseline   also run against --source published, to show what a stranger
 *              gets today
 *   timing     the cells timed one at a time on a quiet machine
 *              (`--cells tag=timing --serial`)
 *   net=proxy  the cell runs behind a forward proxy (see NETS)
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
n22f  user nodocker bare   claude   baseline net=proxy
n22f  user nodocker scoped claude   baseline net=proxy
`;

function parseCells(text) {
  const cells = [];
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    if (parts.length < 5) continue;
    const [image, user, docker, entry, agent, ...rawTags] = parts;
    const net = rawTags.includes('net=proxy') ? 'proxy' : 'direct';
    const tags = rawTags.filter((t) => !t.startsWith('net='));
    if (!IMAGES[image]) throw new Error(`matrix: unknown image key ${image}`);
    if (!USERS.includes(user)) throw new Error(`matrix: unknown user ${user}`);
    if (!DOCKER.includes(docker)) throw new Error(`matrix: unknown docker state ${docker}`);
    if (!ENTRIES[entry]) throw new Error(`matrix: unknown entry ${entry}`);
    if (!AGENTS.includes(agent)) throw new Error(`matrix: unknown agent ${agent}`);
    cells.push({
      id: `lx-${image}-${user}-${docker}-${entry}-${agent}${net === 'proxy' ? '-proxy' : ''}`,
      os: 'linux',
      imageKey: image,
      image: IMAGES[image].image,
      pythonAlias: Boolean(IMAGES[image].pythonAlias),
      npm: IMAGES[image].npm ?? null,
      user,
      docker,
      entry,
      agent,
      net,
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
