/**
 * The platform guide claims to document every public surface. Its catalog is
 * written by hand (app/guides/platform/guide-source.json), so this compares the
 * catalog with the code. Versions and counts are not compared: `npm run derive`
 * fills them in, so they cannot disagree with their source.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateApiInventory } from '../../scripts/generate-api-inventory.mjs';
import { SOURCE_PATH, buildGuide, gatedMcpTools } from '../../scripts/release/steps/guide.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const guide = JSON.parse(read(SOURCE_PATH));

const area = (id) => {
  const value = guide.areas.find((candidate) => candidate.id === id);
  if (!value) throw new Error(`platform guide area ${id} is missing`);
  return value;
};
const names = (source, re) => [...source.matchAll(re)].map((match) => match[1]);

function classMethods(path, pattern, endOfClass) {
  const lines = read(path).split(/\r?\n/);
  const start = lines.findIndex((line) => /^class DashClaw\b/.test(line));
  if (start < 0) throw new Error(`${path}: class DashClaw is missing`);
  const methods = [];
  for (const line of lines.slice(start + 1)) {
    if (endOfClass?.test(line)) break;
    const name = pattern.exec(line)?.[1];
    if (name && name !== 'constructor') methods.push(name);
  }
  return methods;
}

const documentedMethods = (areaId) =>
  area(areaId).items.map((item) => item.name.replace(/^client\./, '').split(/[.(]/)[0]);
const documentedKind = (areaId, kind) =>
  area(areaId).items.filter((item) => item.kind === kind).map((item) => item.name);

/** An empty scan means the pattern stopped matching the code, not that all is well. */
function expectSameSet(inCode, inGuide) {
  const code = new Set(inCode);
  const documented = new Set(inGuide);
  expect(code.size).toBeGreaterThan(0);
  expect({
    missingFromGuide: [...code].filter((name) => !documented.has(name)).sort(),
    goneFromCode: [...documented].filter((name) => !code.has(name)).sort(),
  }).toEqual({ missingFromGuide: [], goneFromCode: [] });
}

