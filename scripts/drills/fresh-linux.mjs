#!/usr/bin/env node
// Fresh-machine entry-path drill (roadmap v8.3) — Linux container twin.
//
// Proves the DISTRIBUTION path (`npx dashclaw up` resolving the published npm
// CLI + GitHub release tarball) inside a disposable, factory-fresh Linux
// container. This is a MAINTAINER instrument — no product UI, not run in CI
// (the CI up-smoke workflow runs from-source on dev-imaged runners; this is
// the distribution-path counterpart, run on demand from the maintainer host).
//
// Usage:
//   node scripts/drills/fresh-linux.mjs [--entry bare|scoped] [--cli <spec>] [--cli-tarball <host path>]
//                                       [--image <image>] [--timeout-min <n>] [--docker-arg <arg>]
//
//   --entry        which command the stranger types (default scoped).
//                   scoped: `npm exec --package=<cli> -- dashclaw up ...`, the
//                   CLI package named directly. This is the long-standing default.
//                   bare:   `npx --yes dashclaw up ...`, the README's literal
//                   command. It goes through the launcher that owns the bare
//                   npm name (sdk/bin/dashclaw-shim.js), which the scoped form
//                   skips. A launcher that exits 0 without doing anything is
//                   only visible here.
//   --cli          npm package spec for the CLI, e.g. @dashclaw/cli@latest (default)
//                   or @dashclaw/cli@0.7.2 to seed a known-broken version.
//                   Ignored with --entry bare: the launcher picks the CLI itself.
//                   `--cli dashclaw@latest` is the form that exercises the
//                   documented `npx dashclaw up` command, including the
//                   `dashclaw` package shim that forwards to @dashclaw/cli.
//                   `--cli dashclaw@5.40.4` seeds the silent-shim break (the
//                   shim exits 0 on Linux and macOS without starting anything).
//   --cli-tarball  host path to an `npm pack` tarball (e.g. an unpublished
//                   `dashclaw` SDK build). Bind mounted read only into the
//                   container and used as the package spec in place of --cli,
//                   so a fix can be drilled before it is published.
//   --image        Docker base image (default node:20-bookworm).
//   --timeout-min  minutes to wait for the platform to become healthy (default 20).
//   --docker-arg   one extra argument for `docker run`, repeatable (for example
//                   a CA bundle mount on a network that re-terminates TLS).
//
// Exits 0 on DRILL_VERDICT PASS, 1 on FAIL, 2 if Docker isn't available or the
// arguments are wrong.
//
// This drill checks one cell. The install farm (scripts/farm/README.md) walks
// the whole matrix of images, users, entries and agents, and can install an
// unreleased tree.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

// In-container mount points. The tarball keeps a .tgz name so npm classifies
// the spec as a tarball file, not a directory.
const CONTAINER_TARBALL_PATH = '/drill-cli/package.tgz';
const CONTAINER_HOST_CA_DIR = '/drill-host-ca';

