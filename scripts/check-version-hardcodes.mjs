#!/usr/bin/env node
/**
 * Guard against typed version numbers (`npm run version:check`).
 *
 * No file on main holds a real version. Versions are computed from git history
 * (scripts/release/lib/versions.cjs) and written into the manifests only on the
 * release commit. So an `x.y.z` in shipped code or in a current product doc is a
 * number somebody typed, and it goes stale with the next commit.
 *
 * Three rules, one list of files (code that ships, plus every markdown file that
 * scripts/lib/product-files.mjs does not name as history):
 *
 *   literal   Any x.y.z, unless the text around it says why it cannot go stale:
 *             a since marker (`v2.13.3+`), history wording directly in front of
 *             it ("since", "removed in"), a range, or another product's version.
 *             Example values are listed below, per file and per exact value.
 *   pin       A DashClaw package followed by a version or a version variable.
 *             Install commands name no version, so they cannot name one that the
 *             registry does not serve.
 *   variable  A NEXT_PUBLIC_*_VERSION outside the files that may show it, or
 *             next to an SDK, CLI or install command. Units are versioned
 *             separately: the platform version is never the SDK's.
 *
 * In code (not in markdown) the comment `version-hardcode-allowed` on the line
 * switches off the literal rule for that line.
 *
 * Exit 1 on a finding, 0 if clean.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG, isProductDoc, isShippedCode, listFiles } from './lib/product-files.mjs';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');

// Values that look like a stale DashClaw version and are not one:
// { file: { exact value: reason } }.
const EXAMPLE_GOAL = 'the release an example agent deploys';
export const EXAMPLES = {
  '.claude/skills/dashclaw-agent/knowledge/sdk-reference.md': { '1.0.0': 'version of the example agent' },
  '.claude/skills/dashclaw-agent/register-on-dashclaw/SKILL.md': { '1.0.0': 'version of the example agent' },
  'app/lib/demo/fixtures/feature-agents.ts': { '2.1': EXAMPLE_GOAL },
  'app/lib/demo/fixtures/journey-agents.ts': { '3.0': EXAMPLE_GOAL },
  'app/lib/guard/route-record.ts': { '5.30.0': 'since marker in a code comment' },
  'app/lib/validate.js': { '127.0.1': 'the tail of a loopback address' },
  'brand/BRAND_GUIDELINES.md': { '1.9.1': 'version of the historical logo kit' },
  'cli/lib/codex/trust.js': {
    '0.142.0': 'oldest Codex CLI that enforces hook trust',
    '1.0.0': 'client version field of the Codex app server protocol',
  },
  'cli/lib/openclaw/install.js': { '1.6.5': 'the plugin version that was tried in production: a floor, raised by hand on purpose' },
  'cli/lib/up/fetch-app.js': {
    '4.21.0': 'example argument',
    '4.63.2': 'the incident behind this resolver',
    '4.66.0': 'the incident behind this resolver, and an example return value',
  },
  'docs/operator/fleet-management.md': { '1.0.0': 'version of the example agent' },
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
    'app/settings/page.tsx',
  ],
  // The plugin card on the downloads page shows the plugin's own version.
  NEXT_PUBLIC_PLUGIN_MANIFEST_VERSION: ['next.config.js', 'app/downloads/page.tsx'],
};

const LITERAL_RE = new RegExp([
  String.raw`(?<![\d.])v?(\d{1,3}\.\d{1,3}\.\d{1,3})(?!\d|\.\d)`,
  // x.y is a version only right behind a word that says so: "DashClaw v5.40", "version-5.40"
  String.raw`(?<=\b(?:dashclaw|version|release|SDK|CLI|server|plugin)[ :*\x60/-]{1,3})v?(\d{1,3}\.\d{1,3})(?![\d%]|\.\d)`,
].join('|'), 'gi');

const PACKAGE = String.raw`(?:@dashclaw\/[\w-]+|(?<![\w@:]|ucsandman\/)dashclaw(?:-demo)?)(?:\[[\w, -]*\])?`;
const PIN_RE = new RegExp([
  // dashclaw@1.2.3, dashclaw==1.2.3, dashclaw@${v}, dashclaw@{v}, dashclaw@$V, "dashclaw@" + v
  String.raw`${PACKAGE}\s?(?:@|[=~<>!]=+)\s?[\^~<>=]*(?!\d+(?:\.\d+){3})(?:v?\d[\w.+-]*|\$|\{|%|["'\x60]\s*\+)`,
  // "dashclaw": "^1.2.3" in a manifest snippet
  String.raw`"${PACKAGE}"\s*:\s*"[\^~<>=]*v?\d[\w.+-]*`,
].join('|'), 'gi');

const VARIABLE_RE = /\bNEXT_PUBLIC_\w*VERSION\b/g;
const INSTALL_RE = /\bSDKs?\b|\bCLI\b|\bnpm\b|\bnpx\b|\bpnpm\b|\byarn\b|\bpip\b|\binstall|Install|Command/;

const CURRENT = /\b(?:current|currently|latest|newest|today|as of|up to date|now (?:at|on|is|runs?|ships?))\b/i;
const CURRENT_AFTER = /^[ (,–—-]*(?:(?:which )?is )?(?:the |our )?(?:current|latest|newest)\b/i;
const HISTORY_BEFORE = new RegExp([
  String.raw`\b(?:since|before|until|prior to|(?:older|earlier|newer|later) than)`,
  String.raw`\b(?:added|changed|deleted|deprecated|dropped|fixed|introduced|removed|renamed|replaced|retired) in`,
].map((p) => String.raw`${p}(?: the)?(?: (?:builds?|CLI|DashClaw|platform|plugin|release|SDK|server|version)){0,2} $`).concat(String.raw`\bpre-$`).join('|'), 'i');
const HISTORY_AFTER = /^ (?:ceilings?|cull|failure|fix|incident)\b/i;
const PAST_TENSE = /^[^.;:!?]{0,80}?\b(?:was|were|had|did)\b/i;
const RANGE_BEFORE = /(?:[<>]=|[≤≥^~]|[\s(][<>]) ?$/;
const RANGE_AFTER = /^ (?:or|and) (?:above|earlier|higher|later|newer|older|up)\b/i;
// A pinned third party package, or a product whose version is not ours.
const OTHER_PRODUCT = /\b(?:ASVS|Claude Code|codex[- ]cli|Next\.js|Node(?:\.js)?(?= (?:1[89]|2\d)\.)|Python(?= 3\.)|React) [\d.]+$/i;
const OTHER_PACKAGE = /(?:^|[\s(,])(?!\S*(?:dashclaw|version)|(?:cli|platform|plugin|sdk)[@=])[\w@./-]+(?:@|==)$/i;

const BLANK_LINE = /\n\s*\n/;

/** Text next to a match with line breaks, comment prefixes and marks removed. */
function flatten(text) {
  return text.replace(/\s*\n[ \t]*(?:>|\*|\/\/|#)?[ \t]*/g, ' ').replace(/[`*"']/g, '');
}

function cannotGoStale(text, start, end, value) {
  const next = text.slice(end, end + 3);
  if (/^`?\+(?!["'`\w])/.test(next)) return true;
  const before = flatten(text.slice(Math.max(0, start - 120), start).split(BLANK_LINE).pop());
  const after = flatten(text.slice(end, end + 120).split(BLANK_LINE)[0]);
  if (RANGE_BEFORE.test(before) || RANGE_AFTER.test(after)) return true;
  if (OTHER_PRODUCT.test(before + value) || OTHER_PACKAGE.test(before) || before.endsWith('§')) return true;

  const clause = before.split(/[.;:!?]\s|[|()]/).pop();
  if (CURRENT.test(clause) || CURRENT_AFTER.test(after)) return false;
  if (HISTORY_BEFORE.test(clause) || HISTORY_AFTER.test(after)) return true;
  return /^\W*In $/.test(clause) && PAST_TENSE.test(after);
}

