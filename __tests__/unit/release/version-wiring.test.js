import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Every unit has its own version, so a version that is wired to the wrong unit
 * looks plausible. Here each unit gets a version that no other unit has.
 */
const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const { units } = JSON.parse(readFileSync('release.json', 'utf8'));
const distinct = Object.fromEntries(Object.keys(units).map((name, i) => [name, `9.${i}.0`]));

describe('each version reaches the place that shows it', () => {
  const resolver = require(resolve(ROOT, 'scripts/release/lib/versions.cjs'));
  const real = resolver.resolveVersions;
  const config = resolve(ROOT, 'next.config.js');
  afterAll(() => {
    resolver.resolveVersions = real;
    delete require.cache[config];
  });

  it('in the environment of the app', () => {
    resolver.resolveVersions = () => ({ source: 'git', commit: null, versions: distinct, detail: {} });
    delete require.cache[config];
    const { env } = require(config);
    expect(Object.fromEntries(Object.entries(env).filter(([key]) => key.includes('VERSION')))).toEqual({
      NEXT_PUBLIC_DASHCLAW_VERSION: distinct.platform,
      NEXT_PUBLIC_PLUGIN_MANIFEST_VERSION: distinct.plugin,
      DASHCLAW_MCP_SERVER_VERSION: distinct.mcp,
    });
  });
});

describe('each manifest is stamped by the unit that ships it', () => {
  const rules = Object.entries(units).flatMap(([name, unit]) => (unit.stamp || []).map((r) => [r.file, name]));

  it.each(rules)('%s belongs to %s', (file, name) => {
    // The unit whose folder is the longest prefix of the path owns the file.
    const folders = Object.entries(units).flatMap(([unit, u]) => [
      ...(u.publish || []).filter((t) => t.dir).map((t) => [t.dir, unit]),
      ...u.paths.filter((p) => p.endsWith('/**') && existsSync(p.slice(0, -3))).map((p) => [p.slice(0, -3), unit]),
    ]);
    const owner = folders.filter(([dir]) => file.startsWith(`${dir}/`)).sort((a, b) => b[0].length - a[0].length)[0]?.[1] ?? 'platform';
    expect(owner).toBe(name);
  });

  it('and every published folder is stamped, under the name the registry knows', () => {
    for (const [name, unit] of Object.entries(units)) {
      for (const target of (unit.publish || []).filter((t) => t.dir)) {
        const file = join(target.dir, target.to === 'pypi' ? 'pyproject.toml' : 'package.json').split('\\').join('/');
        expect(unit.stamp.map((r) => r.file), `${name} publishes ${dirname(file)}`).toContain(file);
        const text = readFileSync(file, 'utf8');
        const published = target.to === 'pypi' ? /^name = "([^"]+)"/m.exec(text)[1] : JSON.parse(text).name;
        expect(published).toBe(target.name);
      }
    }
  });
});
