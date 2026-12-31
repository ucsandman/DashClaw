#!/usr/bin/env node
/**
 * Guard against typed version numbers (`npm run version:check`).
 *
 * No file on main holds a real version. Versions are computed from git history
 * (scripts/release/lib/versions.cjs) and written into the manifests only on the
 * release commit. So an `x.y.z` in shipped code or in a current product doc is a
 * number somebody typed, and it goes stale with the next commit.
 *
 * Five rules, one list of files (code that ships, installers, SVG images and
 * other plain assets, plus every markdown file that scripts/lib/product-files.mjs
 * does not name as history):
 *
 *   literal   Any x.y.z that can be ours (a major we have reached), and any x.y
 *             behind a word for one of our units or in a version field of code.
 *             It passes when the text around it says why it cannot go stale:
 *             a since marker (`v2.13.3+`), history wording next to it ("since",
 *             "shipped in", "v2.13.3 removed"), a date on the line or in the
 *             heading, a range, or another product or a standard in front of it.
 *             Example values are listed below, per file and per exact value.
 *   pin       A DashClaw package followed by a version or a version variable.
 *             Install commands name no version, so they cannot name one that the
 *             registry does not serve.
 *   field     A version field in a JSON or YAML file. Only the manifests that
 *             release.json stamps have one, and on main it holds the placeholder.
 *   manifest  Code that reads a version from a manifest outside its own package.
 *             On main that is the placeholder. An installed package reads its own
 *             manifest, because the release stamps it.
 *   variable  A NEXT_PUBLIC_*_VERSION outside the files that may show it, or
 *             next to an SDK, CLI or install command. Units are versioned
 *             separately: the platform version is never the SDK's.
 *
 * A true sentence that no rule foresees gets the comment `typed-number-ok: why`
 * on its line or on the line above, in any kind of file. In code the older
 * `version-hardcode-allowed` on the line does the same for the literal rule.
 *
 * Exit 1 on a finding, 0 if clean.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG, isDataFile, isPlainAsset, isProductDoc, isSeparateProject, isShippedCode, listFiles } from './lib/product-files.mjs';
import { CURRENT, inDatedSection, isDatedLine, isMarked } from './lib/recorded-text.mjs';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');

// Values that look like a stale DashClaw version and are not one:
// { file: { exact value: reason } }.
const EXAMPLE_GOAL = 'the release an example agent deploys';
export const EXAMPLES = {
  'app/lib/demo/fixtures/feature-agents.ts': { '2.1': EXAMPLE_GOAL },
  'app/lib/demo/fixtures/journey-agents.ts': { '3.0': EXAMPLE_GOAL },
  'app/lib/guard/route-record.ts': { '5.30.0': 'since marker in a code comment' },
  'app/lib/stops/catalog/incidents.js': { '2.0.34': 'the Claude Code version a public report names' },
  'brand/brand.json': { '1.9.1': 'version of the historical logo kit' },
  'cli/lib/codex/trust.js': {
    '0.142.0': 'oldest Codex CLI that enforces hook trust',
    '1.0.0': 'client version field of the Codex app server protocol',
  },
  'cli/lib/openclaw/install.js': { '1.6.8': 'the plugin version that was tried in production: a floor, raised by hand on purpose' },
  'cli/lib/up/fetch-app.js': {
    '4.21.0': 'example argument',
    '4.63.2': 'the incident behind this resolver',
    '4.66.0': 'the incident behind this resolver, and an example return value',
  },
  'examples/anthropic-governed-agent/README.md': { '2.1.0': EXAMPLE_GOAL },
  'hooks/dashclaw_agent_intel/__init__.py': { '1.0.0': 'internal module version, shown nowhere' },
  'hooks/enforcement_liveness_probe.py': { '4.72.1': 'names the incident the probe exists for' },
  'plugins/dashclaw/skills/dashclaw-governance/SKILL.md': { '2.3.1': EXAMPLE_GOAL },
  'plugins/dashclaw/skills/dashclaw-governance/references/governance-patterns.md': { '2.3.1': EXAMPLE_GOAL },
  'plugins/dashclaw/skills/muse-governance/SKILL.md': { '2.3.1': EXAMPLE_GOAL },
  'plugins/dashclaw/skills/muse-governance/references/governance-patterns.md': { '2.3.1': EXAMPLE_GOAL },
  'scripts/drills/README.md': {
    '@dashclaw/cli@0.7.1': 'a known broken build, installed on purpose',
    '@dashclaw/cli@0.7.2': 'a known broken build, installed on purpose',
    'dashclaw@5.40.4': 'a known broken build, installed on purpose',
  },
  'sdk/README.md': { '2.4.0': EXAMPLE_GOAL },
  'sdk-python/README.md': { '2.4.0': EXAMPLE_GOAL },
};

// The only files that may read each version variable.
const VERSION_VARIABLES = {
  NEXT_PUBLIC_DASHCLAW_VERSION: [
    'next.config.js',
    'app/api/health/route.ts',
    'app/api/self-governance/route.ts',
    'app/components/Sidebar.tsx',
    'app/lib/approval-channels/endpoints.ts', // Discord wants a version in the user agent
    'app/settings/page.tsx',
  ],
  // The plugin card on the downloads page shows the plugin's own version.
  NEXT_PUBLIC_PLUGIN_MANIFEST_VERSION: ['next.config.js', 'app/downloads/page.tsx'],
};

// The platform has the highest version of all units. A major above it cannot be ours yet.
const [MAJOR, MINOR] = JSON.parse(readFileSync(join(REPO_ROOT, 'release.json'), 'utf8')).units.platform.start.split('.').map(Number);
/** So close to the platform's own number that a name in front of it proves nothing. */
function isOurLine(value) {
  const [major, minor] = value.split('.').map(Number);
  return major === MAJOR && minor >= Math.max(10, MINOR - 10);
}

