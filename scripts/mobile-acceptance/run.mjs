#!/usr/bin/env node
/**
 * Launcher behind `npm run test:mobile`. Finds a Python 3.10 or newer and
 * hands every argument to mobile_acceptance.py.
 *
 * Linux and macOS call it python3. Windows installs it as python, or only as
 * the py launcher, and a bare `python` there can be the Microsoft Store stub,
 * which starts but runs nothing. So each candidate is asked for its version
 * before it is trusted. Set MOBILE_ACCEPTANCE_PYTHON to name one yourself.
 */
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(ROOT, 'mobile_acceptance.py');
const CHECK = 'import sys, importlib.util as u; print("%d.%d" % sys.version_info[:2], "yaml" if u.find_spec("yaml") else "")';

export function candidates(env = process.env, platform = process.platform) {
  const named = env.MOBILE_ACCEPTANCE_PYTHON ? [[env.MOBILE_ACCEPTANCE_PYTHON]] : [];
  const usual = [['python3'], ['python'], ['py', '-3']];
  return [...named, ...(platform === 'win32' ? [usual[2], usual[1], usual[0]] : usual)];
}

export function isUsable(version) {
  const match = /^(\d+)\.(\d+)(?: yaml)?$/.exec(String(version || '').trim());
  return Boolean(match) && Number(match[1]) === 3 && Number(match[2]) >= 10;
}

/** The first usable Python that has PyYAML, else the first usable one, which then says that PyYAML is missing. */
export function findPython(list = candidates(), ask = askVersion) {
  const tried = [];
  let withoutYaml = null;
  for (const argv of list) {
    const version = ask(argv);
    if (isUsable(version)) {
      if (version.includes('yaml')) return { argv, tried };
      withoutYaml ||= argv;
      continue;
    }
    tried.push(`${argv.join(' ')}: ${version ? `version ${version.trim()} is too old` : 'not found'}`);
  }
  return { argv: withoutYaml, tried };
}

function askVersion([command, ...args]) {
  const done = spawnSync(command, [...args, '-c', CHECK], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  return done.status === 0 ? done.stdout : null;
}

function main() {
  const found = findPython();
  if (!found.argv) {
    process.stderr.write(`The mobile acceptance harness needs Python 3.10 or newer. Tried ${found.tried.join('. ')}.\n`);
    process.exit(1);
  }
  const [command, ...args] = found.argv;
  const child = spawn(command, [...args, SCRIPT, ...process.argv.slice(2)], { cwd: ROOT, stdio: 'inherit' });
  // Ctrl+C reaches Python through the terminal. Stay alive until it has cleaned up.
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  child.on('error', (err) => {
    process.stderr.write(`could not start ${command}: ${err.message}\n`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => process.exit(signal ? 130 : code ?? 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
