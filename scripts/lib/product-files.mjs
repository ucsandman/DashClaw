/**
 * Which files describe the product as it is today: current docs and shipped code.
 *
 * Shared by the version check (scripts/check-version-hardcodes.mjs) and the
 * count check (scripts/lib/hand-kept-counts.mjs). A new markdown file is
 * covered as soon as it exists: only the history listed here is left out.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { matchesPattern } from '../release/lib/context.mjs';

const { isCheckout } = createRequire(import.meta.url)('../release/lib/versions.cjs');

// Markdown that records a moment, so an old number in it is correct, or that
// another tool writes. A path that ends in a slash or a hyphen is a prefix.
const HISTORY = [
  // Written by `gitnexus analyze`, and the reference of the removed v1 SDK.
  '.agents/skills/gitnexus-',
  '.claude/skills/gitnexus-',
  '.claude/skills/dashclaw-agent/knowledge/legacy-sdk-reference.md',
  'CHANGELOG.md',
  'MAINTAINER.md', // the charter, each amendment is dated
  'THESIS.md', // ratified rulings, each amendment is dated
  'docs/DECISIONS.md',
  'docs/ERRORS.md',
  'docs/SECURITY.md', // dated audit rounds
  'docs/absorbed-projects.md',
  'docs/archive/',
  'docs/audit-remediation-2026-09-05.md',
  'docs/decisions/',
  'docs/handoffs/',
  'docs/internal/',
  'docs/launch/',
  'docs/lessons/',
  'docs/maintainer-log.md',
  'docs/mobile-acceptance-test-harness-build-spec.md',
  'docs/planning/',
  'docs/plans/',
  'docs/releases/',
  'docs/research/',
  'docs/rfcs/',
  'docs/simplify/',
  'docs/superpowers/',
  'marketing/',
];

// Projects that live in this repository with a version of their own. Their numbers
// are not DashClaw's: a benchmark result names the version of each guard it ran.
const SEPARATE_PROJECTS = ['guardrank/'];

/** True for a file of a project that is versioned on its own. */
export function isSeparateProject(file) {
  return SEPARATE_PROJECTS.some((dir) => file.startsWith(dir));
}

const SKIP_DIRS = new Set(['.git', '.next', '__pycache__', 'coverage', 'node_modules']);

function walk(root, rel = '') {
  return readdirSync(join(root, rel), { withFileTypes: true }).flatMap((entry) => {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : walk(root, child);
    return entry.isFile() ? [child] : [];
  });
}

/** Every authored file under `root`, new ones included, derived ones left out. */
export function listFiles(root) {
  const files = isCheckout(root)
    ? execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    }).split('\0').filter((f) => f && existsSync(join(root, f)))
    : walk(root);
  const manifest = join(root, 'release.json');
  const derived = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).derived : [];
  return [...new Set(files)].filter((f) => !derived.some((d) => matchesPattern(d.path, f))).sort();
}

/** True for a file that records a moment: a plan, an audit, a launch, an archive. */
export function isRecord(file) {
  return HISTORY.some((h) => (/[/-]$/.test(h) ? file.startsWith(h) : file === h));
}

/** True for markdown that a reader takes as a description of the current product. */
export function isProductDoc(file) {
  if (!/\.mdx?$/i.test(file)) return false;
  return !isRecord(file);
}

/** The authored catalog behind /guides/platform: prose that visitors read, kept as JSON. */
export const CATALOG = 'app/guides/platform/guide-source.json';

const CODE_DIRS = /^(?:app|cli\/(?:bin|lib)|hooks|mcp-server\/(?:bin|src)|packages\/[^/]+\/(?:bin|src)|plugins|sdk|sdk-python\/dashclaw)\//;
const TEST = /(?:^|\/)(?:tests?|__tests__)\/|\.test\./;

/** Files that people run or open as they are: installers, image recipes, requirements, static HTML, SVG images. */
export function isPlainAsset(file) {
  if (/\.svg$/i.test(file)) return !isRecord(file);
  if (TEST.test(file) || /^(?:docs|marketing|media)\//.test(file)) return false;
  return /\.(?:sh|ps1|bat|cmd)$|(?:^|\/)(?:[\w.-]*Dockerfile|requirements[\w.-]*\.txt|(?:docker-)?compose[\w.-]*\.ya?ml)$|^public\/.*\.(?:html?|webmanifest)$/i.test(file);
}

/** Authored JSON and YAML that may carry a version field. A lockfile and a database snapshot are written by tools. */
export function isDataFile(file) {
  if (TEST.test(file) || isRecord(file) || /^(?:drizzle|media)\//.test(file)) return false;
  return /\.(?:json|ya?ml|webmanifest)$/.test(file) && !/(?:^|\/)[\w-]*lock\.(?:json|yaml)$/.test(file);
}

/** True for source that ships: the app, the packages and the plugin. */
export function isShippedCode(file) {
  if (file === 'next.config.js') return true;
  return CODE_DIRS.test(file) && /\.(?:[cm]?js|jsx|tsx?|py)$/.test(file) && !TEST.test(file);
}