function parseArgs(argv) {
  const args = {
    cli: '@dashclaw/cli@latest', image: 'node:20-bookworm', timeoutMin: 20, asRoot: false,
    entry: 'scoped', cliGiven: false, cliTarball: null, dockerArgs: [],
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--cli') { args.cli = argv[++i]; args.cliGiven = true; }
    else if (a.startsWith('--cli=')) { args.cli = a.slice('--cli='.length); args.cliGiven = true; }
    else if (a === '--entry') args.entry = argv[++i];
    else if (a.startsWith('--entry=')) args.entry = a.slice('--entry='.length);
    else if (a === '--docker-arg') args.dockerArgs.push(argv[++i]);
    else if (a.startsWith('--docker-arg=')) args.dockerArgs.push(a.slice('--docker-arg='.length));
    else if (a === '--cli-tarball') { args.cliTarball = argv[++i]; args.cliGiven = true; }
    else if (a.startsWith('--cli-tarball=')) { args.cliTarball = a.slice('--cli-tarball='.length); args.cliGiven = true; }
    else if (a === '--image') args.image = argv[++i];
    else if (a.startsWith('--image=')) args.image = a.slice('--image='.length);
    else if (a === '--timeout-min') args.timeoutMin = Number(argv[++i]);
    else if (a.startsWith('--timeout-min=')) args.timeoutMin = Number(a.slice('--timeout-min='.length));
    else if (a === '--as-root') args.asRoot = true;
  }
  return args;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// Host CA pass through, for hosts behind a TLS-intercepting network (corporate
// proxy, sandboxed CI). It is active ONLY when the host environment already
// sets NODE_EXTRA_CA_CERTS or SSL_CERT_FILE to an existing file. On a normal
// maintainer machine both are unset, this returns nothing, and the container
// stays factory fresh. When set, the CA file is bind mounted read only and the
// same variable is pointed at it inside the container; without that, npm and
// the CLI's downloads fail TLS verification before the drill tests anything.
// Proxy variables (HTTPS_PROXY and friends) are deliberately not forwarded: a
// loopback proxy address on the host means a different machine in the container.
function hostCaDockerArgs(env = process.env) {
  const dockerArgs = [];
  const passed = [];
  const mounted = new Map();
  for (const name of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']) {
    const hostPath = env[name] ? path.resolve(env[name]) : null;
    if (!hostPath || !isFile(hostPath)) continue;
    let target = mounted.get(hostPath);
    if (!target) {
      target = `${CONTAINER_HOST_CA_DIR}/ca-${mounted.size}.crt`;
      mounted.set(hostPath, target);
      dockerArgs.push('--mount', `type=bind,source=${hostPath},target=${target},readonly`);
    }
    dockerArgs.push('-e', `${name}=${target}`);
    passed.push(name);
  }
  return { dockerArgs, passed };
}

// Runs inside the container via `bash -lc <SCRIPT> drill <cliSpec> <timeoutSecs> <entry>`.
// $1 = cliSpec, $2 = timeoutSecs, $3 = entry (positional args after the script string).
// Uses `node -e` instead of curl so it works on any node:* base image without
// extra package installs. Avoids bash `${...}` brace expansion so this string
// can live in a JS template literal without JS trying to interpolate it.
const CONTAINER_SCRIPT = `
set -u
CLI_SPEC="$1"
TIMEOUT_SECS="$2"
ENTRY="$3"
echo "DRILL_STEP config PASS entry=$ENTRY cliSpec=$CLI_SPEC image=$(uname -a)"

if [ "$ENTRY" = "bare" ]; then
  # The README's literal command. It resolves the bare npm name, whose
  # launcher starts the real CLI.
  npx --yes dashclaw up --yes --db embedded --no-browser > /tmp/up.log 2>&1 &
else
  npm exec --yes --package="$CLI_SPEC" -- dashclaw up --yes --db embedded --no-browser > /tmp/up.log 2>&1 &
fi
UP_PID=$!
echo "DRILL_STEP up_launch PASS launched pid=$UP_PID"

HEALTHY=0
DEADLINE=$(( $(date +%s) + TIMEOUT_SECS ))
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  if node -e "require('http').get('http://localhost:3000/api/health', (r) => process.exit(r.statusCode===200?0:1)).on('error', () => process.exit(1))"; then
    HEALTHY=1
    break
  fi
  if ! kill -0 "$UP_PID" 2>/dev/null; then
    wait "$UP_PID"
    UP_CODE=$?
    # Lines the command itself printed, leaving out npm's own notices.
    UP_LINES=$(grep -vc '^npm \\(notice\\|warn\\)' /tmp/up.log)
    # Exit code 0 with 0 lines of its own is the silent launcher no-op: the
    # command returned as if it had worked and started nothing.
    echo "DRILL_STEP health_poll FAIL the up process exited (code $UP_CODE, $UP_LINES lines of its own output) before the platform became healthy"
    echo '--- up.log tail ---'
    tail -50 /tmp/up.log || true
    echo "DRILL_VERDICT FAIL"
    exit 1
  fi
  sleep 5
done

if [ "$HEALTHY" -ne 1 ]; then
  echo "DRILL_STEP health_poll FAIL never became healthy within $TIMEOUT_SECS seconds"
  echo '--- up.log tail ---'
  tail -50 /tmp/up.log || true
  echo "DRILL_VERDICT FAIL"
  exit 1
fi
echo "DRILL_STEP health_poll PASS GET /api/health returned 200"

API_KEY=$(node -e "try { console.log(JSON.parse(require('fs').readFileSync(require('os').homedir() + '/.dashclaw/instance.json', 'utf8')).apiKey || '') } catch (e) { console.log('') }")
if [ -z "$API_KEY" ]; then
  echo "DRILL_STEP read_instance_key FAIL could not read apiKey from ~/.dashclaw/instance.json"
  tail -50 /tmp/up.log || true
  echo "DRILL_VERDICT FAIL"
  exit 1
fi
echo "DRILL_STEP read_instance_key PASS read apiKey from instance.json"

HTTP_CODE=$(API_KEY="$API_KEY" node -e "
const http = require('http');
const data = JSON.stringify({agent_id:'smoke-drill-fresh',action_type:'smoke.drill',declared_goal:'v8.3 fresh-machine drill: first governed action'});
const req = http.request('http://localhost:3000/api/actions', { method: 'POST', headers: { 'x-api-key': process.env.API_KEY, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
  let body = '';
  res.on('data', (c) => { body += c; });
  res.on('end', () => { process.stderr.write(body); console.log(res.statusCode); });
});
req.on('error', (e) => { process.stderr.write(e.message); console.log('0'); });
req.write(data);
req.end();
")

if [ "$HTTP_CODE" = "200" ] || [ "$HTTP_CODE" = "201" ]; then
  echo "DRILL_STEP post_action PASS POST /api/actions returned $HTTP_CODE"
  echo "DRILL_VERDICT PASS"
  exit 0
else
  echo "DRILL_STEP post_action FAIL POST /api/actions returned $HTTP_CODE"
  tail -50 /tmp/up.log || true
  echo "DRILL_VERDICT FAIL"
  exit 1
fi
`;

async function main() {
  const args = parseArgs(process.argv);
  if (!['bare', 'scoped'].includes(args.entry)) {
    console.error(`FAIL: --entry must be bare or scoped (got ${args.entry}).`);
    process.exitCode = 2;
    return;
  }
  if (args.entry === 'bare' && args.cliGiven) {
    console.error('[drill] note: --cli and --cli-tarball are ignored with --entry bare. The launcher resolves @dashclaw/cli itself.');
  }

  const dockerCheck = spawnSync('docker', ['version'], { stdio: 'ignore' });
  if (dockerCheck.error || dockerCheck.status !== 0) {
    console.error('FAIL: Docker is not available (docker version failed).');
    console.error('Install Docker Desktop (Windows/Mac) or the docker engine (Linux), then re-run this drill.');
    process.exitCode = 2;
    return;
  }

  // --cli-tarball: mount the host tarball read only and hand npm the
  // in-container path as the package spec.
  let cliSpec = args.cli;
  const tarballArgs = [];
  if (args.cliTarball) {
    const hostTarball = path.resolve(args.cliTarball);
    if (!isFile(hostTarball)) {
      console.error(`FAIL: --cli-tarball is not a readable file: ${hostTarball}`);
      process.exitCode = 1;
      return;
    }
    tarballArgs.push('--mount', `type=bind,source=${hostTarball},target=${CONTAINER_TARBALL_PATH},readonly`);
    cliSpec = CONTAINER_TARBALL_PATH;
    console.log(`[drill] cli tarball: ${hostTarball} (mounted read only at ${CONTAINER_TARBALL_PATH})`);
  }

  const hostCa = hostCaDockerArgs();
  if (hostCa.passed.length > 0) {
    console.log(`[drill] host CA passed through (host sets ${hostCa.passed.join(', ')}); the container is not a pristine network client`);
  }

  const timeoutSecs = String(Math.round(args.timeoutMin * 60));
  console.log(`[drill] image: ${args.image}`);
  console.log(`[drill] entry: ${args.entry}`);
  console.log(`[drill] cli spec: ${args.entry === 'bare' ? '(chosen by the launcher)' : cliSpec}`);
  console.log(`[drill] timeout: ${args.timeoutMin}m`);
  console.log('[drill] running container...');

  // Default persona = the documented QUICK-START stranger: a normal user
  // account with Node 20 (the node:* images ship user `node`). --as-root
  // models a fresh root VPS instead — the class the first-ever run of this
  // drill caught live: embedded Postgres refuses root, so `up` runs it
  // as another account (cli/lib/up/embedded.js).
  const userArgs = args.asRoot ? [] : ['--user', 'node', '-e', 'HOME=/home/node', '-w', '/home/node'];
  const dockerArgs = [
    'run', '--rm', ...userArgs, ...tarballArgs, ...hostCa.dockerArgs, ...args.dockerArgs,
    args.image, 'bash', '-lc', CONTAINER_SCRIPT, 'drill', cliSpec, timeoutSecs, args.entry,
  ];
  const child = spawn('docker', dockerArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

  const steps = [];
  let verdict = null;

  const rlOut = readline.createInterface({ input: child.stdout });
  rlOut.on('line', (line) => {
    console.log(line);
    const stepMatch = line.match(/^DRILL_STEP (\S+) (PASS|FAIL) ?(.*)$/);
    if (stepMatch) {
      steps.push({ id: stepMatch[1], status: stepMatch[2], detail: stepMatch[3] });
    }
    const verdictMatch = line.match(/^DRILL_VERDICT (PASS|FAIL)$/);
    if (verdictMatch) verdict = verdictMatch[1];
  });

  child.stderr.on('data', (chunk) => process.stderr.write(chunk));

  const exitCode = await new Promise((resolve) => {
    child.on('close', (code) => resolve(code ?? 1));
  });

  console.log('');
  console.log('=== Fresh-Linux Drill Result ===');
  for (const step of steps) {
    console.log(`  [${step.status}] ${step.id} — ${step.detail}`);
  }
  console.log(`verdict: ${verdict || (exitCode === 0 ? 'PASS' : 'FAIL')}`);
  console.log(`container exit code: ${exitCode}`);

  process.exitCode = exitCode === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`FAIL: ${err.stack || err.message}`);
  process.exitCode = 1;
});
