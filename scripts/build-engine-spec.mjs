#!/usr/bin/env node
/**
 * Build hooks/dashclaw_engine/spec.json from engine-spec/.
 *
 * engine-spec/tools/*.json  one ToolSpec per program (app/lib/engine/types.ts)
 * engine-spec/*.json        shared tables, copied under their file name
 *
 * The output is the single knowledge file both engine implementations load.
 * --check exits 1 when the committed file is stale.
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'engine-spec');
const OUT = join(ROOT, 'hooks', 'dashclaw_engine', 'spec.json');

const KINDS = new Set(['read', 'change', 'destroy', 'spend', 'send', 'exec']);
const DOMAINS = new Set([
  'fs', 'git', 'db', 'cloud', 'k8s', 'iac', 'container', 'pkg', 'net', 'proc',
  'sys', 'platform', 'lang', 'build', 'text', 'misc',
]);
// Regex features the Python mirror cannot share.
const BAD_REGEX = [/\\s/, /\(\?</, /\(\?P/, /\\p\{/, /(^|[^\\[])\.(?![^[]*\])/];

const errors = [];
function fail(file, msg) {
  errors.push(`${file}: ${msg}`);
}

function checkRegex(file, where, re) {
  if (typeof re !== 'string') return fail(file, `${where}: re must be a string`);
  for (const bad of BAD_REGEX) {
    if (bad.test(re)) fail(file, `${where}: regex "${re}" uses a feature outside the portable subset (${bad})`);
  }
  try {
    new RegExp(re);
  } catch (e) {
    fail(file, `${where}: regex "${re}" does not compile: ${e.message}`);
  }
}

function checkEntry(file, where, entry) {
  if (entry === null || typeof entry !== 'object') return fail(file, `${where}: must be an object`);
  if (entry.kind !== undefined && !KINDS.has(entry.kind)) fail(file, `${where}: unknown kind "${entry.kind}"`);
  if (entry.level !== undefined && ![0, 1, 2].includes(entry.level)) fail(file, `${where}: level must be 0, 1 or 2`);
  if (entry.level === 2 && !/^H([1-9]|10)\./.test(entry.rule || '')) {
    fail(file, `${where}: level 2 needs a rule starting with a rubric class (H1. to H10.)`);
  }
  if (entry.level === 1 && entry.rule && !/^(G|N)\./.test(entry.rule)) {
    fail(file, `${where}: level 1 rule must start with G. or N.`);
  }
  if (entry.say !== undefined && (typeof entry.say !== 'string' || /\.$/.test(entry.say) || /^[A-Z][a-z]/.test(entry.say))) {
    fail(file, `${where}: say must be a lower case verb phrase with no final period`);
  }
  if (entry.re !== undefined) checkRegex(file, where, entry.re);
  if (Array.isArray(entry.when)) entry.when.forEach((w, i) => checkEntry(file, `${where}.when[${i}]`, w));
  if (Array.isArray(entry.all)) {
    entry.all.forEach((c, i) => {
      if (c.re !== undefined) checkRegex(file, `${where}.all[${i}]`, c.re);
    });
  }
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    fail(path, `invalid JSON: ${e.message}`);
    return null;
  }
}

const spec = { v: 1, tools: {}, aliases: {}, tables: {} };

const toolsDir = join(SRC, 'tools');
if (existsSync(toolsDir)) {
  for (const name of readdirSync(toolsDir).filter((f) => f.endsWith('.json')).sort()) {
    const file = `engine-spec/tools/${name}`;
    const tool = readJson(join(toolsDir, name));
    if (!tool) continue;
    if (typeof tool.tool !== 'string' || tool.tool !== tool.tool.toLowerCase()) {
      fail(file, 'tool must be a lower case string');
      continue;
    }
    if (`${tool.tool}.json` !== name) fail(file, `file name must be ${tool.tool}.json`);
    if (typeof tool.noun !== 'string' || !tool.noun) fail(file, 'noun is required');
    if (!DOMAINS.has(tool.domain)) fail(file, `unknown domain "${tool.domain}"`);
    if (spec.tools[tool.tool]) fail(file, `duplicate tool "${tool.tool}"`);
    for (const [key, entry] of Object.entries(tool.sub || {})) checkEntry(file, `sub["${key}"]`, entry);
    (tool.verbs || []).forEach((v, i) => {
      checkEntry(file, `verbs[${i}]`, v);
      if (v.re === undefined) fail(file, `verbs[${i}]: re is required`);
    });
    if (tool.fallback) checkEntry(file, 'fallback', tool.fallback);
    (tool.always || []).forEach((a, i) => checkEntry(file, `always[${i}]`, a));
    if (tool.skipWords !== undefined && !Array.isArray(tool.skipWords)) fail(file, 'skipWords must be a list');
    spec.tools[tool.tool] = tool;
    for (const alias of tool.aliases || []) {
      if (spec.aliases[alias] && spec.aliases[alias] !== tool.tool) {
        fail(file, `alias "${alias}" already belongs to "${spec.aliases[alias]}"`);
      }
      spec.aliases[alias] = tool.tool;
    }
  }
}

if (existsSync(SRC)) {
  for (const name of readdirSync(SRC).filter((f) => f.endsWith('.json')).sort()) {
    const table = readJson(join(SRC, name));
    if (table !== null) spec.tables[basename(name, '.json')] = table;
  }
}

if (errors.length) {
  console.error(`engine spec: ${errors.length} problem(s)`);
  for (const e of errors) console.error(`  ${e}`);
  process.exit(1);
}

/** JSON with sorted keys and every non ASCII character escaped, so byte offsets equal character offsets. */
function ascii(value) {
  return JSON.stringify(sortKeys(value)).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * spec.json is one file read whole by TypeScript. The Python hook starts fresh on every tool
 * call, so it reads spec_index.json instead (aliases plus [offset, length] of each tool and
 * table inside spec.json) and then parses only the slices it needs.
 */
const index = { v: 1, aliases: spec.aliases, tools: {}, tables: {}, size: 0 };
let text = `{"aliases":${ascii(spec.aliases)}`;
for (const part of ['tables', 'tools']) {
  text += `,"${part}":{`;
  Object.keys(spec[part]).sort().forEach((key, i) => {
    const body = ascii(spec[part][key]);
    text += `${i ? ',' : ''}${JSON.stringify(key)}:`;
    index[part][key] = [text.length, body.length];
    text += body;
  });
  text += '}';
}
text += `,"v":${spec.v}}\n`;
index.size = text.length;
JSON.parse(text);

const outputs = [[OUT, text], [join(dirname(OUT), 'spec_index.json'), `${ascii(index)}\n`]];
if (process.argv.includes('--check')) {
  for (const [file, want] of outputs) {
    if ((existsSync(file) ? readFileSync(file, 'utf8') : '') !== want) {
      console.error(`engine spec: hooks/dashclaw_engine/${basename(file)} is stale. Run: node scripts/build-engine-spec.mjs`);
      process.exit(1);
    }
  }
  console.log(`engine spec: up to date (${Object.keys(spec.tools).length} tools)`);
} else {
  for (const [file, want] of outputs) writeFileSync(file, want);
  console.log(`engine spec: wrote ${Object.keys(spec.tools).length} tools, ${Object.keys(spec.tables).length} tables`);
}
