/**
 * Platform guide dataset: the authored catalog in app/guides/platform/guide-source.json
 * plus the facts that can be read from somewhere else.
 *
 * Placeholders in the source are filled in here:
 *   {{versions.<unit>}}                       the resolved version of a unit in release.json
 *   {{counts.sdk.node|python}}                public SDK methods
 *   {{counts.mcp.tools|resources}}            core MCP definitions
 *   {{counts.mcp.registered}}                 core tools plus the credential gated ones
 * A string that is only a placeholder takes the type of the value, so a count
 * comes out as a number. An unknown placeholder fails the build, and so does a
 * version or a count that somebody typed where a placeholder belongs.
 *
 * Two fields exist only in the built file: meta.counts is a tally of the items
 * by status, and meta.generatedAt is the date of the newest captured example.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SOURCE_PATH = 'app/guides/platform/guide-source.json';
export const OUTPUT_PATH = 'public/guides/platform-guide-data.json';

const TOKEN = /\{\{((?:versions|counts)\.[A-Za-z.]+)\}\}/g;
const ONLY_TOKEN = /^\{\{((?:versions|counts)\.[A-Za-z.]+)\}\}$/;

/** Tools in mcp-server/src/registration.ts that register next to the core definitions. */
export function gatedMcpTools(root) {
  const src = readFileSync(join(root, 'mcp-server/src/registration.ts'), 'utf8');
  return new Set([...src.matchAll(/["']((?:dashclaw_|export_dashclaw_)[a-z_]+)["']/g)].map((m) => m[1]));
}

/** Our own versions and counts in a `package` block. Requirements on others (engines, dependencies) are facts to type. */
const DERIVED_KEY = /^version$|_?count$/;

function typedFacts(node, path) {
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => {
    if (DERIVED_KEY.test(key)) return ONLY_TOKEN.test(value) ? [] : [`${path}.${key} is ${JSON.stringify(value)}`];
    return typedFacts(value, `${path}.${key}`);
  });
}

export function buildGuide(source, facts) {
  const typed = source.areas.flatMap((area) => typedFacts(area.package, `${area.id}.package`));
  // The health example shows the version of the build that serves the guide.
  for (const example of source.liveExamples.http) {
    const version = /"version":\s*("[^"]*")/.exec(example.response ?? '')?.[1];
    if (version && version !== '"{{versions.platform}}"') typed.push(`liveExamples ${example.id} says version ${version}`);
  }
  if (typed.length) throw new Error(`${SOURCE_PATH}: use a placeholder such as {{versions.sdk}}, not a typed value:\n  ${typed.join('\n  ')}`);

  const lookup = (path) => {
    const value = path.split('.').reduce((node, key) => node?.[key], facts);
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new Error(`${SOURCE_PATH}: unknown placeholder {{${path}}}`);
    }
    return value;
  };
  const fill = (node) => {
    if (typeof node === 'string') {
      const only = ONLY_TOKEN.exec(node);
      return only ? lookup(only[1]) : node.replace(TOKEN, (_, path) => String(lookup(path)));
    }
    if (Array.isArray(node)) return node.map(fill);
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, fill(value)]));
    }
    return node;
  };

  const counts = { total: 0, stable: 0, beta: 0, experimental: 0, archived: 0, deprecated: 0 };
  for (const area of source.areas) {
    for (const item of area.items) {
      if (item.status in counts) counts[item.status] += 1;
      counts.total += 1;
    }
  }
  const generatedAt = source.liveExamples.http.map((e) => e.capturedAt).sort().at(-1);
  const guide = fill(source);
  return { ...guide, meta: { generatedAt, ...guide.meta, counts } };
}

export default {
  name: 'guide',
  async run(ctx) {
    const readJson = (path) => JSON.parse(readFileSync(join(ctx.root, path), 'utf8'));
    const { mcp } = ctx.counts;
    const guide = buildGuide(readJson(SOURCE_PATH), {
      versions: ctx.versions,
      counts: { ...ctx.counts, mcp: { ...mcp, registered: mcp.tools + gatedMcpTools(ctx.root).size } },
    });
    ctx.write(OUTPUT_PATH, `${JSON.stringify(guide, null, 2)}\n`);
  },
};