const NOT_A_SIZE = String.raw`(?![\d%]|\.\d| ?(?:[KMG]B|m?s|min|x|hours?|minutes?|seconds?)\b)`;
const LITERAL_RE = new RegExp([
  String.raw`(?<![\d.])v?(\d{1,3}\.\d{1,3}\.\d{1,3})(?!\d|\.\d)`,
  // x.y is a version only right behind a word that says so: "DashClaw v5.40", "version-5.40",
  // "SDK (5.40)", "| CLI | 5.40 |". Not "| CLI | 2.5 s |".
  String.raw`(?<=\b(?:dashclaw|version|release|platform|SDK|CLI|server|plugin)(?: \(\w[\w. ]*\))?[\s:*\x60/(\[|-]{1,8})v?(\d{1,3}\.\d{1,3})${NOT_A_SIZE}`,
  // Or in a field with version in its name: `VERSION: str = "5.40"`, `cfg.version || '5.40'`, `('X-Version', '5.40')`,
  // `VERSION=5.40`, `version() { return '5.40'; }`.
  String.raw`(?<=(?<!<(?:\?xml|svg)\b[^>]*)(?<!con|\bin|\bre)version(?:\w*(?:["'],|["'\]]*(?:[^\n"'\x60,;{]|["']\w+["']){0,60}(?:[=:|?>(]|\bor)|\(\)[^\n"']{0,20}\s+return)\s*\{?\s*["'\x60]|_*["'\]]*\s*[:=]\s*))v?(\d{1,3}\.\d{1,3})${NOT_A_SIZE}`,
  String.raw`(?<![\w./])v(${MAJOR}\.\d\d)${NOT_A_SIZE}`,
].join('|'), 'gi');

const PACKAGE = String.raw`(?:@dashclaw\/[\w-]+|(?<![\w@:]|ucsandman\/)dashclaw(?:-demo)?)(?:\[[\w, -]*\])?`;
const PIN_RE = new RegExp([
  // dashclaw@1.2.3, dashclaw==1.2.3, dashclaw@${v}, dashclaw@{v}, dashclaw@$V, "dashclaw@" + v
  String.raw`${PACKAGE}\s?(?:@|[=~<>!]=+)\s?[\^~<>=]*(?!\d+(?:\.\d+){3})(?:v?\d[\w.+-]*|\$|\{|%|["'\x60]\s*\+)`,
  // "dashclaw": "^1.2.3" in a manifest snippet
  String.raw`"${PACKAGE}"\s*:\s*"[\^~<>=]*v?\d[\w.+-]*`,
].join('|'), 'gi');

// The same command with page markup in the middle: `dashclaw<b>@1.2.3</b>`.
const SPLIT_PIN_RE = new RegExp(String.raw`${PACKAGE}\s{2,40}(?:@|==)\s*v?\d+\.[\w.+-]*|${PACKAGE}(?:@|==)\s{2,40}v?\d+\.[\w.+-]*`, 'gi');

const VARIABLE_RE = /\bNEXT_PUBLIC_\w*VERSION\b/g;
const INSTALL_RE = /\bSDKs?\b|\bCLI\b|\bnpm\b|\bnpx\b|\bpnpm\b|\byarn\b|\bpip\b|\binstall|Install|Command/;

