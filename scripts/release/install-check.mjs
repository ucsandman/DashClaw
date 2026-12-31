#!/usr/bin/env node
/**
 * Install every published package the way a user does, from what this checkout
 * would publish.
 *
 *   npm run install:check
 *
 * Each npm package is packed (no package script runs, exactly as in
 * npm-publish.mjs) and installed into an empty folder with its install scripts
 * on. Then every command starts and every entry point gives the names that
 * users import. The Python package goes into a new virtual environment and every
 * module is imported. It needs the network, and what `npm run derive` builds. A
 * check that needs no network belongs in __tests__/unit/release/packages.test.js.
 *
 * Not covered: the OpenClaw plugin inside a gateway. Its peer `openclaw` is very
 * large and needs a newer Node, so a stand-in gives the plugin the one function
 * that it imports.
 */
import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCandidates } from '../lib/python-candidates.mjs';

const { loadManifest } = createRequire(import.meta.url)('./lib/versions.cjs');
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WINDOWS = process.platform === 'win32';

/**
 * What users import and run. Taking a name away breaks them, so it has to be
 * taken away here too. A command gets arguments that start nothing for good,
 * open nothing and download nothing, and `says` is what it then prints.
 */
const PUBLIC = {
  dashclaw: {
    entries: {
      '.': ['DashClaw', 'ApprovalDeniedError', 'ApprovalPendingError', 'ExecutionClaimError', 'GuardBlockedError', 'OutcomeConfirmationError', 'scrubAct'],
    },
    // It hands over to `npm exec @dashclaw/cli`, which is offline here and says so.
    commands: { dashclaw: { args: ['--help'], says: /ENOTCACHED[^]*@dashclaw(?:%2f|\/)cli/i, exit: 1 } },
  },
  '@dashclaw/cli': {
    commands: { dashclaw: { args: ['--help'], says: /dashclaw up/ } },
  },
  '@dashclaw/mcp-server': {
    entries: {
      '.': ['composeServer', 'createServer', 'registerGovernance', 'PACKAGE_VERSION'],
      './client': ['DashClawClient'],
      './tools': ['TOOL_DEFINITIONS', 'createToolHandlers'],
      './resources': ['RESOURCE_DEFINITIONS', 'createResourceHandlers'],
    },
    commands: { 'dashclaw-mcp': { args: ['--help'], says: /Usage: dashclaw-mcp/ } },
  },
  '@dashclaw/openclaw-plugin': {
    entries: { '.': ['default.id', 'default.register'] },
    standIn: ['openclaw', 'plugin-sdk/plugin-entry', 'export const definePluginEntry = (entry) => entry;'],
  },
  'dashclaw-demo': {
    // It has no harmless option. DOCKER_HOST below leads nowhere, so it stops before it pulls the image.
    commands: { 'dashclaw-demo': { args: [], says: /Docker is required/, exit: 1 } },
  },
};
const PYTHON_NAMES = ['DashClaw', 'DashClawError', 'ApprovalDeniedError', 'ApprovalPendingError', 'ExecutionClaimError', 'GuardBlockedError',
  'IllegalTransitionError', 'OpenClawAgent', 'OutcomeConfirmationError', 'scrub_act'];

/** Loads each entry in a process of its own and prints one line per thing that is wrong. */
const PROBE_JS = `import { createRequire } from 'node:module';
const load = { import: (spec) => import(spec), require: createRequire(import.meta.url) };
for (const [how, spec, names] of JSON.parse(process.argv[2])) {
  try {
    const found = await load[how](spec);
    const gone = names.filter((name) => name.split('.').reduce((at, key) => at?.[key], found) === undefined);
    if (gone.length) console.log(how + ' ' + spec + ' no longer gives ' + gone.join(', '));
  } catch (err) {
    console.log(how + ' ' + spec + ' fails: ' + err.message);
  }
}
`;
const PROBE_PY = `import importlib, pkgutil, sys, dashclaw
for module in pkgutil.walk_packages(dashclaw.__path__, "dashclaw."):
    try:
        importlib.import_module(module.name)
    except Exception as err:
        print("import", module.name, "fails:", err)
gone = [name for name in sys.argv[1:] if not hasattr(dashclaw, name)]
if gone:
    print("dashclaw no longer gives", ", ".join(gone))
`;

const problem = (text, fix) => Object.assign(new Error(text), { fix });

/** Run a program to its end. Windows needs a shell for npm and for the commands that npm installs. */
function run(command, args, { shell = false, ...options }) {
  const viaShell = shell && WINDOWS;
  return new Promise((done) => {
    const child = execFile(command, viaShell ? args.map((arg) => `"${arg}"`) : args, { timeout: 120_000, shell: viaShell, ...options }, (err, stdout, stderr) => {
      done({ exit: err ? err.code ?? 'no answer in time' : 0, stdout: stdout.trim(), output: `${stdout}${stderr}`.trim() });
    });
    child.stdin?.end();
  });
}
/** The end of an output, without the lines of a stack trace. */
const tail = ({ exit, output }) => `exit ${exit}\n${output.split('\n').filter((line) => !/^(?:npm error)?\s*(?:at .*)?$/.test(line)).slice(-12).join('\n')}`;

