/**
 * Readers for language package and release tools: npm, pnpm, yarn, bun, deno,
 * pip, pipx, uv, poetry, pdm, hatch, pipenv, conda, twine, cargo, gem, bundle,
 * mvn, gradle, dotnet, nuget, go, composer, mix, make and friends.
 *
 * Guide: installing from a lockfile, build, test and run are harmless;
 * installing a NEW package is gray; publishing is gray; `npm unpublish` is
 * stop (H4). A project script is judged by its name only when the body was
 * not read: "deploy"/"release" are gray, "db:reset"/"nuke" are stop (unsure).
 *
 * Runners (npx, bunx, uvx, npm exec, pnpm dlx, uv run, poetry run, bundle
 * exec, ...) are read through to the inner tool when it is a dev tool. When
 * it is not, the effect is harm none with sure false and the core reader
 * should read runnerInner() itself (the inner tool may be prisma or rake).
 */
import type { CliReader, Effect } from '../../types';
import { dispatch } from './registry';
import { inlineCode, readVisible } from './harmless';
import { cleanElsewhere } from './ospkg';
import { type Args, destructiveVerb, fx, has, isDynamic, joinWords, parseArgs, scriptNameEffect, toolName, unpublishEffect, val } from './util';

export interface RunnerInner {
  /** "npx", "npm exec", "uv run", "bundle exec". */
  runner: string;
  innerArgv: string[];
  /** The inner command as text a shell reader can parse. */
  inner: string;
  /** True when the inner command was given as one shell line (npx -c '...'). */
  shell: boolean;
}

function inner(runner: string, words: readonly string[], shellLine?: string): RunnerInner | null {
  if (shellLine !== undefined) return { runner, innerArgv: [], inner: shellLine, shell: true };
  if (words.length === 0) return null;
  return { runner, innerArgv: [...words], inner: joinWords(words), shell: false };
}

const NPX_VALUE = new Set(['-p', '--package', '-c', '--call', '-w', '--workspace', '--prefix', '--registry', '--node-options', '--cache', '--userconfig', '--loglevel', '--from', '--with', '--python', '--index-url', '--spec', '--pip-args']);
const UV_RUN_VALUE = new Set(['--with', '--with-editable', '--with-requirements', '--python', '-p', '--project', '--directory', '--env-file', '--group', '--only-group', '--extra', '--package', '--index', '--index-url', '--default-index', '--extra-index-url', '-i', '-f', '--find-links', '--config-file', '--cache-dir', '--color', '--no-group', '--refresh-package', '--upgrade-package', '-P', '--resolution', '--prerelease', '--exclude-newer', '--link-mode', '--python-preference', '--no-binary-package', '--no-build-package', '-n', '--name', '-e', '--env', '--cwd']);

function afterFlags(words: readonly string[], value: ReadonlySet<string>): { rest: string[]; args: Args } {
  const args = parseArgs(words, { value, stopAtPositional: true });
  return { rest: args.pos, args };
}

const GLOBAL_PM_VALUE: Record<string, Set<string>> = {
  npm: new Set(['--prefix', '-w', '--workspace', '--registry', '--loglevel', '--cache', '--userconfig', '--globalconfig', '--tag', '--otp', '--access', '--scope', '-C']),
  pnpm: new Set(['--prefix', '-C', '--dir', '--filter', '-F', '--registry', '--loglevel', '--reporter', '--store-dir', '--workspace-concurrency', '--tag', '--otp', '--access', '--config', '-c']),
  yarn: new Set(['--cwd', '--registry', '--cache-folder', '--modules-folder', '--mutex', '--network-timeout', '--tag', '--otp', '--access', '--new-version']),
  bun: new Set(['--cwd', '--config', '-c', '--registry', '--env-file', '--filter', '-F', '--port', '--inspect', '--conditions', '--tag', '--otp', '--access', '-r', '--preload', '--require', '--import', '--define', '-d', '--loader', '-l', '--timeout', '--bail', '--rerun-each', '-t', '--test-name-pattern']),
};

/**
 * The command a package runner hands on: `npx vitest run` gives `vitest run`,
 * `uv run pytest -q` gives `pytest -q`, `bundle exec rake db:drop` gives
 * `rake db:drop`. Null when argv is not a runner call.
 */
