/**
 * Shared context for derive steps: version resolution, file listing that is
 * identical with and without git, in-memory stamping, and change-only writes.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const versionsLib = require('./versions.cjs');

// Never part of a bundle or a mirror, tracked or not.
const JUNK_RE = /(^|\/)(__pycache__|\.pytest_cache|node_modules|\.DS_Store|Thumbs\.db)(\/|$)|\.py[cod]$|(^|\/)\.env(\.|$)/;

function tryGit(root, args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

function walk(root, rel, out) {
  const abs = join(root, rel);
  if (!existsSync(abs)) return out;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (JUNK_RE.test(child)) continue;
    if (entry.isDirectory()) walk(root, child, out);
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

export function matchesPattern(pattern, path) {
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    return path === prefix || path.startsWith(`${prefix}/`);
  }
  return path === pattern;
}

/** Stamp one manifest's text with a version, touching nothing else in the file. */
export function stampText(text, rule, version, pep440) {
  const value = rule.pep440 ? pep440 : version;
  if (rule.kind === 'toml-version') {
    if (!/^version\s*=\s*"[^"]*"/m.test(text)) throw new Error(`stamp: no version line in ${rule.file}`);
    return text.replace(/^version\s*=\s*"[^"]*"/m, `version = "${value}"`);
  }
  if (rule.kind === 'yaml-version') {
    if (!/^version:\s*.*$/m.test(text)) throw new Error(`stamp: no version line in ${rule.file}`);
    return text.replace(/^version:\s*.*$/m, `version: ${value}`);
  }
  if (rule.kind === 'json') {
    const data = JSON.parse(text);
    const indent = /^\{\r?\n(\s+)"/.exec(text)?.[1] ?? '  ';
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const serialize = (obj) => JSON.stringify(obj, null, indent).replace(/\n/g, eol) + (text.endsWith('\n') ? eol : '');
    if (serialize(data) !== text) {
      throw new Error(`stamp: ${rule.file} does not round-trip through JSON.stringify; stamping it would reformat it`);
    }
    for (const key of rule.keys) {
      if (key === 'version') data.version = value;
      else if (key === 'packages..version') {
        if (data.packages && data.packages['']) data.packages[''].version = value;
      } else if (key === 'packages.*.version') {
        for (const pkg of data.packages || []) if ('version' in pkg) pkg.version = value;
      } else throw new Error(`stamp: unknown key path "${key}" for ${rule.file}`);
    }
    return serialize(data);
  }
  throw new Error(`stamp: unknown kind "${rule.kind}" for ${rule.file}`);
}

export function createContext(root, { stamp = false, quiet = false } = {}) {
  const manifest = versionsLib.loadManifest(root);
  // A stamp run recomputes from history so a stale stamp can never feed itself.
  const resolved = versionsLib.resolveVersions(root, { ignoreStamp: stamp });
  if (stamp && resolved.source !== 'git') {
    throw new Error('derive --stamp needs git history that reaches the version base (use a full clone, fetch-depth: 0)');
  }
  // Only our own checkout counts: see isCheckout in versions.cjs.
  const hasGit = versionsLib.isCheckout(root);
  const commitDate = hasGit ? tryGit(root, ['log', '-1', '--format=%cs'])?.trim() || null : null;
  const written = [];
  const outputs = new Set();
  const stampRules = new Map();
  for (const [name, unit] of Object.entries(manifest.units)) {
    for (const rule of unit.stamp || []) stampRules.set(rule.file, { rule, unit: name });
  }

  const ctx = {
    root,
    manifest,
    stamp,
    versions: resolved.versions,
    versionSource: resolved.source,
    commit: resolved.commit,
    commitDate,
    hasGit,
    written,
    outputs,
    log: (msg) => { if (!quiet) process.stdout.write(`[derive] ${msg}\n`); },

    isDerived(path) {
      return manifest.derived.some((d) => matchesPattern(d.path, path));
    },

    /**
     * Files under `dir`, forward-slash and repo-relative, sorted. With git it is
     * the tracked files plus derived outputs on disk, so stray local files can
     * never leak into a bundle. Without git (a release tarball) it is the tree.
     */
    listTree(dir) {
      let files;
      const tracked = hasGit ? tryGit(root, ['ls-files', '-z', '--', dir]) : null;
      if (tracked !== null) {
        const set = new Set(tracked.split('\0').filter(Boolean).filter((f) => existsSync(join(root, f))));
        for (const f of walk(root, dir, [])) if (ctx.isDerived(f)) set.add(f);
        files = [...set];
      } else {
        files = walk(root, dir, []);
      }
      return files.filter((f) => !JUNK_RE.test(f)).sort();
    },

    /** File bytes as they ship: manifests carry the resolved version, never the placeholder. */
    shippedBytes(path) {
      const raw = readFileSync(join(root, path));
      const hit = stampRules.get(path);
      if (!hit) return raw;
      const version = ctx.versions[hit.unit];
      return Buffer.from(stampText(raw.toString('utf8'), hit.rule, version, versionsLib.toPep440(version)), 'utf8');
    },

    /** Write only when the bytes differ, so mtimes and watchers stay quiet. */
    write(path, data) {
      const abs = join(root, path);
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
      outputs.add(path);
      if (existsSync(abs) && statSync(abs).isFile() && readFileSync(abs).equals(buf)) return false;
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, buf);
      written.push(path);
      return true;
    },

    /** Mirror a whole directory: copy every source file, remove anything else in the target. */
    mirrorDir(srcDir, dstDir) {
      const keep = new Set();
      for (const file of ctx.listTree(srcDir)) {
        const rel = file.slice(srcDir.length + 1);
        const dst = `${dstDir}/${rel}`;
        keep.add(dst);
        ctx.write(dst, ctx.shippedBytes(file));
      }
      for (const existing of walk(root, dstDir, [])) {
        if (!keep.has(existing)) {
          rmSync(join(root, existing), { force: true });
          written.push(`${existing} (removed)`);
        }
      }
    },
  };
  return ctx;
}
