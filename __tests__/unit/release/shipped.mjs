/**
 * What each unit of release.json gives to users, and which files give it a new version.
 */
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import { listFiles } from '../../../scripts/lib/product-files.mjs';
import { matchesPattern } from '../../../scripts/release/lib/context.mjs';
import { releaseFiles } from '../../../scripts/release/lib/release-tree.mjs';

const { pathspecs } = createRequire(import.meta.url)('../../../scripts/release/lib/versions.cjs');

export const read = (path) => readFileSync(path, 'utf8');
export const json = (path) => JSON.parse(read(path));
export const manifest = json('release.json');
export const targets = Object.entries(manifest.units).flatMap(([unit, u]) => (u.publish || []).map((t) => ({ unit, ...t })));
export const npmTargets = targets.filter((t) => t.to === 'npm');
export const PLUGIN = 'plugins/dashclaw';

/** Every file that a person wrote, the ones git does not know yet included. */
export const authored = listFiles(process.cwd());
/** Those, and the derived files that are built. */
export const present = [...new Set([...authored, ...releaseFiles(process.cwd(), manifest)])];
/** True for a file, and for a folder that holds one. */
export const holds = (files, path) => files.some((f) => f === path || f.startsWith(`${path}/`));

/** The files that raise a unit's version when they change. Git answers, with the pathspecs that versions.cjs gives it. */
export function counted(unit) {
  const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...pathspecs(unit)];
  return new Set(execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0'));
}

/** The authored files that a shipped path comes from: itself, or the source of a derived file. */
export function sourcesOf(path) {
  const entry = manifest.derived.find((d) => matchesPattern(d.path, path));
  if (!entry) return [path];
  const sources = authored.filter((f) => f === entry.from || (entry.from.endsWith('/') && f.startsWith(entry.from)));
  return sources.length ? sources : [`${path} (its \`from\` in release.json must be a file, or a folder with a slash at the end)`];
}

/**
 * The files that `npm pack --json` reports. npm prints an array up to version 11
 * and an object keyed by package name from version 12, and a build may have
 * printed lines of its own above it.
 */
export function packedFiles(output) {
  for (const { index } of output.matchAll(/^[[{]/gm)) {
    try {
      const report = Object.values(JSON.parse(output.slice(index))).find((entry) => Array.isArray(entry?.files));
      if (report) return report.files.map((f) => f.path);
    } catch {
      // A line of build output that starts like JSON.
    }
  }
  throw new Error(`npm pack printed no list of files:\n${output.slice(0, 1000)}`);
}

/** The file list of every npm package, by its folder. No package script runs, exactly as in scripts/release/npm-publish.mjs. */
export async function packAll() {
  const pack = async ({ dir }) => {
    const { stdout } = await promisify(execFile)('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: dir, shell: process.platform === 'win32' });
    return [dir, packedFiles(stdout)];
  };
  return new Map(await Promise.all(npmTargets.map(pack)));
}

/** A setuptools pattern. In a module name `*` also matches a dot, in a file name it stops at a slash. */
function glob(pattern, star) {
  const parts = pattern.split(/(\*\*\/|\*\*|\*|\?)/).map((part) => (
    { '**/': '(?:.*/)?', '**': '.*', '*': star, '?': '[^/]' }[part] ?? part.replace(/[.+^${}()|[\]\\]/g, '\\$&')));
  return new RegExp(`^${parts.join('')}$`);
}

/** The files that the Python build takes: what pyproject.toml says about packages and package data. */
export function pythonFiles(dir) {
  const { project, tool } = parseToml(read(`${dir}/pyproject.toml`));
  const { packages = {}, 'package-data': data = {} } = tool?.setuptools ?? {};
  const { include = ['*'], exclude = [] } = packages.find ?? {};
  const matches = (globs, name, star) => globs.some((g) => glob(g, star).test(name));
  const wanted = Array.isArray(packages)
    ? (name) => packages.includes(name)
    : (name) => matches(include, name, '.*') && !matches(exclude, name, '.*');

  const files = present.filter((f) => f.startsWith(`${dir}/`)).map((f) => f.slice(dir.length + 1));
  const taken = files.filter((f) => f.endsWith('/__init__.py')).map((f) => posix.dirname(f)).flatMap((folder) => {
    const name = folder.replaceAll('/', '.');
    if (!wanted(name)) return [];
    const globs = Object.entries(data).flatMap(([owner, list]) => (owner === name || owner === '*' ? list : []));
    return files.filter((f) => f.startsWith(`${folder}/`)).filter((f) => {
      const rest = f.slice(folder.length + 1);
      return /^[^/]+\.py$/.test(rest) || matches(globs, rest, '[^/]*');
    });
  });
  return [...new Set(['pyproject.toml', project.readme?.file ?? project.readme, ...taken])].filter(Boolean);
}