async function checkNpm({ name, dir }, at) {
  const known = PUBLIC[name];
  if (!known) throw problem('this package is new', 'add its entry points and commands to PUBLIC in scripts/release/install-check.mjs');
  const pkg = JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8'));

  const packed = await run('npm', ['pack', '--ignore-scripts', '--pack-destination', at], { cwd: join(ROOT, dir), shell: true });
  if (packed.exit !== 0) throw problem(`npm pack fails: ${tail(packed)}`, `see "files" in ${dir}/package.json`);
  const tarball = readdirSync(at).find((file) => file.endsWith('.tgz'));
  writeFileSync(join(at, 'package.json'), '{ "private": true }\n');
  // Peers stay out: see the stand-in.
  const peers = pkg.peerDependencies ? ['--legacy-peer-deps'] : [];
  const installed = await run('npm', ['install', `./${tarball}`, '--engine-strict', '--ignore-scripts=false', '--no-audit', '--no-fund', ...peers], { cwd: at, shell: true });
  if (installed.exit !== 0) {
    throw problem(`npm install fails: ${tail(installed)}`, `a file that an install script runs must be in "files", every dependency must be on npm, and "engines" must accept Node ${process.version}: see ${dir}/package.json`);
  }

  const entries = Object.entries(pkg.exports ?? (pkg.main ? { '.': pkg.main } : {}));
  const unnamed = [...entries.map(([key]) => key).filter((key) => !known.entries?.[key]), ...Object.keys(pkg.bin ?? {}).filter((bin) => !known.commands?.[bin])];
  if (unnamed.length) throw problem(`nothing checks ${unnamed.join(', ')}`, 'add it to PUBLIC in scripts/release/install-check.mjs');
  if (known.standIn) {
    const [peer, entry, code] = known.standIn;
    const folder = join(at, 'node_modules', peer);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: peer, type: 'module', exports: { [`./${entry}`]: './entry.js' } }));
    writeFileSync(join(folder, 'entry.js'), code);
  }

  // A home of its own, so no command reads or writes the settings of the person who runs this.
  const home = join(at, 'home');
  mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, npm_config_cache: join(home, 'npm'), npm_config_offline: 'true', DOCKER_HOST: 'tcp://127.0.0.1:1' };
  const wanted = Object.entries(known.entries ?? {}).flatMap(([key, names]) => {
    const spec = name + key.slice(1);
    return pkg.exports?.[key]?.require ? [['import', spec, names], ['require', spec, names]] : [['import', spec, names]];
  });
  writeFileSync(join(at, 'probe.mjs'), PROBE_JS);
  const probe = await run(process.execPath, ['probe.mjs', JSON.stringify(wanted)], { cwd: at, env, timeout: 30_000 });
  if (probe.exit !== 0 || probe.stdout) {
    throw problem(probe.stdout || tail(probe), `give it back in ${dir}. If it goes on purpose, users have to change their code: take it out of PUBLIC in scripts/release/install-check.mjs, and raise the major in release.json`);
  }
  for (const [command, { args, says, exit = 0 }] of Object.entries(known.commands ?? {})) {
    const answer = await run(join('node_modules', '.bin', command), args, { cwd: at, env, shell: true, timeout: 30_000 });
    if (answer.exit !== exit || !says.test(answer.output)) {
      throw problem(`the command ${command} ${args.join(' ')} should print ${says}: ${tail(answer)}`, `its file in "bin" of ${dir}/package.json needs "#!/usr/bin/env node" as its first line and has to run with only its own dependencies installed`);
    }
  }
}

async function checkPython({ dir }, at) {
  // A copy, because the build writes next to the source.
  cpSync(join(ROOT, dir), join(at, 'source'), { recursive: true });
  let made;
  for (const { cmd, args } of getCandidates()) {
    made = await run(cmd, [...args, '-m', 'venv', 'env'], { cwd: at });
    if (made.exit === 0) break;
  }
  if (made.exit !== 0) throw problem(`no Python can make a virtual environment: ${tail(made)}`, 'install Python 3 with its venv module, or set PYTHON');
  const python = join(at, 'env', ...(WINDOWS ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const installed = await run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', './source'], { cwd: at });
  if (installed.exit !== 0) throw problem(`pip install fails: ${tail(installed)}`, `see requires-python, dependencies and build-system in ${dir}/pyproject.toml`);
  writeFileSync(join(at, 'probe.py'), PROBE_PY);
  const probe = await run(python, ['probe.py', ...PYTHON_NAMES], { cwd: at });
  if (probe.exit !== 0 || probe.stdout) {
    throw problem(probe.stdout || tail(probe), `import a package that is not in "dependencies" of ${dir}/pyproject.toml inside try. If a name goes on purpose, take it out of PYTHON_NAMES in scripts/release/install-check.mjs`);
  }
}

const temp = mkdtempSync(join(tmpdir(), 'dashclaw-install-'));
try {
  const targets = Object.values(loadManifest(ROOT).units).flatMap((unit) => unit.publish ?? []);
  await Promise.all([['npm', checkNpm], ['pypi', checkPython]].flatMap(([to, check]) => targets.filter((t) => t.to === to).map(async (target) => {
    const started = Date.now();
    const at = mkdtempSync(join(temp, `${to}-`));
    try {
      await check(target, at);
      process.stdout.write(`ok    ${target.name} from ${target.dir} (${((Date.now() - started) / 1000).toFixed(1)}s)\n`);
    } catch (err) {
      process.exitCode = 1;
      process.stdout.write(`FAIL  ${target.name} from ${target.dir}: ${err.message}\n      fix: ${err.fix ?? 'this is an error in the check itself'}\n`);
    }
  })));
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
