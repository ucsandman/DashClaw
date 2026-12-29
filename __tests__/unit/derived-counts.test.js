// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeCounts } from '../../scripts/release/lib/counts.mjs';

const ROOT = process.cwd();

// Files that used to carry hand-kept counts. App code imports
// app/lib/derived/counts.json; prose states no number at all.
const FILES = [
  'README.md',
  'docs/README.md',
  'docs/integrations/mcp.md',
  'docs/CLAUDE-DESKTOP-PLUGIN.md',
  'PROJECT_DETAILS.md',
  'docs/policy-modes.md',
  'docs/monetization-plan.md',
  'docs/sdk-reference.md',
  'docs/architecture/runtime-api.md',
  'docs/sdk-parity.md',
  'mcp-server/README.md',
  'sdk/README.md',
  'sdk-python/README.md',
  'examples/README.md',
  'examples/managed-agent-mcp/README.md',
  'examples/managed-agent-mcp/main.py',
  'app/docs/page.tsx',
  'app/downloads/page.tsx',
  'app/page.tsx',
  'app/landingData.js',
];

// Each pattern is one shape a count was written in. `[*` ]*` allows markdown
// bold or code marks between the number and its noun.
const HAND_KEPT = [
  // "N routes", "N stable", "N governance MCP tools", "N read-only resources",
  // "N-method", "N public methods", "N policy types", "N live `policy_type`"
  /\b\d+[- ](?:(?:stable|governance|governance-core|MCP|guard|public|read-only|live)[- ])*[*`]*(?:routes?|stable|beta|experimental|tools?|resources|methods?|policy[ _]types?)\b/i,
  // Headings, nav labels and table rows: "Tools (N)", "Resources (N)"
  /\b(?:Tools|Resources) \(\d+/,
  // Group bullets: "**Core governance (N)**"
  /\*\*(?:Core governance|Retrospection|Agent identity|Team Tasks|Plans) \(\d+\)/,
  // "across N groups", "in N groups"
  /\b(?:across|in) \d+ groups\b/,
  // "N pre-built safety switches", spelled or in digits
  /\b(?:\d+|seven|eight|nine|ten|eleven|twelve) pre-built safety switches/i,
  // "the Python SDK **N**", "method_count": N
  /Python SDK \*\*\d+\*\*|"method_count":\s*\d+/,
];

describe('derived counts', () => {
  it('computes every count from source as a positive integer', async () => {
    const counts = await computeCounts(ROOT);

    expect(Object.keys(counts).sort()).toEqual(['mcp', 'policyTypes', 'routes', 'sdk', 'shields']);
    expect(Object.keys(counts.routes).sort()).toEqual(['beta', 'experimental', 'stable', 'total']);
    expect(Object.keys(counts.sdk).sort()).toEqual(['node', 'python']);
    expect(Object.keys(counts.mcp).sort()).toEqual(['resources', 'toolNames', 'tools']);

    const numbers = [
      ...Object.values(counts.routes),
      ...Object.values(counts.sdk),
      counts.mcp.tools,
      counts.mcp.resources,
      counts.policyTypes,
      counts.shields,
    ];
    for (const n of numbers) {
      expect(Number.isInteger(n) && n > 0).toBe(true);
    }
    expect(counts.mcp.toolNames).toHaveLength(counts.mcp.tools);
  }, 60_000);

  it('finds no hand-kept count in the files that used to carry one', () => {
    const found = [];
    for (const file of FILES) {
      readFileSync(join(ROOT, file), 'utf8').split('\n').forEach((line, i) => {
        for (const pattern of HAND_KEPT) {
          const match = pattern.exec(line);
          if (match) found.push(`${file}:${i + 1}: ${match[0]}`);
        }
      });
    }
    expect(found).toEqual([]);
  });
});
