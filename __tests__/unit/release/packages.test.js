import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, posix } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { load as parseYaml } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { matchesPattern } from '../../../scripts/release/lib/context.mjs';
import { PACKAGES as COMPILED } from '../../../scripts/release/steps/ts-lib.mjs';
import { dirForTag } from '../../../scripts/release/npm-publish.mjs';
import { PLUGIN, authored, holds, json, manifest, npmTargets, packAll, packedFiles, present, pythonFiles, read, sourcesOf, targets } from './shipped.mjs';
import { PYTHON_STDLIB, scanPython, scanScript } from './source-scan.mjs';

/**
 * What must be true of a package before it can be released. All of this used to
 * surface only when somebody ran the publish: by then another package of the
 * same release may already be out. Which files give a package a new version is
 * checked in unit-paths.test.js.
 */
const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
const REPO = 'https://github.com/ucsandman/DashClaw';
const packs = await packAll();

/** Paths of a `files`, `main`, `bin`, `exports`... value, however it is nested. */
const paths = (value) => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(paths) : []);
const clean = (path) => posix.normalize(path);

/** `>=20.1` as a number that can be compared. A range that also excludes something newer is Infinity. */
const lowest = (range) => {
  const [, major, minor = 0, patch = 0] = /^>=(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(range) ?? [];
  return major === undefined ? Infinity : major * 1e6 + minor * 1e3 + Number(patch);
};

const scan = (file) => (file.endsWith('.py') ? scanPython : scanScript)(file, read(file));
/**
 * Files and folders that code finds from its own place, and that are in the
 * repository but not in what ships. Such code works here and fails for a user.
 */
function unshipped(code, ships, moved = (path) => path) {
  return code.flatMap((file) => scan(file).paths
    .filter((p) => p !== file && p !== '.' && !file.startsWith(`${p}/`) && holds(present, p) && !holds(ships, moved(p)))
    .map((p) => `${file} reads ${p}`));
}

/** Imports of Python code below `root`, outside `try`, that are not in Python, in `files` or declared. */
function undeclaredPython(root, files, declared = []) {
  const inRoot = (path) => files.includes(`${path}.py`) || files.includes(`${path}/__init__.py`);
  return files.filter((f) => f.endsWith('.py')).flatMap((file) => scan(`${root}/${file}`).imports.filter((name) => {
    const [, dots, rest] = /^(\.*)(.*)$/.exec(name);
    const path = rest.replaceAll('.', '/');
    if (dots) return rest && !inRoot(posix.join(posix.dirname(file), '../'.repeat(dots.length - 1), path));
    const [top] = rest.split('.');
    return !inRoot(path) && !PYTHON_STDLIB.has(top) && !declared.includes(top);
  }).map((name) => `${root}/${file} imports ${name}`));
}

describe('every package that can be published is a unit in release.json', () => {
  it('knows each npm package in the repository', () => {
    const publishable = tracked
      .filter((f) => posix.basename(f) === 'package.json' && json(f).private !== true)
      .map((f) => `${json(f).name} in ${dirname(f)}`);
    expect(publishable.sort()).toEqual(npmTargets.map((t) => `${t.name} in ${t.dir}`).sort());
  });

  it('knows each Python package in the repository', () => {
    const python = tracked.filter((f) => /(^|\/)(pyproject\.toml|setup\.py|setup\.cfg)$/.test(f)).map((f) => dirname(f));
    expect(python).toEqual(targets.filter((t) => t.to === 'pypi').map((t) => t.dir));
  });

  it('stamps every version field that a package or plugin manifest carries', () => {
    const stamped = new Set(Object.values(manifest.units).flatMap((u) => u.stamp.map((s) => s.file)));
    const dirs = [...targets.filter((t) => t.dir).map((t) => t.dir), 'plugins/dashclaw'];
    const carriers = tracked.filter((f) => dirs.some((d) => f.startsWith(`${d}/`))
      && /\.(json|toml|ya?ml)$/.test(f)
      && /^(\s{2}|\t)?"?version"?\s*[:=]/m.test(read(f)));
    expect(carriers.filter((f) => !stamped.has(f))).toEqual([]);
  });

  it.each(COMPILED.map((p) => p.dir))('%s names the compiler that builds it in its own lock file', (dir) => {
    const version = (lock) => json(lock).packages['node_modules/typescript'].version;
    // They differ? Raise TypeScript in both, in one commit. The package's lock
    // file is part of the package, so that commit gives it a new version.
    expect(version(`${dir}/package-lock.json`)).toBe(version('package-lock.json'));
  });

  it('finds the package of a release tag', () => {
    for (const t of npmTargets) expect(dirForTag(manifest, `${manifest.units[t.unit].tagPrefix}1.2.3`)).toBe(t.dir);
    for (const tag of ['v1.2.3', 'plugin-v1.2.3', 'cli-v1.2', 'nope-v1.2.3']) expect(() => dirForTag(manifest, tag)).toThrow(tag);
  });
});

/** Folders that an installed CLI looks for around itself. In a package they are absent, and it downloads what it needs. */
const CHECKOUT_ONLY = { cli: ['hooks', 'hooks/dashclaw_pretool.py'] };
/** Imported by name, and installed by a package that is declared: embedded-postgres brings its binaries for Windows along. */
const BROUGHT_BY = { '@embedded-postgres/windows-x64': 'embedded-postgres' };

describe.each(npmTargets.map((t) => [t.name, t]))('npm package %s', (_name, { name, dir }) => {
  const pkg = json(`${dir}/package.json`);
  const files = packs.get(dir);
  const code = files.filter((f) => /\.(?:[cm]?js|d\.[cm]?ts)$/.test(f));

  it('has the metadata that npm asks for with provenance', () => {
    expect(pkg.name).toBe(name);
    expect(pkg.repository).toEqual({ type: 'git', url: `git+${REPO}.git`, directory: dir });
    expect(pkg.license).toBeTruthy();
    expect(pkg.description).toBeTruthy();
  });

  it('ships every file that its manifest points at, built and not source', () => {
    const entries = [pkg.main, pkg.module, pkg.types, pkg.browser, pkg.bin, pkg.exports, pkg.openclaw?.extensions, pkg.openclaw?.hooks];
    for (const extra of ['openclaw.plugin.json']) {
      if (existsSync(`${dir}/${extra}`)) entries.push(json(`${dir}/${extra}`).main, json(`${dir}/${extra}`).entry);
    }
    const wanted = [...new Set(entries.flatMap(paths).map(clean))];
    expect(wanted.length).toBeGreaterThan(0);
    expect(wanted.filter((f) => !files.includes(f))).toEqual([]);
    expect(wanted.filter((f) => /\.tsx?$/.test(f) && !f.endsWith('.d.ts'))).toEqual([]);
  });

  it('starts each command with Node', () => {
    // npm repairs a line that ends in CRLF, other package managers do not. A checkout on Windows may have CRLF everywhere.
    const eol = process.platform === 'win32' ? /\r?\n/ : '\n';
    const wrong = paths(pkg.bin).map(clean).filter((f) => read(`${dir}/${f}`).split(eol, 1)[0] !== '#!/usr/bin/env node');
    expect(wrong, 'the first line has to be #!/usr/bin/env node, with a plain line feed at its end').toEqual([]);
  });

  it('accepts every Node that DashClaw supports', () => {
    expect(lowest(pkg.engines?.node ?? '>=0'), `"engines" in ${dir}/package.json is only a lower bound, and not above the one in package.json`)
      .toBeLessThanOrEqual(lowest(json('package.json').engines.node));
  });

  it('ships every folder and file that its manifest lists', () => {
    const listed = pkg.files.map((f) => clean(f).replace(/\/$/, ''));
    expect(listed.filter((l) => !files.some((f) => f === l || f.startsWith(`${l}/`)))).toEqual([]);
    expect(files).toContain('package.json');
  });

  it('ships every file that its code imports', () => {
    expect(code.length).toBeGreaterThan(0);
    const missing = code.flatMap((f) => scan(`${dir}/${f}`).imports.filter((name) => name.startsWith('.'))
      .map((name) => [name, posix.join(posix.dirname(f), name)])
      .filter(([, target]) => !['', '.js', '.json', '/index.js'].some((end) => files.includes(target + end)))
      .map(([name]) => `${f} imports ${name}`));
    expect(missing, `correct the import, or add the file to "files" in ${dir}/package.json`).toEqual([]);
  });

  it('ships every file that its code reads', () => {
    const built = COMPILED.find((c) => c.dir === dir);
    // TypeScript copies no data file, so one next to a source is absent next to the compiled code.
    const sources = built ? authored.filter((f) => f.startsWith(`${built.src}/`) && f.endsWith('.ts')) : [];
    const moved = (p) => (built && p.startsWith(`${built.src}/`) ? built.out + p.slice(built.src.length) : p);
    const found = [
      ...unshipped(code.map((f) => `${dir}/${f}`), files.map((f) => `${dir}/${f}`)),
      ...unshipped(sources, files.map((f) => `${dir}/${f}`), moved),
    ].filter((line) => !(CHECKOUT_ONLY[dir] ?? []).some((p) => line.endsWith(` reads ${p}`)));
    expect(found, `add these to "files" in ${dir}/package.json (a data file under src/ is not copied by the build, keep it outside). If the code only looks for one in a checkout, name it in CHECKOUT_ONLY in this test`).toEqual([]);
  });

  it('declares every package that its code imports', () => {
    const declared = Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies, [name]: '' });
    const undeclared = code.flatMap((f) => scan(`${dir}/${f}`).imports
      .filter((i) => !/^[.#]/.test(i) && !isBuiltin(i))
      .map((i) => i.split('/').slice(0, i.startsWith('@') ? 2 : 1).join('/'))
      .filter((i) => !declared.includes(i) && !declared.includes(BROUGHT_BY[i]))
      .map((i) => `${f} imports ${i}`));
    expect([...new Set(undeclared)], `add the package to "dependencies" in ${dir}/package.json. A devDependency is not installed for users`).toEqual([]);
  });
});

describe('the Python package', () => {
  const { dir, name } = targets.find((t) => t.to === 'pypi');
  const { project } = parseToml(read(`${dir}/pyproject.toml`));
  const files = pythonFiles(dir);

  it('accepts every Python that the readme promises', () => {
    const [, promised] = /Python (3\.\d+)\+/.exec(read('README.md'));
    expect(lowest(project['requires-python']), `requires-python in ${dir}/pyproject.toml is only a lower bound, and not above the one in README.md`).toBeLessThanOrEqual(lowest(`>=${promised}`));
  });

  it('ships every module, with its name and its readme', () => {
    expect(project.name).toBe(name);
    expect(present).toContain(`${dir}/${project.readme?.file ?? project.readme}`);
    const modules = authored.filter((f) => f.startsWith(`${dir}/dashclaw/`) && f.endsWith('.py')).map((f) => f.slice(dir.length + 1));
    expect(modules.length).toBeGreaterThan(0);
    expect(modules.filter((f) => !files.includes(f)), `the build leaves these out. Give the folder an __init__.py, and see tool.setuptools.packages in ${dir}/pyproject.toml`).toEqual([]);
  });

  it('ships every file that its code reads', () => {
    const code = files.filter((f) => f.endsWith('.py')).map((f) => `${dir}/${f}`);
    expect(unshipped(code, files.map((f) => `${dir}/${f}`)), `the build takes only .py files by itself. Add the others to [tool.setuptools.package-data] in ${dir}/pyproject.toml`).toEqual([]);
  });

  it('declares every package that its code needs', () => {
    const MODULE_OF = { pyyaml: 'yaml', 'python-dateutil': 'dateutil', pyjwt: 'jwt' };
    const declared = (project.dependencies ?? []).map((d) => /^[\w.-]+/.exec(d)[0].toLowerCase()).map((d) => MODULE_OF[d] ?? d.replaceAll('-', '_'));
    expect(undeclaredPython(dir, files, declared), `add the package to "dependencies" in ${dir}/pyproject.toml, or import it inside try. If its module has another name than the package, add it to MODULE_OF in this test`).toEqual([]);
  });
});

describe('the scripts of the plugin, which run with nothing installed', () => {
  const mirrored = manifest.derived.filter((d) => d.path.startsWith(`${PLUGIN}/hooks/`)).flatMap((d) => sourcesOf(d.path)).filter((f) => f.endsWith('.py'));
  const ships = present.filter((f) => f.startsWith(`${PLUGIN}/`));

  it('read only files that the plugin ships', () => {
    expect(mirrored.length).toBeGreaterThan(0);
    const inPlugin = (p) => (p.startsWith('hooks/') ? `${PLUGIN}/${p}` : p);
    expect(unshipped(mirrored, ships, inPlugin), 'copy the file into the plugin: see scripts/release/steps/mirrors.mjs, and add it to `derived` in release.json').toEqual([]);
  });

  it.each([`${PLUGIN}/hooks`, `${PLUGIN}/.hermes-plugin`, '.hermes/hooks'])('import only Python itself and each other: %s', (root) => {
    const files = present.filter((f) => f.startsWith(`${root}/`)).map((f) => f.slice(root.length + 1));
    expect(files.some((f) => f.endsWith('.py'))).toBe(true);
    expect(undeclaredPython(root, files), 'a user has only Python. Import the module inside try, or ship it next to the script').toEqual([]);
  });

  it('run the original of a script and not a built copy, in a checkout where nothing is built yet', () => {
    const files = authored.filter((f) => /^(?:\.hermes\/hooks|hooks)\/(?!tests\/).*\.py$/.test(f));
    const built = files.flatMap((f) => scan(f).paths.filter((p) => manifest.derived.some((d) => matchesPattern(d.path, p))).map((p) => `${f} reads ${p}`));
    expect(built, 'point at the source instead: `from` in release.json names it').toEqual([]);
  });

  it('need only Node itself to start', () => {
    const imports = ships.filter((f) => /\.[cm]?js$/.test(f)).flatMap((f) => scan(f).imports.map((name) => ({ f, name })));
    expect(imports.length).toBeGreaterThan(0);
    const shipped = ({ f, name }) => name.startsWith('.') && ships.includes(posix.join(posix.dirname(f), name));
    expect(imports.filter((i) => !isBuiltin(i.name) && !shipped(i)).map(({ f, name }) => `${f} imports ${name}`)).toEqual([]);
  });
});

describe('the other registries', () => {
  it('server.json names the npm package and the name that package claims', () => {
    const { dir, name } = npmTargets.find((t) => t.unit === 'mcp');
    const server = json(`${dir}/server.json`);
    expect(server.name).toBe(json(`${dir}/package.json`).mcpName);
    expect(server.name).toBe(targets.find((t) => t.to === 'mcp-registry').name);
    expect(server.packages.map((p) => p.identifier)).toEqual([name]);
  });

  it('server.json says where the source is', () => {
    const { dir } = npmTargets.find((t) => t.unit === 'mcp');
    expect(json(`${dir}/server.json`).repository, 'the MCP Registry shows this link').toEqual({ url: REPO, source: 'github', subfolder: dir });
  });

  it('PyPI gets a link to the home page and to the source', () => {
    const { dir } = targets.find((t) => t.to === 'pypi');
    const urls = Object.entries(parseToml(read(`${dir}/pyproject.toml`)).project.urls ?? {});
    const link = (label) => urls.find(([key]) => label.test(key))?.[1] ?? '';
    expect(link(/^(?:repository|source(?: ?code)?|github)$/i), `[project.urls] in ${dir}/pyproject.toml needs a Repository link`).toBe(REPO);
    expect(link(/^home ?page$/i), `[project.urls] in ${dir}/pyproject.toml needs a Homepage link`).toMatch(/^https:\/\//);
  });

  it.each(['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.hermes-plugin/plugin.yaml'])('the plugin manifest %s says where the source is', (file) => {
    expect(parseYaml(read(`${PLUGIN}/${file}`)).repository).toBe(REPO);
  });
});

describe('the output of npm pack', () => {
  const entry = { id: 'a@1', name: '@x/a', files: [{ path: 'package.json' }, { path: 'bin/a.js' }] };
  const wanted = ['package.json', 'bin/a.js'];

  it('is read as npm 11 and as npm 12 print it', () => {
    expect(packedFiles(JSON.stringify([entry], null, 2))).toEqual(wanted);
    expect(packedFiles(JSON.stringify({ '@x/a': entry }, null, 2))).toEqual(wanted);
  });

  it('is found below the lines that a build prints', () => {
    for (const report of [[entry], { '@x/a': entry }]) {
      for (const noise of ['> a@1 prepack\n> tsc\n\n', '[derive] updated 3 file(s)\r\n', '{"level":"info"}\n[]\n']) {
        expect(packedFiles(noise + JSON.stringify(report, null, 2))).toEqual(wanted);
      }
    }
  });

  it('is an error when it holds no list of files', () => {
    expect(() => packedFiles('[derive] nothing\n[]\n')).toThrow('no list of files');
  });
});