/** Every finding in one file's text: { rule, index, value }. */
function scanText(file, text) {
  const isDoc = isProductDoc(file);
  // SVG path data is full of x.y.z runs. Blank it, keeping every position.
  const source = isDoc ? text : text.replace(/\bd="[^"]*"/g, (m) => ' '.repeat(m.length));
  const lines = source.split('\n');
  const lineOf = (index) => source.slice(0, index).split('\n').length;
  const findings = [];
  const add = (rule, index, value) => {
    const line = lineOf(index);
    findings.push({ file, line, rule, version: value, snippet: lines[line - 1].trim().slice(0, 120) });
  };

  const pins = [...source.matchAll(PIN_RE)];
  for (const m of pins) if (!EXAMPLES[file]?.[m[0]]) add('pin', m.index, m[0]);

  for (const m of source.matchAll(LITERAL_RE)) {
    const end = m.index + m[0].length;
    const value = m[1] || m[2];
    if (value === '0.0.0' || EXAMPLES[file]?.[value]) continue;
    if (pins.some((p) => m.index < p.index + p[0].length && end > p.index)) continue;
    if (!isDoc && lines[lineOf(m.index) - 1].includes('version-hardcode-allowed')) continue;
    if (!cannotGoStale(source, m.index, end, value)) add('literal', m.index, value);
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
    .filter((f) => isProductDoc(f) || isShippedCode(f) || f === CATALOG)
    .flatMap((f) => scanText(f, readFileSync(join(root, f), 'utf8')));
}

const FIXES = {
  literal: [
    'Say it without a number, or read it from the version variable of that unit (next.config.js).',
    'For history, put the wording directly in front of the version: "since v2.13.3", "removed in v5.0.0", "(v2.13.3+)".',
    'For an example value, add the file and the exact value to EXAMPLES in scripts/check-version-hardcodes.mjs.',
  ],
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