const CURRENT_AFTER = /^[ (,–—-]*(?:(?:which )?is )?(?:the |our )?(?:current|latest|newest)\b/i;
// What happened to something in a release stays true: "shipped in", "retired (", "v2.13.3 removed".
const EVENT = '(?:added|appeared|arrived|began|broke|brought|came|changed|deleted|deprecated|dropped|fixed|introduced|landed|launched|merged|moved|released|removed|renamed|replaced|retired|shipped|split|started)';
const HISTORY_BEFORE = new RegExp([
  String.raw`\b(?:since|before|until|prior to|(?:older|earlier|newer|later) than)`,
  String.raw`\b${EVENT} (?:in|with)`,
].map((p) => String.raw`${p}(?: the)?(?: (?:builds?|CLI|DashClaw|platform|plugin|release|SDK|server|version)){0,2} $`).concat(String.raw`\bpre-$`).join('|'), 'i');
const EVENT_BEFORE_BRACKET = new RegExp(String.raw`\b${EVENT} \($`, 'i');
const HISTORY_AFTER = new RegExp(String.raw`^ (?:ceilings?|cull|failure|fix|incident|${EVENT})\b`, 'i');
// "Releases up to v2.13.3 encoded it twice" stays true. "Supports releases up to v2.13.3" does not.
const UP_TO_BEFORE = /\b(?:builds|releases|versions) (?:through|up to) $/i;
const UP_TO_AFTER = /^ (?:(?:could|may|might) have|did|had|kept|sent|was|were|wrote|[a-z]+ed)\b/i;
const PAST_TENSE = /^[^.;:!?]{0,80}?\b(?:was|were|had|did)\b/i;
const RANGE_BEFORE = /(?:[<>]=|[≤≥^~]|[\s(][<>]) ?$/;
const RANGE_AFTER = /^ (?:or|and) (?:above|earlier|higher|later|newer|older|up)\b/i;
// A number of a standard, a format or a runtime: "RFC 9110 5.6.2", "openapi: 3.1.0", `SCHEMA_VERSION = '1.1'`.
const STANDARD = /(?:§|(?:RFC \d+|\b(?:Async|Open)API|\bJSON Schema|\bspec(?:ification)?)(?:[ ,(:=]|version)*|(?:api|format|http|node|protocol|python|schema|spec|tls)[ _-]?version(?:: ?\w+)?[ :=({>?|]*)$/i;
// The word in front of a version says whose it is, so "Foo 3.23.8" is not ours. These words, and their plurals, name nobody else.
const NOT_A_NAME = new Set(`a about above across after against all also an and any are around as at be before behind below between both but by each every everyone first for from
  has have here how if in into is it its last near newer next no not now of off old older on once one only or other our over per previous same since so
  some still than that the their then these this those through to today under until up vs was we were what when where which while who whose why with you
  your adapter agent api app badge beta build bump bundle canary canonical carry changelog check cli client console current dashboard demo deploy doc
  download exact gateway get give harness hook host install installer instance keep label latest launcher library live local lock main major manifest
  marketplace mcp mcp-server minor need new newest npm npx open openclaw openclaw-plugin package patch pick pip placeholder platform plugin print
  production protocol publish pypi read release report require return run runtime said say sdk see serve server share ship show sidebar site stable
  staging stale start stay support tag tarball target test track try ui update upgrade use version`.split(/\s+/));
// "the Python SDK 5.40.4" and "the Windows version 5.40.4" are ours, "Python 3.12.2" is not.
const OUR_KINDS = /\b(?:docker|javascript|js|linux|mac|macos|node|python|typescript|windows)$/i;
const MOVED = /\b(?:bump|downgrad|keep|lock|mov|pin|rais|set|updat|upgrad)\w* (?!(?:the|our|your) )(?:\S+ ){1,2}(?:at|from|to) $/i;

const BLANK_LINE = /\n\s*\n/;

/** Text next to a match with line breaks, comment prefixes and marks removed. */
function flatten(text) {
  return text.replace(/\s*\n[ \t]*(?:>|\*|\/\/|#)?[ \t]*/g, ' ').replace(/[`*"']/g, '');
}

/** Whose version is it? True when the word in front names another product. */
function isForeign(before) {
  const url = /https?:\/\/\S*$/.exec(before);
  if (url) return !/badge|dashclaw/i.test(url[0]);
  // "foo 1.2.2 or 1.2.3" and "bumped foo from 1.2.2 to 1.2.3" both name foo.
  let front = before.replace(/(?:v?\d+\.[\d.]+(?:,| ?(?:→|-|->|and|or|to))+ )+$/, '').split(/[.;:!?,)|] /).pop();
  if (MOVED.test(front)) front = front.replace(/\S+ $/, '');
  const [, previous, name] = /(?:([\w@.\/+-]+)(?:'s)? )?([\w@.\/+-]+)(?:'s)?(?: |:|@|==)$/.exec(front) ?? [];
  const owner = (/^(?:cli|sdk)$/i.test(name) && /[A-Z]/.test(previous) && !OUR_KINDS.test(previous)) || (/^(?:--)?version$/i.test(name) && previous) ? previous : name;
  if (!/[a-z]/i.test(owner ?? '') || [owner, owner.replace(/s$/, '')].some((word) => NOT_A_NAME.has(word.toLowerCase()))) return false;
  return !/dashclaw\S* \S+ $/i.test(front) && !/dashclaw|version$|\w\w(?:ed|ing|ly|ment|(?<!sec)tion)$/i.test(owner);
}

function cannotGoStale(text, start, end, value) {
  if (Number(value.split('.')[0]) > MAJOR) return true;
  const next = text.slice(end, end + 3);
  if (/^`?\+(?!["'`\w])/.test(next)) return true;
  const before = flatten(text.slice(Math.max(0, start - 120), start).split(BLANK_LINE).pop());
  const after = flatten(text.slice(end, end + 120).split(BLANK_LINE)[0]);
  if (RANGE_BEFORE.test(before) || RANGE_AFTER.test(after)) return true;
  if (!isOurLine(value) && (STANDARD.test(before) || (!/["']/.test(text[start - 1]) && isForeign(before)))) return true;

  const clause = before.split(/[.;:!?]\s|[|()]/).pop();
  if (CURRENT.test(clause) || CURRENT_AFTER.test(after)) return false;
  if (HISTORY_BEFORE.test(clause) || EVENT_BEFORE_BRACKET.test(before) || HISTORY_AFTER.test(after)) return true;
  if (UP_TO_BEFORE.test(clause) && UP_TO_AFTER.test(after)) return true;
  return /^\W*In $/.test(clause) && PAST_TENSE.test(after);
}

const MANIFEST = String.raw`(?:[^"'\x60\n]*\/)?(?:(?:glama|marketplace|openclaw\.plugin|package|plugin|release|server)\.json|plugin\.yaml|pyproject\.toml)`;
const MANIFEST_RE = new RegExp(String.raw`(?:\bfrom|\bimport|[(,]|=(?=\s))\s*["'\x60](${MANIFEST})["'\x60]|\bnpm_package_version\b`, 'g');

/** The app runs from a checkout, so it may read no manifest at all. A package may read its own. */
function isOwnManifest(file, path) {
  if (!path || /^(?:app\/|next\.config)/.test(file)) return false;
  return !path.startsWith('.') || posix.join(dirname(file), path).startsWith(/^(?:(?:packages|plugins)\/)?[^/]+\//.exec(file)[0]);
}

/** Tags, JSX braces and quotes in the middle of a command become spaces. Every index still fits. */
function withoutMarkup(text) {
  return text.replace(/<\/?[a-z][^<>\n]*>|\{\s*["'`]|["'`]\s*\}/gi, (m) => ' '.repeat(m.length));
}

/** A version field with a real value: `"version": "1.2.3"`, `version: 1.2.3`. */
const FIELD_RE = /^[ \t]*(?:"version"|version)[ \t]*:[ \t]*["']?v?(\d[\w.+-]*)/gim;

function scanData(file, text, lineOf) {
  // An example is an app of its own, so its package has a version of its own.
  if (/^examples\//.test(file)) return [];
  return [...text.matchAll(FIELD_RE)]
    .filter((m) => !/^0\.0\.0/.test(m[1]) && !/^\d+$/.test(m[1]) && !EXAMPLES[file]?.[m[1]] && !isMarked(text, m.index))
    .map((m) => ({ file, line: lineOf(m.index + m[0].length), rule: 'field', version: m[1], snippet: m[0].trim() }));
}

/** Every finding in one file's text: { rule, index, value }. */
function scanText(file, text) {
  if (isDataFile(file) && file !== CATALOG && !isPlainAsset(file)) {
    return scanData(file, text, (index) => text.slice(0, index).split('\n').length);
  }
  const isDoc = isProductDoc(file);
  // Path data is full of x.y.z runs. In an SVG file only the text and the comments stay, each on its line.
  const source = /\.svg$/i.test(file) ? text.replace(/<(?!!--)[^>]*>/g, (m) => ` ${m.replace(/[^\n]/g, '')}`)
    : isDoc ? text : text.replace(/\bd="[^"]*"/g, (m) => ' '.repeat(m.length));
  const lines = source.split('\n');
  const lineOf = (index) => source.slice(0, index).split('\n').length;
  const findings = [];
  const add = (rule, index, value) => {
    const line = lineOf(index);
    findings.push({ file, line, rule, version: value, snippet: lines[line - 1].trim().slice(0, 120) });
  };

  // A minimum in a requirements file is a fact about the example, not a pin.
  const isFloor = (m) => /requirements[\w.-]*\.txt$/.test(file) && />=/.test(m[0]);
  const pins = [...source.matchAll(PIN_RE)];
  const split = [...withoutMarkup(source).matchAll(SPLIT_PIN_RE)].filter((m) => !pins.some((p) => m.index < p.index + p[0].length && m.index + m[0].length > p.index));
  pins.push(...split);
  for (const m of pins) if (!EXAMPLES[file]?.[m[0]] && !isFloor(m) && !isMarked(source, m.index)) add('pin', m.index, m[0].replace(/\s+/g, ' '));

  for (const m of source.matchAll(LITERAL_RE)) {
    const end = m.index + m[0].length;
    const value = m[1] || m[2] || m[3] || m[4];
    if (m[4] && !isOurLine(value)) continue;
    if (value === '0.0.0' || EXAMPLES[file]?.[value]) continue;
    if (pins.some((p) => m.index < p.index + p[0].length && end > p.index)) continue;
    if (!isDoc && lines[lineOf(m.index) - 1].includes('version-hardcode-allowed')) continue;
    if (isMarked(source, m.index) || isDatedLine(source, m.index) || (isDoc && inDatedSection(source, m.index))) continue;
    if (!cannotGoStale(source, m.index, end, value)) add('literal', m.index, value);
  }

  for (const m of isShippedCode(file) && /version/i.test(source) ? source.matchAll(MANIFEST_RE) : []) {
    if (!isOwnManifest(file, m[1]) && !isMarked(source, m.index)) add('manifest', m.index, m[1] ?? m[0]);
  }

  for (const m of isDoc ? [] : source.matchAll(VARIABLE_RE)) {
    const line = lineOf(m.index);
    const around = lines.slice(Math.max(0, line - 3), line + 2).join('\n');
    if (!VERSION_VARIABLES[m[0]]?.includes(file) || INSTALL_RE.test(around)) add('variable', m.index, m[0]);
  }
  return findings;
}

/** Every typed or misused version in the shipped code and product docs under `root`. */
export function findVersionLiterals(root) {
  return listFiles(root)
    .filter((file) => !isSeparateProject(file))
    .filter((f) => isProductDoc(f) || isShippedCode(f) || isPlainAsset(f) || isDataFile(f))
    .flatMap((f) => scanText(f, readFileSync(join(root, f), 'utf8')));
}

const FIXES = {
  literal: [
    'Say it without a number, or read it from the version variable of that unit (next.config.js).',
    'For history, say what happened next to the version: "since v2.13.3", "removed in v5.0.0", "(v2.13.3+)". A date on the line works too.',
    'For an example value, add the file and the exact value to EXAMPLES in scripts/check-version-hardcodes.mjs.',
    'If the sentence stays true for another reason, say so on the line or above it: <!-- typed-number-ok: the reason -->',
  ],
  field: ['Versions are computed. If this file ships with a unit, list it under that unit\'s `stamp` in release.json and write 0.0.0-dev here. If not, drop the field.'],
  manifest: ['A manifest on main holds a placeholder. Read the version variable from next.config.js. A published package reads its own manifest, never that of another unit.'],
  pin: ['Install commands name no version: write `npm install dashclaw`, `pip install dashclaw`.'],
  variable: ['A unit shows only its own version, and only in the files named in VERSION_VARIABLES. Drop the label.'],
};

function main() {
  const findings = findVersionLiterals(REPO_ROOT);
  if (findings.length === 0) {
    console.log('OK no typed versions in shipped code or product docs');
    return;
  }
  console.error(`FAIL found ${findings.length} typed version(s):`);
  for (const [rule, fixes] of Object.entries(FIXES)) {
    const found = findings.filter((f) => f.rule === rule);
    if (found.length === 0) continue;
    console.error(`\n${rule}:`);
    for (const f of found) console.error(`  ${f.file}:${f.line}  ${f.version}\n    ${f.snippet}`);
    for (const fix of fixes) console.error(`  Fix: ${fix}`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
