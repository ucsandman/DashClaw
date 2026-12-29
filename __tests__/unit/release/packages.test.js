import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchesPattern } from '../../../scripts/release/lib/context.mjs';
import { PACKAGES as COMPILED } from '../../../scripts/release/steps/ts-lib.mjs';
import { dirForTag } from '../../../scripts/release/npm-publish.mjs';

/**
 * What must be true of a package before it can be released. All of this used to
 * surface only when somebody ran the publish: by then another package of the
 * same release may already be out.
 */
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const manifest = json('release.json');
const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
const targets = Object.entries(manifest.units).flatMap(([unit, u]) => (u.publish || []).map((t) => ({ unit, ...t })));
const npmTargets = targets.filter((t) => t.to === 'npm');
const REPO = 'git+https://github.com/ucsandman/DashClaw.git';

/** Paths of a `files`, `main`, `bin`, `exports`... value, however it is nested. */
const paths = (value) => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(paths) : []);
const clean = (path) => posix.normalize(path);

function packed(dir) {
  // No package script runs, exactly as in scripts/release/npm-publish.mjs.
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], shell: process.platform === 'win32' });
  const parsed = JSON.parse(out);
  return (Array.isArray(parsed) ? parsed : Object.values(parsed))[0].files.map((f) => f.path);
}

/** Relative imports of a shipped file, as paths inside the package. */
function relativeImports(dir, file) {
  const text = readFileSync(join(dir, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
  const found = text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g);
  return [...found].map((m) => posix.join(posix.dirname(file), m[1]));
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
      && /^(\s{2}|\t)?"?version"?\s*[:=]/m.test(readFileSync(f, 'utf8')));
    expect(carriers.filter((f) => !stamped.has(f))).toEqual([]);
  });

  it('finds the package of a release tag', () => {
    for (const t of npmTargets) expect(dirForTag(manifest, `${manifest.units[t.unit].tagPrefix}1.2.3`)).toBe(t.dir);
    for (const tag of ['v1.2.3', 'plugin-v1.2.3', 'cli-v1.2', 'nope-v1.2.3']) expect(() => dirForTag(manifest, tag)).toThrow(tag);
  });
});

describe('a change to how a package is built gives it a new version', () => {
  const ships = targets.filter((t) => t.dir).map((t) => ({ unit: t.unit, dir: t.dir })).concat({ unit: 'plugin', dir: 'plugins/dashclaw' });

  it('counts the build step and its input as part of the package', () => {
    const missing = [];
    for (const d of manifest.derived) {
      const owner = ships.find((s) => d.path.startsWith(`${s.dir}/`));
      if (!owner) continue;
      const unitPaths = manifest.units[owner.unit].paths;
      for (const input of [`scripts/release/steps/${d.step}.mjs`, d.from.replace(/\/$/, '/x')]) {
        if (!unitPaths.some((p) => matchesPattern(p, input))) missing.push(`${owner.unit}: ${input} builds ${d.path}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it.each(COMPILED.map((p) => p.dir))('%s names the compiler that builds it in its own lock file', (dir) => {
    const version = (lock) => json(lock).packages['node_modules/typescript'].version;
    // They differ? Raise TypeScript in both, in one commit. The package's lock
    // file is part of the package, so that commit gives it a new version.
    expect(version(`${dir}/package-lock.json`)).toBe(version('package-lock.json'));
  });
});

describe.each(npmTargets.map((t) => [t.name, t]))('npm package %s', (_name, { name, dir }) => {
  const pkg = json(`${dir}/package.json`);
  const files = packed(dir);
  const isCode = (f) => /\.(js|mjs|cjs)$/.test(f);

  it('has the metadata that npm asks for with provenance', () => {
    expect(pkg.name).toBe(name);
    expect(pkg.repository).toEqual({ type: 'git', url: REPO, directory: dir });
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

  it('ships every folder and file that its manifest lists', () => {
    const listed = pkg.files.map((f) => clean(f).replace(/\/$/, ''));
    expect(listed.filter((l) => !files.some((f) => f === l || f.startsWith(`${l}/`)))).toEqual([]);
    expect(files).toContain('package.json');
  });

  it('ships every file that its code imports', () => {
    const code = files.filter(isCode);
    expect(code.length).toBeGreaterThan(0);
    const missing = code.flatMap((f) => relativeImports(dir, f)
      .filter((target) => !files.some((s) => s === target || s === `${target}.js` || s === `${target}/index.js`))
      .map((target) => `${f} imports ${target}`));
    expect(missing).toEqual([]);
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

  it('the Python build finds every module folder and its readme', () => {
    const { dir, name } = targets.find((t) => t.to === 'pypi');
    const toml = readFileSync(`${dir}/pyproject.toml`, 'utf8');
    expect(toml).toMatch(new RegExp(`^name = "${name}"$`, 'm'));
    expect(toml).toMatch(/^include = \["dashclaw\*"\]$/m);
    expect(existsSync(`${dir}/${/^readme = "([^"]+)"$/m.exec(toml)[1]}`)).toBe(true);
    const folders = new Set(tracked.filter((f) => f.startsWith(`${dir}/dashclaw/`) && f.endsWith('.py')).map((f) => posix.dirname(f)));
    expect([...folders].filter((f) => !existsSync(`${f}/__init__.py`))).toEqual([]);
  });
});