describe('platform guide covers exactly what the code has', () => {
  it('API routes and methods', async () => {
    const inventory = await generateApiInventory(ROOT);
    const inCode = inventory.routes.flatMap((route) => route.methods.map((method) => `${method} ${route.path}`));
    const inGuide = guide.areas.filter((a) => a.kind === 'api').flatMap((a) => a.items).flatMap((item) => {
      // Combined entries are written "GET/POST /path".
      const [methods, ...rest] = item.name.split(' ');
      return methods.split('/').map((method) => `${method} ${rest.join(' ')}`);
    });
    expectSameSet(inCode, inGuide);
  });

  it('Node SDK methods', () => {
    const pattern = /^ {2}(?:static\s+)?(?:async\s+|\*\s*)?([A-Za-z][A-Za-z0-9_]*)\s*\(/;
    expectSameSet(classMethods('sdk/dashclaw.js', pattern), documentedMethods('sdk-node'));
  });

  it('Python SDK methods', () => {
    const pattern = /^ {4}(?:async\s+)?def\s+([A-Za-z][A-Za-z0-9_]*)\s*\(/;
    expectSameSet(classMethods('sdk-python/dashclaw/client.py', pattern, /^[A-Za-z]/), documentedMethods('sdk-python'));
  });

  it('Node SDK exports', () => {
    const errors = names(read('sdk/dashclaw.js'), /^class ([A-Za-z]+Error) extends Error/gm);
    expectSameSet(['DashClaw', ...errors, 'scrubAct'], area('sdk-node').package.topLevelExports);
  });

  it('Python SDK exports', () => {
    const all = /__all__\s*=\s*\[([\s\S]*?)\]/m.exec(read('sdk-python/dashclaw/__init__.py'))?.[1] ?? '';
    expectSameSet(names(all, /["']([^"']+)["']/g), area('sdk-python').package.top_level_exports['from dashclaw import ...']);
  });

  it('MCP tools', () => {
    const core = names(read('mcp-server/src/tools.ts'), /^\s*name:\s*["']((?:dashclaw_|export_dashclaw_)[a-z_]+)["']/gm);
    expect(core.length).toBeGreaterThan(0);
    expectSameSet([...core, ...gatedMcpTools(ROOT)], documentedKind('mcp', 'mcp-tool'));
  });

  it('MCP resources', () => {
    const uris = names(read('mcp-server/src/resources.ts'), /^\s*uri:\s*["']([^"']+)["']/gm);
    expectSameSet(uris, documentedKind('mcp', 'mcp-resource'));
  });

  it('CLI commands', () => {
    const help = /DashClaw CLI[\s\S]*?Config:/.exec(read('cli/bin/dashclaw.js'))?.[0] ?? '';
    const commands = names(help, /^\s{2}(dashclaw\s+(?!<)[^\n]+?)(?:\s{2,}.*)?$/gm).map((name) => name.trim());
    expectSameSet(commands, area('cli').items.map((item) => item.name));
  });
});

describe('platform guide source', () => {
  const facts = {
    versions: { platform: '9.8.7', sdk: '9.8.6', cli: '9.8.5', mcp: '9.8.4', plugin: '9.8.3', openclaw: '9.8.2', demo: '9.8.1' },
    counts: { sdk: { node: 901, python: 902 }, mcp: { tools: 903, resources: 904, registered: 905 } },
  };

  it('fills every placeholder, and counts come out as numbers', () => {
    const built = buildGuide(guide, facts);
    const builtArea = (id) => built.areas.find((a) => a.id === id);
    expect(JSON.stringify(built)).not.toMatch(/\{\{(versions|counts)/);
    expect(JSON.parse(built.liveExamples.http.find((e) => e.id === 'health').response).version).toBe('9.8.7');
    expect(builtArea('sdk-node').package.version).toBe('9.8.6');
    expect(builtArea('sdk-python').package.method_count).toBe(902);
  });

  it.each([
    ['a package version', (g) => { g.areas.find((a) => a.id === 'cli').package.version = '0.13.0'; }, 'cli.package.version is "0.13.0"'],
    ['a nested package version', (g) => { g.areas.find((a) => a.id === 'plugins').package.bundle.version = '3.4.9'; }, 'plugins.package.bundle.version is "3.4.9"'],
    ['a version next to a placeholder', (g) => { g.areas.find((a) => a.id === 'mcp').package.version = '{{versions.mcp}} (3.1.0)'; }, 'mcp.package.version'],
    ['a count', (g) => { g.areas.find((a) => a.id === 'sdk-python').package.method_count = 97; }, 'sdk-python.package.method_count is 97'],
    ['the version in the health example', (g) => {
      const health = g.liveExamples.http.find((e) => e.id === 'health');
      health.response = health.response.replace('{{versions.platform}}', '4.67.0');
    }, 'liveExamples health says version "4.67.0"'],
  ])('refuses %s that somebody typed', (_what, change, message) => {
    const source = structuredClone(guide);
    change(source);
    expect(() => buildGuide(source, facts)).toThrow(message);
  });

  it('labels no captured example with the version it was captured on', () => {
    // An example is as current as the last CI run, which asks a running server
    // the same questions (regen-platform-guide-examples.mjs --check).
    const text = JSON.stringify(guide.liveExamples).replaceAll('{{versions.platform}}', '');
    expect([...text.matchAll(/(?<![\d.])v?\d+\.\d+\.\d+(?![\d.])/g)].map((m) => m[0])).toEqual([]);
  });

  it('refuses an unknown placeholder', () => {
    const source = { meta: {}, liveExamples: { http: [] }, areas: [{ title: '{{versions.nope}}', items: [] }] };
    expect(() => buildGuide(source, facts)).toThrow('{{versions.nope}}');
  });
});