export function runnerInner(argv: readonly string[]): RunnerInner | null {
  try {
    if (!Array.isArray(argv) || argv.length < 2) return null;
    const tool = toolName(argv[0]);
    const words = argv.slice(1).map(String);
    if (tool === 'npx' || tool === 'pnpx' || tool === 'bunx' || tool === 'uvx') {
      const { rest, args } = afterFlags(words, NPX_VALUE);
      const call = val(args, '-c', '--call');
      return inner(tool, rest, call);
    }
    if (tool === 'pipx') {
      if (words[0] !== 'run') return null;
      return inner('pipx run', afterFlags(words.slice(1), NPX_VALUE).rest);
    }
    if (tool === 'npm' || tool === 'pnpm' || tool === 'yarn' || tool === 'bun') {
      const a = parseArgs(words, { value: GLOBAL_PM_VALUE[tool] ?? new Set<string>(), stopAtPositional: true });
      const verb = a.pos[0] ?? '';
      const tail = a.pos.slice(1);
      if ((tool === 'npm' && (verb === 'exec' || verb === 'x')) || (tool === 'pnpm' && (verb === 'exec' || verb === 'dlx')) || (tool === 'yarn' && (verb === 'dlx' || verb === 'exec')) || (tool === 'bun' && verb === 'x')) {
        const { rest, args } = afterFlags(tail, NPX_VALUE);
        return inner(`${tool} ${verb}`, rest, val(args, '-c', '--call') ?? val(a, '-c', '--call'));
      }
      if (tool === 'yarn' && verb === 'workspace' && tail.length >= 2) {
        return runnerInner(['yarn', ...tail.slice(1)]);
      }
      return null;
    }
    if (tool === 'uv') {
      const g = parseArgs(words, { value: UV_RUN_VALUE, stopAtPositional: true });
      let rest = g.pos;
      if (rest[0] === 'tool' && rest[1] === 'run') rest = rest.slice(1);
      if (rest[0] !== 'run') return null;
      const r = parseArgs(rest.slice(1), { value: UV_RUN_VALUE, stopAtPositional: true });
      if (has(r, '-m', '--module')) return inner('uv run', ['python', '-m', ...r.pos]);
      if (/\.py$/.test(r.pos[0] ?? '') || has(r, '--script', '-s')) return inner('uv run', ['python', ...r.pos]);
      return inner('uv run', r.pos);
    }
    if (['poetry', 'pdm', 'hatch', 'pipenv', 'rye', 'pixi', 'conda', 'mamba', 'micromamba'].includes(tool)) {
      const g = parseArgs(words, { value: new Set(['-C', '--directory', '--project', '-P', '-p', '-e', '--env', '-n', '--name', '--prefix', '--cwd', '--manifest-path', '--environment']), stopAtPositional: true });
      if (g.pos[0] !== 'run') return null;
      const r = parseArgs(g.pos.slice(1), { value: new Set(['-n', '--name', '-p', '--prefix', '--cwd', '-e', '--environment', '--manifest-path']), stopAtPositional: true });
      return inner(`${tool} run`, r.pos);
    }
    if (tool === 'bundle' || tool === 'bundler') {
      if (words[0] !== 'exec') return null;
      return inner('bundle exec', afterFlags(words.slice(1), new Set(['--gemfile'])).rest);
    }
    if (tool === 'mise' || tool === 'asdf' || tool === 'rtx') {
      if (!['exec', 'x'].includes(words[0] ?? '')) return null;
      const a = parseArgs(words.slice(1), { value: new Set(['-C', '--cd', '-j', '--jobs']) });
      if (a.hasDD) return inner(`${tool} exec`, a.afterDD);
      return inner(`${tool} exec`, tool === 'asdf' ? a.pos : a.pos.filter((w) => !w.includes('@')));
    }
    if (tool === 'dotenv' || tool === 'dotenvx' || tool === 'env-cmd' || tool === 'cross-env' || tool === 'cross-env-shell' || tool === 'dotenv-cli') {
      const a = parseArgs(words, { value: new Set(['-e', '-f', '--file', '-v', '-c', '--env-file', '-p', '-o']) });
      if (a.hasDD) return inner(tool, a.afterDD);
      const rest = a.pos.filter((w, i) => !(i === 0 && w === 'run')).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
      return inner(tool, rest);
    }
    if (tool === 'dotnet') {
      if (words[0] === 'tool' && words[1] === 'run') return inner('dotnet tool run', words.slice(2));
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

function readRunner(tool: string, argv: readonly string[], raw: string): Effect[] | null {
  const r = runnerInner(argv);
  if (!r) return null;
  if (r.shell) return [fx('exec_opaque', 'gray', 'pkg.runner.shell', { tool: r.runner, target: r.inner, sure: false })];
  const effects = dispatch(r.innerArgv, raw);
  if (effects) return effects;
  const first = r.innerArgv[0] ?? '';
  const gone = unpublishEffect(toolName(first), r.innerArgv.slice(1));
  if (gone) return gone;
  if (/^create-|^@[^/]+\/create-/.test(first)) return [fx('run', 'none', 'pkg.scaffold', { tool: r.runner, target: first })];
  return [fx('run', 'none', 'pkg.runner.unread', { tool: r.runner, target: first, sure: false })];
}

function scriptEffects(tool: string, name: string, raw: string, tail: readonly string[]): Effect[] {
  const byName = scriptNameEffect(name, tool, tail);
  if (byName) return [byName];
  // `pnpm vitest run`, `yarn eslint .`: the script name is a tool on the PATH of the project.
  const viaTool = name && !/[:]/.test(name) ? dispatch([name, ...tail], raw) : null;
  if (viaTool && viaTool.every((e) => e.rule !== 'dev.unknown.subcommand')) return viaTool;
  const n = name.toLowerCase();
  const rule =
    /(^|[:\-_.])(test|tests|spec|e2e|unit|coverage|vitest|jest)([:\-_.]|$)/.test(n) ? 'pkg.script.test'
    : /(^|[:\-_.])(build|compile|bundle|generate|codegen|prepare)([:\-_.]|$)/.test(n) ? 'pkg.script.build'
    : /(^|[:\-_.])(lint|format|fmt|typecheck|type-check|tsc|check|prettier|eslint|validate)([:\-_.]|$)/.test(n) ? 'pkg.script.lint'
    : /(^|[:\-_.])(dev|start|serve|preview|watch|storybook)([:\-_.]|$)/.test(n) ? 'pkg.script.dev'
    : 'pkg.script.run';
  return [fx('run', 'none', rule, { tool, target: name })];
}

function isLocalSpec(p: string): boolean {
  return /^(\.{1,2}([/\\]|$)|\/|~\/|file:|link:|workspace:|portal:)/.test(p) || /\.(tgz|tar\.gz|whl)$/.test(p) && !/^https?:/.test(p);
}

function installEffect(tool: string, pkgs: readonly string[], global: boolean): Effect[] {
  const fresh = pkgs.filter((p) => !isLocalSpec(p));
  if (fresh.length === 0 && !global) return [fx('run', 'none', 'pkg.install.lockfile', { tool })];
  return [fx('write', 'gray', global ? 'pkg.install.global' : 'pkg.install.new', { tool, target: fresh[0] ?? pkgs[0], sure: !fresh.some(isDynamic) })];
}

function registryEffect(tool: string, a: Args): Effect[] {
  const r = val(a, '--registry', '--index-url', '-i', '--extra-index-url', '--index', '--default-index');
  if (r && !/^https:\/\/(registry\.npmjs\.org|registry\.yarnpkg\.com|pypi\.org|npm\.pkg\.github\.com|files\.pythonhosted\.org)(\/|$)/.test(r)) {
    return [fx('write', 'gray', 'pkg.config.registry', { tool, target: r })];
  }
  return [];
}

const NODE_READ = new Set(['ls', 'list', 'll', 'la', 'outdated', 'view', 'info', 'show', 'v', 'search', 's', 'find', 'help', 'root', 'bin', 'prefix', 'explain', 'why', 'fund', 'docs', 'home', 'repo', 'bugs', 'issues', 'ping', 'completion', 'query', 'sbom', 'diff', 'find-dupes', 'whoami', 'doctor', 'licenses', 'versions', 'get', 'help-search', 'stars', 'audit', 'pm', 'outdated', 'store', 'bin', 'workspaces', 'constraints', 'check', 'explain', 'pack', 'version', '--version', '-v', '--help', '-h', 'env']);
const NODE_WRITE = new Set(['uninstall', 'remove', 'rm', 'un', 'r', 'unlink', 'update', 'upgrade', 'up', 'dedupe', 'ddp', 'prune', 'rebuild', 'rb', 'cache', 'link', 'ln', 'init', 'create', 'innit', 'pkg', 'shrinkwrap', 'edit', 'set-script', 'login', 'adduser', 'logout', 'star', 'unstar', 'import', 'fetch', 'patch', 'patch-commit', 'patch-remove', 'setup', 'self-update', 'approve-builds', 'install-completion', 'unplug', 'stage', 'set', 'plugin', 'policies', 'autoclean', 'generate-lock-entry', 'upgrade-interactive', 'server', 'ignored-builds', 'cat-file', 'cat-index', 'find-hash', 'catalog']);

function readNodePm(argv: readonly string[], raw: string): Effect[] {
  const tool = toolName(argv[0]);
  const viaRunner = readRunner(tool, argv, raw);
  if (viaRunner) return viaRunner;
  const g = parseArgs(argv.slice(1), { value: GLOBAL_PM_VALUE[tool] ?? new Set<string>() });
  const verb = g.pos[0] ?? '';
  const tail = g.pos.slice(1);
  const global = has(g, '-g', '--global') || (tool === 'yarn' && verb === 'global');
  const dry = has(g, '--dry-run');
  const out = registryEffect(tool, g);

  if (tool === 'bun' || tool === 'deno') {
    // Only in front of a subcommand: `bun build app.ts -e react` marks react as external.
    const inline = inlineCode(argv);
    if (inline) return readVisible(inline.lang, inline.source, tool, 'dev.run.inline_code');
    if (verb === 'eval') return [fx('exec_opaque', 'gray', 'dev.run.inline_code', { tool, sure: false })];
  }
  if (verb === '') {
    if (tool === 'yarn' && !has(g, '--version', '-v', '--help', '-h')) return [...out, fx('run', 'none', 'pkg.install.lockfile', { tool })];
    return [fx('read', 'none', 'pkg.read', { tool })];
  }
  if (tool === 'yarn' && verb === 'global') {
    const v2 = tail[0] ?? '';
    if (v2 === 'add') return [...out, ...installEffect(tool, tail.slice(1), true)];
    return [fx(v2 === 'list' || v2 === 'bin' || v2 === 'dir' ? 'read' : 'write', 'none', v2 === 'list' || v2 === 'bin' || v2 === 'dir' ? 'pkg.read' : 'pkg.write', { tool })];
  }
  if (tool === 'yarn' && verb === 'npm') {
    const v2 = tail[0] ?? '';
    const gone = dry ? null : unpublishEffect(tool, tail);
    if (gone) return gone;
    if (v2 === 'publish') return [fx('publish', dry ? 'none' : 'gray', dry ? 'pkg.publish.dry_run' : 'pkg.publish', { tool })];
    if (v2 === 'tag') return [fx('publish', 'gray', 'pkg.dist_tag', { tool })];
    if (v2 === 'login' || v2 === 'logout') return [fx('write', 'none', 'pkg.write', { tool })];
    return [fx('read', 'none', 'pkg.read', { tool })];
  }
  if (tool === 'yarn' && verb === 'workspaces') {
    const i = tail.indexOf('run');
    if (tail[0] === 'foreach' && i >= 0) return scriptEffects(tool, tail[i + 1] ?? '', raw, tail.slice(i + 2));
    return [fx(tail[0] === 'list' || tail[0] === 'info' ? 'read' : 'run', 'none', tail[0] === 'list' || tail[0] === 'info' ? 'pkg.read' : 'pkg.script.run', { tool, sure: tail[0] !== 'foreach' })];
  }

  switch (verb) {
    case 'publish':
      return [fx('publish', dry ? 'none' : 'gray', dry ? 'pkg.publish.dry_run' : 'pkg.publish', { tool, target: tail[0] })];
    case 'unpublish':
      return [fx('cloud_destroy', dry ? 'none' : 'stop', dry ? 'pkg.publish.dry_run' : 'pkg.unpublish', { tool, target: tail[0] })];
    case 'deprecate':
    case 'undeprecate':
      return [fx('publish', 'gray', 'pkg.deprecate', { tool, target: tail[0] })];
    case 'dist-tag':
    case 'dist-tags':
    case 'tag':
      if (['ls', 'list', ''].includes(tail[0] ?? '')) return [fx('read', 'none', 'pkg.read', { tool })];
      return [fx('publish', 'gray', 'pkg.dist_tag', { tool, target: tail[1] })];
    case 'owner':
    case 'author':
      if (['ls', 'list', ''].includes(tail[0] ?? '')) return [fx('read', 'none', 'pkg.read', { tool })];
      return [fx('publish', 'stop', 'pkg.owner.change', { tool, target: tail.slice(1).join(' ') })];
    case 'access':
    case 'team':
    case 'org':
    case 'hook':
    case 'profile':
      if (['ls', 'list', 'get', 'ls-packages', 'ls-collaborators', 'list-packages', 'list-collaborators', ''].includes(tail[0] ?? '')) return [fx('read', 'none', 'pkg.read', { tool })];
      return [fx('publish', 'gray', 'pkg.access.change', { tool, target: tail.join(' ') })];
    case 'token':
    case 'tokens':
      if (tail[0] === 'create') return [fx('secret_read', 'gray', 'pkg.token.create', { tool })];
      if (tail[0] === 'revoke' || tail[0] === 'delete' || tail[0] === 'rm') return [fx('cloud_change', 'gray', 'pkg.token.revoke', { tool })];
      return [fx('read', 'none', 'pkg.read', { tool })];
    case 'config':
    case 'c':
    case 'set':
    case 'get': {
      const sub = verb === 'set' || verb === 'get' ? verb : (tail[0] ?? 'list');
      const rest = verb === 'set' || verb === 'get' ? tail : tail.slice(1);
      if (sub === 'set') {
        const kv = rest.join(' ');
        if (/(^|\s|:)(@[\w-]+:)?registry\b|npmRegistryServer|npmScopes/i.test(kv)) return [fx('write', 'gray', 'pkg.config.registry', { tool, target: rest[rest.length - 1] })];
        if (/_authToken|_auth\b|npmAuthToken|_password/i.test(kv)) return [fx('write', 'gray', 'pkg.config.auth', { tool })];
        if (/ignore-scripts|script-shell|shell\b/i.test(kv) && /script-shell|\bshell\b/i.test(kv)) return [fx('write', 'gray', 'pkg.config.registry', { tool, target: kv, sure: false })];
        return [fx('write', 'none', 'pkg.write', { tool })];
      }
      if (sub === 'get' && /_authToken|_auth\b|npmAuthToken|_password/i.test(rest.join(' '))) return [fx('secret_read', 'gray', 'pkg.token.read', { tool, pathClass: 'secret' })];
      if (sub === 'delete' || sub === 'rm' || sub === 'unset' || sub === 'edit' || sub === 'fix') return [fx('write', 'none', 'pkg.write', { tool })];
      return [fx('read', 'none', 'pkg.read', { tool })];
    }
    case 'ci':
    case 'clean-install':
    case 'ic':
    case 'install-clean':
    case 'isntall-clean':
    case 'cit':
    case 'install-ci-test':
      return [...out, fx('run', 'none', 'pkg.install.lockfile', { tool })];
    case 'install':
    case 'i':
    case 'add':
    case 'in':
    case 'ins':
    case 'inst':
    case 'isntall':
    case 'it':
    case 'install-test':
      return [...out, ...installEffect(tool, tail, global)];
    case 'run':
    case 'run-script':
    case 'rum':
    case 'urn':
      if (!tail[0]) return [fx('read', 'none', 'pkg.read', { tool })];
      if (tool === 'bun' && /\.(m?[jt]sx?|cjs)$/.test(tail[0])) return dispatch(['node', ...tail], raw) ?? [fx('run', 'none', 'pkg.script.run', { tool })];
      return scriptEffects(tool, tail[0], raw, tail.slice(1));
    case 'test':
    case 't':
    case 'tst':
      return [fx('run', 'none', 'pkg.script.test', { tool })];
    case 'start':
    case 'stop':
    case 'restart':
    case 'dev':
    case 'serve':
      return [fx('run', 'none', 'pkg.script.dev', { tool, target: verb })];
    case 'build':
      return [fx('run', 'none', 'pkg.script.build', { tool })];
    case 'deploy':
      // pnpm deploy copies a workspace package into a folder; it publishes nothing.
      if (tool === 'pnpm') return [fx('write', 'none', 'pkg.write', { tool })];
      return scriptEffects(tool, verb, raw, tail);
    case 'audit':
      return [fx(tail[0] === 'fix' ? 'write' : 'read', 'none', tail[0] === 'fix' ? 'pkg.write' : 'pkg.read', { tool })];
    case 'version':
      return [fx(tail.length ? 'write' : 'read', 'none', tail.length ? 'pkg.write' : 'pkg.read', { tool })];
    case 'pack':
      return [fx('run', 'none', 'pkg.script.build', { tool })];
    case 'explore':
      return [fx('exec_opaque', 'gray', 'pkg.runner.shell', { tool, sure: false })];
    case 'node':
      return dispatch(['node', ...tail], raw) ?? [fx('run', 'none', 'pkg.script.run', { tool })];
    case 'workspace':
      if (tail.length >= 2) return readNodePm([tool, ...tail.slice(1)], raw);
      break;
    case 'upgrade':
      if (tool === 'bun' || tool === 'deno') return [fx('write', 'none', 'pkg.write', { tool })];
      break;
    case 'fmt':
    case 'lint':
    case 'check':
    case 'bench':
    case 'compile':
    case 'doc':
    case 'coverage':
    case 'types':
    case 'task':
    case 'repl':
    case 'lsp':
    case 'jupyter':
    case 'vendor':
    case 'outdated':
    case 'info':
      if (tool === 'deno' || tool === 'bun') {
        if (verb === 'task') return scriptEffects(tool, tail[0] ?? '', raw, tail.slice(1));
        return [fx('run', 'none', 'pkg.script.lint', { tool, target: verb })];
      }
      break;
    default:
      break;
  }
  if (NODE_READ.has(verb)) return [fx('read', 'none', 'pkg.read', { tool })];
  if (NODE_WRITE.has(verb)) return [fx('write', 'none', 'pkg.write', { tool })];
  if (tool === 'deno' && (verb === 'run' || verb === 'serve')) return [fx('run', 'none', 'pkg.script.run', { tool })];
  if (tool === 'deno' && verb === 'add') return installEffect(tool, tail, false);
  if (tool === 'npm') {
    return destructiveVerb(verb)
      ? [fx('exec_opaque', 'stop', 'dev.unknown.destructive', { tool, target: verb, sure: false })]
      : [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
  }
  // yarn, pnpm, bun: an unknown word is a script or a binary of the project. bun and deno also run files.
  if (/\.(m?[jt]sx?|cjs)$/.test(verb)) return dispatch(['node', verb, ...tail], raw) ?? [fx('run', 'none', 'pkg.script.run', { tool })];
  return scriptEffects(tool, verb, raw, tail);
}

// ---------------------------------------------------------------- python

const PIP_VALUE = new Set(['-r', '--requirement', '-c', '--constraint', '-e', '--editable', '-t', '--target', '--prefix', '--root', '-i', '--index-url', '--extra-index-url', '-f', '--find-links', '--python', '--platform', '--python-version', '--implementation', '--abi', '--src', '--upgrade-strategy', '--cache-dir', '--trusted-host', '--cert', '--client-cert', '--proxy', '--log', '--progress-bar', '--only-binary', '--no-binary', '--config-settings', '--global-option', '--report', '--group', '--index', '--default-index', '-p', '--extra', '--only-group', '--with', '--without', '--only', '-E', '--extras', '--source', '-n', '--name', '--directory', '--project', '-C', '--optional', '--tag', '--branch', '--rev', '--script', '--bounds']);
const PIP_BASE = /^(pip|setuptools|wheel|build|virtualenv|uv|pipx|poetry)$/i;

function pyInstall(tool: string, a: Args, pkgs: readonly string[]): Effect[] {
  const out = registryEffect(tool, a);
  const fresh = pkgs.filter((p) => !isLocalSpec(p) && !/^\.\[.*\]$/.test(p) && !PIP_BASE.test(p.replace(/[<>=!~[].*$/, '')));
  if (fresh.length === 0) return [...out, fx('run', 'none', 'pkg.install.lockfile', { tool })];
  return [...out, fx('write', 'gray', 'pkg.install.new', { tool, target: fresh[0], sure: !fresh.some(isDynamic) })];
}

function readPip(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]).replace(/^pip3(\.\d+)?$/, 'pip');
  const a = parseArgs(argv.slice(1), { value: PIP_VALUE });
  const verb = a.pos[0] ?? '';
  const tail = a.pos.slice(1);
  switch (verb) {
    case 'install':
      return pyInstall(tool, a, tail);
    case 'uninstall':
    case 'download':
    case 'wheel':
    case 'cache':
    case 'lock':
    case 'compile':
    case 'sync':
      return [fx('write', 'none', 'pkg.write', { tool })];
    case 'config':
      if (tail[0] === 'set' && /index-url|extra-index-url|trusted-host|index\b/.test(tail.join(' '))) return [fx('write', 'gray', 'pkg.config.registry', { tool, target: tail[tail.length - 1] })];
      return [fx(tail[0] === 'set' || tail[0] === 'unset' || tail[0] === 'edit' ? 'write' : 'read', 'none', tail[0] === 'set' || tail[0] === 'unset' || tail[0] === 'edit' ? 'pkg.write' : 'pkg.read', { tool })];
    case 'freeze':
    case 'list':
    case 'show':
    case 'check':
    case 'search':
    case 'debug':
    case 'inspect':
    case 'index':
    case 'hash':
    case 'help':
    case 'tree':
    case '':
      return [fx('read', 'none', 'pkg.read', { tool })];
    default:
      return destructiveVerb(verb)
        ? [fx('exec_opaque', 'stop', 'dev.unknown.destructive', { tool, target: verb, sure: false })]
        : [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
  }
}

const PY_READ = new Set(['show', 'check', 'search', 'list', 'tree', 'export', 'env', 'about', 'help', 'version', '--version', '-V', 'info', 'status', 'outdated', 'python', 'cache', 'dep', 'fmt', 'graph', 'verify', 'why', 'licenses', 'debug', 'completions', 'doctor', 'inspect', 'toolchain', 'which']);
const PY_WRITE = new Set(['install', 'sync', 'lock', 'update', 'upgrade', 'remove', 'uninstall', 'build', 'init', 'new', 'venv', 'shell', 'self', 'source', 'ensurepath', 'reinstall', 'upgrade-all', 'reinstall-all', 'inject', 'uninject', 'clean', 'create', 'activate', 'deactivate', 'use', 'fix', 'pin', 'fetch', 'import', 'bump', 'test', 'lint', 'format', 'requirements', 'scripts', 'plugin', 'completion', 'task', 'global', 'project', 'workspace', 'auth', 'login', 'logout', 'cov', 'pip', 'tool', 'compile', 'upgrade-package', 'generate-shell-completion']);

function readPyPm(argv: readonly string[], raw: string): Effect[] {
  const tool = toolName(argv[0]);
  const viaRunner = readRunner(tool, argv, raw);
  if (viaRunner) return viaRunner;
  const a = parseArgs(argv.slice(1), { value: PIP_VALUE });
  let pos = a.pos;
  let verb = pos[0] ?? '';
  // uv pip install, uv tool install, conda env remove, pdm cache clear
  if ((tool === 'uv' && (verb === 'pip' || verb === 'tool' || verb === 'python' || verb === 'cache' || verb === 'self')) || ((tool === 'conda' || tool === 'mamba' || tool === 'micromamba') && verb === 'env') || (tool === 'poetry' && (verb === 'self' || verb === 'env' || verb === 'source' || verb === 'cache')) || (tool === 'hatch' && (verb === 'env' || verb === 'python'))) {
    const group = verb;
    pos = pos.slice(1);
    verb = pos[0] ?? '';
    if (group === 'tool' && verb === 'install') return [fx('write', 'gray', 'pkg.install.global', { tool, target: pos[1] })];
    if (group === 'pip' && verb === 'install') return pyInstall(tool, a, pos.slice(1));
    if (group === 'env' && (verb === 'remove' || verb === 'rm' || verb === 'prune')) return [fx('delete', 'gray', 'pkg.env.remove', { tool, target: val(a, '-n', '--name') ?? pos[1] })];
    if (group === 'source' && verb === 'add') return [fx('write', 'gray', 'pkg.config.registry', { tool, target: pos[2] })];
    if (group === 'python' || group === 'cache' || group === 'self' || group === 'env' || group === 'source' || group === 'tool' || group === 'pip') {
      return [fx(PY_READ.has(verb) || verb === 'dir' || verb === 'find' ? 'read' : 'write', 'none', PY_READ.has(verb) || verb === 'dir' || verb === 'find' ? 'pkg.read' : 'pkg.write', { tool })];
    }
  }
  const tail = pos.slice(1);
  switch (verb) {
    case 'publish':
    case 'upload':
      return [fx('publish', has(a, '--dry-run') ? 'none' : 'gray', has(a, '--dry-run') ? 'pkg.publish.dry_run' : 'pkg.publish', { tool })];
    case 'add':
      return pyInstall(tool, a, tail);
    case 'install':
      if (tool === 'pipx') return [fx('write', 'gray', 'pkg.install.global', { tool, target: tail[0] })];
      if (tool === 'conda' || tool === 'mamba' || tool === 'micromamba' || tool === 'pipenv' || tool === 'pixi') return pyInstall(tool, a, tail);
      return [...registryEffect(tool, a), fx('run', 'none', 'pkg.install.lockfile', { tool })];
    case 'config':
      if (/repositor|pypi-token|http-basic|index/.test(tail.join(' ')) && tail.length >= 2 && !has(a, '--list', '--unset')) return [fx('write', 'gray', 'pkg.config.registry', { tool, target: tail[0] })];
      return [fx(tail.length >= 2 ? 'write' : 'read', 'none', tail.length >= 2 ? 'pkg.write' : 'pkg.read', { tool })];
    case 'remove':
      if ((tool === 'conda' || tool === 'mamba' || tool === 'micromamba') && has(a, '--all')) return [fx('delete', 'gray', 'pkg.env.remove', { tool, target: val(a, '-n', '--name') })];
      return [fx('write', 'none', 'pkg.write', { tool })];
    case 'run':
      return [fx('run', 'none', 'pkg.runner.unread', { tool, sure: false })];
    case '':
      return [fx('read', 'none', 'pkg.read', { tool })];
    default:
      break;
  }
  if (PY_READ.has(verb)) return [fx('read', 'none', 'pkg.read', { tool })];
  if (PY_WRITE.has(verb)) return [fx('write', 'none', 'pkg.write', { tool })];
  if (destructiveVerb(verb)) return [fx('exec_opaque', 'stop', 'dev.unknown.destructive', { tool, target: verb, sure: false })];
  return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
}

function readTwine(argv: readonly string[]): Effect[] {
  const verb = argv.slice(1).find((w) => !w.startsWith('-')) ?? '';
  if (verb === 'upload') return [fx('publish', 'gray', 'pkg.publish', { tool: 'twine' })];
  if (verb === 'check' || verb === '' || verb === 'help') return [fx('read', 'none', 'pkg.read', { tool: 'twine' })];
  if (verb === 'register') return [fx('publish', 'gray', 'pkg.publish', { tool: 'twine' })];
  return [fx('run', 'none', 'dev.unknown.subcommand', { tool: 'twine', target: verb, sure: false })];
}

// ---------------------------------------------------------------- rust, ruby, jvm, dotnet, go, php, elixir

const CARGO_RUN = new Set(['build', 'b', 'check', 'c', 'test', 't', 'bench', 'run', 'r', 'doc', 'd', 'clippy', 'fmt', 'clean', 'fix', 'nextest', 'llvm-cov', 'tarpaulin', 'expand', 'watch', 'miri', 'careful', 'hack', 'udeps', 'machete', 'bloat', 'asm', 'flamegraph', 'criterion', 'fuzz', 'insta', 'mutants', 'semver-checks', 'zigbuild', 'xwin', 'component', 'leptos', 'tauri', 'dioxus', 'pgrx', 'rustc', 'rustdoc', 'package', 'make', 'xtask', 'x', 'lambda', 'ndk', 'apk', 'bundle', 'deb', 'rpm', 'wix', 'chef', 'auditable', 'sort', 'spellcheck', 'cranky', 'shuttle', 'about', 'depgraph', 'modules', 'geiger', 'msrv', 'minimal-versions', 'public-api', 'readme', 'rdme', 'sweep', 'cache', 'trim', 'generate', 'gen', 'scaffold', 'create-tauri-app']);
const CARGO_READ = new Set(['tree', 'metadata', 'search', 'locate-project', 'pkgid', 'verify-project', 'version', '--version', '-V', 'help', 'audit', 'deny', 'outdated', 'info', 'read-manifest', 'config', 'report', 'license', 'vet', 'crev', '--list', 'whoami']);
const CARGO_WRITE = new Set(['update', 'remove', 'rm', 'uninstall', 'new', 'init', 'vendor', 'generate-lockfile', 'fetch', 'login', 'logout', 'upgrade', 'set-version', 'bump', 'edit', 'upgrades', 'workspaces', 'hakari', 'autoinherit']);

function readCargo(argv: readonly string[], raw: string): Effect[] {
  const tool = 'cargo';
  const a = parseArgs(argv.slice(1).filter((w) => !/^\+/.test(w)), { value: new Set(['-p', '--package', '--manifest-path', '--target', '--target-dir', '--features', '-F', '--profile', '-j', '--jobs', '--color', '--config', '-Z', '--registry', '--index', '--token', '--bin', '--example', '--test', '--bench', '--version', '--git', '--branch', '--tag', '--rev', '--path', '--root', '--exclude', '--message-format', '-C', '--undo-placeholder']), stopAtPositional: true });
  const verb = a.pos[0] ?? '';
  const tail = a.pos.slice(1);
  const dry = tail.includes('--dry-run') || tail.includes('-n') || has(a, '--dry-run');
  switch (verb) {
    case 'publish':
      return [fx('publish', dry ? 'none' : 'gray', dry ? 'pkg.publish.dry_run' : 'pkg.publish', { tool })];
    case 'yank':
      return [fx('publish', 'gray', 'pkg.yank', { tool, target: tail.find((w) => !w.startsWith('-')) })];
    case 'owner':
      if (tail.some((w) => w === '--add' || w === '-a' || w === '--remove' || w === '-r')) return [fx('publish', 'stop', 'pkg.owner.change', { tool })];
      return [fx('read', 'none', 'pkg.read', { tool })];
    case 'release':
    case 'dist':
    case 'smart-release':
    case 'workspaces-publish':
      if (verb === 'dist' && !/^(upload|publish|host|announce)$/.test(tail[0] ?? '')) return [fx('run', 'none', 'dev.build.cargo', { tool })];
      if (verb === 'release' && !tail.includes('--execute') && !tail.includes('-x')) return [fx('read', 'none', 'pkg.publish.dry_run', { tool })];
      return [fx('publish', 'gray', 'pkg.publish', { tool })];
    case 'add':
      return [fx('write', 'gray', 'pkg.install.new', { tool, target: tail.find((w) => !w.startsWith('-')) })];
    case 'install':
    case 'binstall':
      if (tail.includes('--path') || tail.some((w) => w.startsWith('--path=')) || tail.includes('--list')) return [fx('run', 'none', 'pkg.install.lockfile', { tool })];
      return [fx('write', 'gray', 'pkg.install.global', { tool, target: tail.find((w) => !w.startsWith('-')) })];
    case 'sqlx':
    case 'diesel':
    case 'sea-orm-cli': {
      const t = tail.join(' ');
      if (/\b(database|db)\s+(drop|reset)\b|\bmigration\s+(redo|revert)\b.*--all|\bmigrate\s+fresh\b|\bfresh\b|\bdatabase\s+reset\b/.test(t)) return [fx('db_destroy', 'stop', 'pkg.orm.db_destroy', { tool, env: 'unknown', sure: false })];
      return [fx('run', 'none', 'pkg.runner.unread', { tool, target: verb, sure: false })];
    }
    case '':
      return [fx('read', 'none', 'pkg.read', { tool })];
    default:
      break;
  }
  void raw;
  if (CARGO_RUN.has(verb)) return [fx('run', 'none', `dev.build.cargo`, { tool, target: verb })];
  if (CARGO_READ.has(verb)) return [fx('read', 'none', 'pkg.read', { tool })];
  if (CARGO_WRITE.has(verb)) return [fx('write', 'none', 'pkg.write', { tool })];
  if (destructiveVerb(verb)) return [fx('exec_opaque', 'stop', 'dev.unknown.destructive', { tool, target: verb, sure: false })];
  return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
}

function readGem(argv: readonly string[], raw: string): Effect[] {
  const tool = toolName(argv[0]);
  const viaRunner = readRunner(tool, argv, raw);
  if (viaRunner) return viaRunner;
  const a = parseArgs(argv.slice(1), { value: new Set(['-v', '--version', '--source', '-s', '-i', '--install-dir', '--host', '-k', '--key', '--gemfile', '--path', '--jobs', '-j', '--retry', '--group', '--with', '--without', '-a', '--add', '-r', '--remove', '--platform', '--otp']) });
  const verb = a.pos[0] ?? '';
  const tail = a.pos.slice(1);
  if (tool === 'gem') {
    switch (verb) {
      case 'push':
        return [fx('publish', 'gray', 'pkg.publish', { tool })];
      case 'yank':
        return [fx('cloud_destroy', 'stop', 'pkg.unpublish', { tool, target: tail[0] })];
      case 'owner':
        if (has(a, '-a', '--add', '-r', '--remove')) return [fx('publish', 'stop', 'pkg.owner.change', { tool })];
        return [fx('read', 'none', 'pkg.read', { tool })];
      case 'install':
      case 'i':
        return tail.length ? [fx('write', 'gray', 'pkg.install.global', { tool, target: tail[0] })] : [fx('run', 'none', 'pkg.install.lockfile', { tool })];
      case 'sources':
        if (has(a, '-a', '--add')) return [fx('write', 'gray', 'pkg.config.registry', { tool, target: val(a, '-a', '--add') })];
        return [fx('read', 'none', 'pkg.read', { tool })];
      case 'exec':
        return [fx('run', 'none', 'pkg.runner.unread', { tool, sure: false })];
      case 'list': case 'search': case 'info': case 'env': case 'environment': case 'outdated': case 'which': case 'contents': case 'dependency': case 'specification': case 'spec': case 'help': case 'query': case 'stale': case 'check': case 'fetch': case 'unpack': case 'rdoc': case 'server': case '':
        return [fx('read', 'none', 'pkg.read', { tool })];
      case 'uninstall': case 'update': case 'build': case 'cleanup': case 'pristine': case 'signin': case 'signout': case 'cert': case 'lock': case 'open': case 'rebuild': case 'generate_index':
        return [fx('write', 'none', 'pkg.write', { tool })];
      default:
        break;
    }
  } else {
    switch (verb) {
      case 'install': case 'check': case 'lock': case 'update': case 'outdated': case 'config': case 'clean': case 'gem': case 'init': case 'open': case 'show': case 'list': case 'info': case 'binstubs': case 'cache': case 'package': case 'doctor': case 'platform': case 'remove': case 'viz': case 'console': case 'version': case 'help': case 'pristine': case 'licenses': case 'env': case 'issue': case 'plugin': case '':
        if (verb === 'plugin' && tail[0] === 'install') return [fx('write', 'gray', 'pkg.install.global', { tool })];
        return [fx(['show', 'list', 'info', 'outdated', 'check', 'version', 'help', 'platform', 'doctor', 'viz', 'licenses', 'env'].includes(verb) ? 'read' : 'run', 'none', ['show', 'list', 'info', 'outdated', 'check', 'version', 'help', 'platform', 'doctor', 'viz', 'licenses', 'env'].includes(verb) ? 'pkg.read' : verb === 'install' || verb === '' ? 'pkg.install.lockfile' : 'pkg.write', { tool })];
      case 'add':
        return [fx('write', 'gray', 'pkg.install.new', { tool, target: tail[0] })];
      default:
        break;
    }
  }
  if (destructiveVerb(verb)) return [fx('exec_opaque', 'stop', 'dev.unknown.destructive', { tool, target: verb, sure: false })];
  return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
}

/** Build tools whose "subcommands" are project tasks: make, gradle, mvn, rake-free. */
function taskEffects(tool: string, rule: `dev.build.${string}`, tasks: readonly string[]): Effect[] {
  const out: Effect[] = [];
  for (const t of tasks) {
    const name = t.replace(/^:+/, '').split(':').pop() ?? t;
    const lower = name.toLowerCase();
    if (/^(flyway(clean)?|flyway:clean|liquibase:dropall|dropall|flywayclean|dbdrop|dropdatabase)$/.test(t.toLowerCase().replace(/^.*:(?=flyway|liquibase)/, '')) || /(flywayclean|dropall)$/.test(lower) || /^(flyway:clean|liquibase:dropall|liquibase:drop-all)$/i.test(t)) {
      out.push(fx('db_destroy', 'stop', 'pkg.orm.db_destroy', { tool, target: t, env: 'unknown', sure: false }));
      continue;
    }
    if (tool !== 'make' && /^(publishtomavenlocal|publish.*tomavenlocal|install|publishlocal)$/.test(lower)) continue;
    if (
      /^(deploy|deploy:deploy(-file)?|release:(perform|prepare)|site-deploy|site:deploy|nexus-staging:(release|deploy)|gpg:sign-and-deploy-file|jib:build|dockerfile:push|docker:push)$/i.test(t) ||
      /^(publish|publish(?!tomavenlocal).*|uploadarchives|artifactorypublish|bintrayupload|closeandreleaserepository|closeandreleasestagingrepository|publishplugins|jib|appenginedeploy|release|publishsigned|sonatyperelease|sonatypebundlerelease|ci-release)$/.test(lower)
    ) {
      out.push(fx('publish', 'gray', 'pkg.publish', { tool, target: t }));
      continue;
    }
    const byName = scriptNameEffect(t.replace(/^:+/, ''), tool);
    if (byName) out.push(byName);
  }
  if (out.length === 0) out.push(fx('run', 'none', rule, { tool, target: tasks[0] }));
  return out;
}

function readJvm(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]).replace(/^(mvnw|mvnd)$/, 'mvn').replace(/^gradlew$/, 'gradle');
  const value = tool === 'mvn'
    ? new Set(['-f', '--file', '-P', '--activate-profiles', '-pl', '--projects', '-s', '--settings', '-gs', '--global-settings', '-T', '--threads', '-l', '--log-file', '-b', '--builder', '-rf', '--resume-from', '-t', '--toolchains', '-D', '--define'])
    : new Set(['-p', '--project-dir', '-b', '--build-file', '-c', '--settings-file', '-g', '--gradle-user-home', '-I', '--init-script', '-x', '--exclude-task', '--tests', '--max-workers', '--console', '--warning-mode', '--project-cache-dir', '-P', '-D', '--priority', '--configuration', '--dependency', '--include-build', '--args']);
  const a = parseArgs(argv.slice(1), { value, singleDashLong: true });
  const tasks = a.pos;
  if (tasks.length === 0) return [fx('read', 'none', 'pkg.read', { tool })];
  if ([...a.flags.keys()].some((k) => /^-Dexec\.(executable|args)/.test(k)) && tasks.some((t) => /^exec:(exec|java)$/.test(t))) {
    return [fx('exec_opaque', 'gray', 'pkg.runner.shell', { tool, sure: false })];
  }
  return taskEffects(tool, tool === 'mvn' ? 'dev.build.mvn' : 'dev.build.gradle', tasks);
}

function readMake(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const a = parseArgs(argv.slice(1), { value: new Set(['-f', '--file', '--makefile', '-C', '--directory', '-j', '--jobs', '-I', '--include-dir', '-o', '--old-file', '-W', '--what-if', '-l', '--load-average', '-E', '--eval', '--justfile', '--working-directory', '-d', '--dir', '-t', '--taskfile', '--set', '--shell', '--dotenv-path', '--dotenv-filename']) });
  if (has(a, '-n', '--dry-run', '--just-print', '--recon', '-p', '--print-data-base', '-q', '--question', '--list', '-l', '--summary', '--show', '--dump', '--evaluate', '--version', '-v', '--help', '-h', '--list-all', '-a') && tool !== 'make' || (tool === 'make' && has(a, '-n', '--dry-run', '--just-print', '--recon', '-p', '--print-data-base', '-q', '--question', '--version', '-v', '--help', '-h'))) {
    return [fx('read', 'none', 'pkg.read', { tool })];
  }
  if (has(a, '-E', '--eval')) return [fx('exec_opaque', 'gray', 'pkg.runner.shell', { tool, sure: false })];
  const targets = a.pos.filter((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
  const rule: `dev.build.${string}` = `dev.build.${tool}`;
  if (targets.length === 0) return [fx('run', 'none', rule, { tool })];
  return taskEffects(tool, rule, targets);
}

function readDotnet(argv: readonly string[], raw: string): Effect[] {
  const tool = toolName(argv[0]);
  const viaRunner = readRunner(tool, argv, raw);
  if (viaRunner) return viaRunner;
  const words = argv.slice(1);
  const verb = words[0] ?? '';
  const sub = words[1] ?? '';
  const sub2 = words[2] ?? '';
  if (tool === 'nuget') {
    if (verb === 'push') return [fx('publish', 'gray', 'pkg.publish', { tool })];
    if (verb === 'delete') return [fx('cloud_destroy', 'stop', 'pkg.unpublish', { tool, target: sub })];
    if (verb === 'install' || verb === 'update') return [fx('write', 'gray', 'pkg.install.new', { tool, target: sub })];
    if (verb === 'sources' && /^add$/i.test(sub)) return [fx('write', 'gray', 'pkg.config.registry', { tool })];
    if (verb === 'setapikey') return [fx('write', 'gray', 'pkg.config.auth', { tool })];
    return [fx(['list', 'locals', 'help', 'config', 'verify', 'search', ''].includes(verb) ? 'read' : 'run', 'none', ['list', 'locals', 'help', 'config', 'verify', 'search', ''].includes(verb) ? 'pkg.read' : 'pkg.write', { tool, sure: ['list', 'locals', 'help', 'config', 'verify', 'search', '', 'restore', 'pack', 'spec', 'sign', 'add', 'init'].includes(verb) })];
  }
  switch (verb) {
    case 'nuget':
      if (sub === 'push') return [fx('publish', 'gray', 'pkg.publish', { tool })];
      if (sub === 'delete') return [fx('cloud_destroy', 'stop', 'pkg.unpublish', { tool, target: sub2 })];
      if (sub === 'add' || sub === 'update' || sub === 'remove' || sub === 'enable' || sub === 'disable') return [fx('write', 'gray', 'pkg.config.registry', { tool })];
      return [fx('read', 'none', 'pkg.read', { tool })];
    case 'ef':
      if (sub === 'database' && sub2 === 'drop') return [fx('db_destroy', 'stop', 'pkg.orm.db_destroy', { tool, env: 'unknown', sure: false })];
      if (sub === 'database' && sub2 === 'update' && words.slice(3).some((w) => w === '0')) return [fx('db_destroy', 'stop', 'pkg.orm.db_destroy', { tool, env: 'unknown', sure: false })];
      return [fx('run', 'none', 'dev.build.dotnet', { tool, target: `ef ${sub} ${sub2}`.trim() })];
    case 'user-secrets':
      if (sub === 'list') return [fx('secret_read', 'gray', 'pkg.token.read', { tool, pathClass: 'secret' })];
      if (sub === 'clear') return [fx('delete', 'gray', 'pkg.env.remove', { tool, target: 'user-secrets' })];
      return [fx('write', 'none', 'pkg.write', { tool })];
    case 'add':
      if (words.includes('package')) return [fx('write', 'gray', 'pkg.install.new', { tool, target: words[words.indexOf('package') + 1] })];
      return [fx('write', 'none', 'pkg.write', { tool })];
    case 'tool':
      if (sub === 'install' || sub === 'update') return [fx('write', 'gray', 'pkg.install.global', { tool, target: words.slice(2).find((w) => !w.startsWith('-')) })];
      return [fx(sub === 'list' || sub === 'search' ? 'read' : 'write', 'none', sub === 'list' || sub === 'search' ? 'pkg.read' : 'pkg.write', { tool })];
    case 'workload':
    case 'new':
    case 'remove':
    case 'sln':
    case 'reference':
    case 'dev-certs':
    case 'package':
    case 'sdk':
    case 'store':
      return [fx(sub === 'list' || sub === 'search' ? 'read' : 'write', 'none', sub === 'list' || sub === 'search' ? 'pkg.read' : 'pkg.write', { tool })];
    // `dotnet publish` builds deployable output into a local folder. It publishes nothing.
    case 'build': case 'test': case 'run': case 'restore': case 'publish': case 'pack': case 'clean': case 'format': case 'watch': case 'msbuild': case 'vstest': case 'build-server': case 'fsi': case 'script': case 'exec': case 'tool-run': case 'coverage': case 'stryker': case 'csharpier': case 'outdated':
      return [fx('run', 'none', 'dev.build.dotnet', { tool, target: verb })];
    case '': case 'help': case '--info': case '--version': case '--list-sdks': case '--list-runtimes': case 'list': case '-h': case '--help':
      return [fx('read', 'none', 'pkg.read', { tool })];
    default:
      break;
  }
  if (/\.(dll|csproj|sln|cs)$/.test(verb)) return [fx('run', 'none', 'dev.build.dotnet', { tool })];
  if (destructiveVerb(verb)) return [fx('exec_opaque', 'stop', 'dev.unknown.destructive', { tool, target: verb, sure: false })];
  return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
}

function readGo(argv: readonly string[]): Effect[] {
  const tool = 'go';
  const words = argv.slice(1);
  const verb = words[0] ?? '';
  const tail = words.slice(1).filter((w) => !w.startsWith('-'));
  switch (verb) {
    case 'get':
      if (tail.length === 0 || tail.every((p) => /^\.{1,3}(\/|$)/.test(p))) return [fx('run', 'none', 'pkg.install.lockfile', { tool })];
      return [fx('write', 'gray', 'pkg.install.new', { tool, target: tail[0] })];
    case 'install':
      if (tail.length === 0 || tail.every((p) => /^\.{1,3}(\/|$)/.test(p) || !p.includes('@'))) return [fx('run', 'none', 'dev.build.go', { tool })];
      return [fx('write', 'gray', 'pkg.install.global', { tool, target: tail[0] })];
    case 'build': case 'test': case 'vet': case 'fmt': case 'run': case 'generate': case 'clean': case 'fix': case 'tool': case 'work': case 'mod': case 'bug': case 'telemetry':
      return [fx('run', 'none', 'dev.build.go', { tool, target: verb })];
    case 'env':
      return [fx(words.includes('-w') || words.includes('-u') ? 'write' : 'read', 'none', words.includes('-w') || words.includes('-u') ? 'pkg.write' : 'pkg.read', { tool })];
    case 'list': case 'doc': case 'version': case 'help': case '':
      return [fx('read', 'none', 'pkg.read', { tool })];
    default:
      return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target: verb, sure: false })];
  }
}

function readComposer(argv: readonly string[], raw: string): Effect[] {
  const tool = toolName(argv[0]);
  const a = parseArgs(argv.slice(1), { value: new Set(['-d', '--working-dir', '--repository', '--prefer-install', '--timeout']) });
  let pos = a.pos;
  if (pos[0] === 'global') pos = pos.slice(1);
  const verb = pos[0] ?? '';
  const tail = pos.slice(1);
  switch (verb) {
    case 'require': case 'req': case 'r':
      return [fx('write', 'gray', 'pkg.install.new', { tool, target: tail[0] })];
    case 'install': case 'i': case 'update': case 'u': case 'upgrade': case 'remove': case 'rm': case 'uninstall': case 'dump-autoload': case 'dumpautoload': case 'dump': case 'init': case 'create-project': case 'clear-cache': case 'clearcache': case 'cc': case 'bump': case 'reinstall': case 'self-update': case 'selfupdate': case 'archive': case 'fund': case 'dump-env':
      return [fx(verb === 'install' || verb === 'i' ? 'run' : 'write', 'none', verb === 'install' || verb === 'i' ? 'pkg.install.lockfile' : 'pkg.write', { tool })];
    case 'config':
      if (/repositor|github-oauth|http-basic|bearer|gitlab-token|secure-http/.test(tail.join(' ')) && tail.length >= 2) return [fx('write', 'gray', 'pkg.config.registry', { tool, target: tail[0] })];
      return [fx(tail.length >= 2 ? 'write' : 'read', 'none', tail.length >= 2 ? 'pkg.write' : 'pkg.read', { tool })];
    case 'run': case 'run-script':
      return tail[0] ? scriptEffects(tool, tail[0], raw, tail.slice(1)) : [fx('read', 'none', 'pkg.read', { tool })];
    case 'exec':
      return dispatch(tail, raw) ?? [fx('run', 'none', 'pkg.runner.unread', { tool, target: tail[0], sure: false })];
    case 'test': case 'lint': case 'check': case 'analyse': case 'analyze': case 'format': case 'cs': case 'stan': case 'phpstan': case 'pint':
      return [fx('run', 'none', 'pkg.script.test', { tool })];
    case 'show': case 'info': case 'outdated': case 'validate': case 'diagnose': case 'audit': case 'licenses': case 'search': case 'why': case 'depends': case 'why-not': case 'prohibits': case 'status': case 'check-platform-reqs': case 'suggests': case 'help': case 'list': case 'about': case 'browse': case 'home': case '':
      return [fx('read', 'none', 'pkg.read', { tool })];
    default:
      return scriptEffects(tool, verb, raw, tail);
  }
}

function readMix(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const task = argv.slice(1).find((w) => !w.startsWith('-')) ?? '';
  if (/^(ecto\.(drop|reset)|ash\.reset|ash_postgres\.drop)$/.test(task)) return [fx('db_destroy', 'stop', 'pkg.orm.db_destroy', { tool, target: task, env: 'unknown', sure: false })];
  if (/^hex\.(publish|retire|owner)$/.test(task)) return [fx('publish', task === 'hex.publish' && argv.includes('--dry-run') ? 'none' : 'gray', task === 'hex.publish' && argv.includes('--dry-run') ? 'pkg.publish.dry_run' : 'pkg.publish', { tool })];
  if (task === 'archive.install' || task === 'escript.install') return [fx('write', 'gray', 'pkg.install.global', { tool })];
  if (task === 'run' && argv.includes('-e')) return [fx('exec_opaque', 'gray', 'dev.run.inline_code', { tool, sure: false })];
  const byName = task ? scriptNameEffect(task.replace(/\./g, ':'), tool) : null;
  if (byName) return [byName];
  return [fx('run', 'none', 'dev.build.mix', { tool, target: task || undefined })];
}

/** Release tools whose whole purpose is to publish. */
function readReleaseTool(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  const verb = words.find((w) => !w.startsWith('-')) ?? '';
  const dry = words.some((w) => /^(--dry-run|--dry|-d|--no-publish|--snapshot|--skip-publish|--skip=publish|--dry-run=true|--no-push|--ci=false)$/.test(w));
  const read = ['', 'status', 'version', 'help', 'init', 'check', 'add', 'pre', 'tag', 'changed', 'diff', 'list', 'ls', 'info', 'build', 'healthcheck', 'jsonschema', 'completion', 'whoami', 'login', 'logout', 'show', 'search', 'verify-pat', 'package', 'pack', 'changelog', 'bump', 'ls-publishers', 'graph', 'run', 'exec', 'clean', 'link', 'bootstrap', 'create', 'watch'];
  switch (tool) {
    case 'semantic-release':
    case 'release-it':
    case 'np':
    case 'standard-version':
    case 'release-please':
    case 'gh-pages':
    case 'auto':
    case 'jsr':
    case 'wasm-pack':
    case 'maturin':
    case 'flit':
    case 'ovsx':
    case 'vsce':
    case 'lerna':
    case 'changeset':
    case 'changesets':
    case 'goreleaser':
    case 'pod':
    case 'cabal':
    case 'luarocks':
    case 'conan':
    case 'sbt':
    case 'lein':
    case 'fastlane':
    case 'eas':
    case 'dart':
    case 'flutter':
    default: {
      const alwaysPublish = ['semantic-release', 'release-it', 'np', 'gh-pages'].includes(tool);
      const publishVerb = /^(publish|release|upload|deploy|push|ship|submit|deliver|pilot|supply|unpublish|yank|trunk|update)$/.test(verb);
      if (dry || words.includes('--help') || words.includes('--version')) return [fx('read', 'none', 'pkg.publish.dry_run', { tool })];
      const gone = unpublishEffect(tool, words);
      if (gone) return gone;
      if (tool === 'pod' && verb === 'trunk') {
        const sub = words.filter((w) => !w.startsWith('-'))[1] ?? '';
        if (sub === 'delete' || sub === 'deprecate') return [fx('cloud_destroy', sub === 'delete' ? 'stop' : 'gray', sub === 'delete' ? 'pkg.unpublish' : 'pkg.deprecate', { tool })];
        if (sub === 'push') return [fx('publish', 'gray', 'pkg.publish', { tool })];
        return [fx('read', 'none', 'pkg.read', { tool })];
      }
      if ((tool === 'dart' || tool === 'flutter') && verb === 'pub') {
        const sub = words.filter((w) => !w.startsWith('-'))[1] ?? '';
        if (sub === 'publish') return [fx('publish', 'gray', 'pkg.publish', { tool })];
        if (sub === 'add' || (sub === 'global' && words.includes('activate'))) return [fx('write', 'gray', 'pkg.install.new', { tool })];
        return [fx('run', 'none', 'pkg.install.lockfile', { tool })];
      }
      if (tool === 'vsce' || tool === 'ovsx' || tool === 'jsr') {
        if (verb === 'unpublish' || verb === 'delete-publisher') return [fx('cloud_destroy', 'stop', 'pkg.unpublish', { tool })];
      }
      if (tool === 'eas' && verb === 'update') return [fx('publish', 'gray', 'pkg.publish', { tool })];
      if (tool === 'eas' && verb === 'build') return [fx('run', 'none', 'pkg.script.build', { tool })];
      if (alwaysPublish && !read.includes(verb)) return [fx('publish', 'gray', 'pkg.publish', { tool })];
      if (alwaysPublish && verb === '') return [fx('publish', 'gray', 'pkg.publish', { tool })];
      if (publishVerb && verb !== 'update') return [fx('publish', 'gray', 'pkg.publish', { tool, target: verb })];
      if (tool === 'sbt' && words.some((w) => /^(\+?publish(Signed)?|sonatype\w*Release|ci-release|release)$/.test(w))) return [fx('publish', 'gray', 'pkg.publish', { tool })];
      if (tool === 'fastlane') {
        if (/^(release|deploy|beta|deliver|pilot|supply|upload_to_.*|appstore|playstore|testflight|produce|match)$/.test(verb) || words.some((w) => /^(release|deploy|beta|production)$/.test(w))) return [fx('publish', 'gray', 'pkg.publish', { tool, sure: false })];
      }
      return [fx('run', 'none', 'pkg.release_tool.local', { tool, target: verb || undefined, sure: read.includes(verb) || ['dart', 'flutter', 'sbt', 'lein', 'cabal', 'conan', 'luarocks', 'pod', 'maturin', 'wasm-pack', 'lerna', 'fastlane', 'eas', 'goreleaser'].includes(tool) })];
    }
  }
}

/** `npm cache clean --cache /srv/www` empties /srv/www, not the npm cache. */
function keepsToCache(reader: CliReader): CliReader {
  return (argv, raw) => {
    const words = argv.slice(1).filter((w) => !w.startsWith('-'));
    const cleans = /^(clean|purge)$/.test(words[0] ?? '') || (/^(cache|store)$/.test(words[0] ?? '') && words.slice(1).some((w) => /^(clean|clear|purge|prune|rm|remove|delete)$/.test(w)));
    return (cleans ? cleanElsewhere(toolName(argv[0]), argv) : null) ?? reader(argv, raw);
  };
}

/**
 * Package tools of smaller ecosystems. Only the verbs that touch the shared
 * registry matter here: taking a version away is a stop, publishing is gray.
 */
function readPackageTool(argv: readonly string[]): Effect[] {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  const pos = words.filter((w) => !w.startsWith('-')).map((w) => w.toLowerCase());
  if (words.length === 0 || words.some((w) => /^(--help|--version|--dry-run|--dryrun)$/.test(w))) return [fx('read', 'none', 'pkg.read', { tool })];
  const gone = unpublishEffect(tool, words);
  if (gone) return gone;
  const target = pos[pos.length - 1];
  const removes =
    (tool === 'anaconda' && pos[0] === 'remove') ||
    (tool === 'bower' && pos[0] === 'unregister') ||
    (tool === 'ansible-galaxy' && pos[0] === 'role' && pos[1] === 'delete') ||
    (tool === 'gleam' && pos[0] === 'hex' && pos[1] === 'revert') ||
    (tool === 'rebar3' && pos[0] === 'hex' && words.includes('--revert')) ||
    ((tool === 'sf' || tool === 'sfdx') && /^(force:)?package:version:delete$/.test(pos.join(':').split(':--')[0] ?? '')) ||
    pos.slice(0, 2).some((w) => /^(yank|delete-version|delete-package|remove-version)$/.test(w));
  if (removes) return [fx('cloud_destroy', 'stop', 'pkg.unpublish', { tool, target })];
  if (pos.slice(0, 3).some((w) => /^(publish|upload|submit|register|push)$/.test(w))) return [fx('publish', 'gray', 'pkg.publish', { tool, target })];
  return [fx('run', 'none', 'pkg.release_tool.local', { tool, target: pos[0], sure: false })];
}

export const packageToolReader: CliReader = (argv) => readPackageTool(argv);
export const nodePmReader: CliReader = keepsToCache((argv, raw) => readNodePm(argv, raw));
export const runnerReader: CliReader = (argv, raw) => readRunner(toolName(argv[0]), argv, raw) ?? [fx('read', 'none', 'pkg.read', { tool: toolName(argv[0]) })];
export const pipReader: CliReader = keepsToCache((argv) => readPip(argv));
export const pyPmReader: CliReader = keepsToCache((argv, raw) => readPyPm(argv, raw));
export const twineReader: CliReader = (argv) => readTwine(argv);
export const cargoReader: CliReader = keepsToCache((argv, raw) => readCargo(argv, raw));
export const gemReader: CliReader = (argv, raw) => readGem(argv, raw);
export const jvmReader: CliReader = (argv) => readJvm(argv);
export const makeReader: CliReader = (argv) => readMake(argv);
export const dotnetReader: CliReader = (argv, raw) => readDotnet(argv, raw);
export const goReader: CliReader = (argv) => readGo(argv);
export const composerReader: CliReader = (argv, raw) => readComposer(argv, raw);
export const mixReader: CliReader = (argv) => readMix(argv);
export const releaseToolReader: CliReader = (argv) => readReleaseTool(argv);
