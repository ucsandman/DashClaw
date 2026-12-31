// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findCounts, findHandKeptCounts, visibleText } from '../../scripts/lib/hand-kept-counts.mjs';
import { computeCounts } from '../../scripts/release/lib/counts.mjs';

const ROOT = process.cwd();

// App code imports app/lib/derived/counts.json; prose states no number at all.
// The only typed counts allowed, by file and exact text.
const ALLOWED = [
  { file: 'app/practical-systems/page.tsx', match: '40+ custom AI tools', reason: "the founder's work at an earlier company" },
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

  it('finds no typed count in any current doc, manifest, example or shipped file', () => {
    const found = findHandKeptCounts(ROOT)
      .filter((f) => !ALLOWED.some((a) => a.file === f.file && a.match === f.match))
      .map((f) => `${f.file}:${f.line}: ${f.match}`);
    expect(found).toEqual([]);
  }, 60_000);
});

describe('findCounts', () => {
  it.each([
    '41 tools',
    'Forty-one governed tools',
    'forty one tools',
    'a set of 41 governance tools',
    'tools: 41',
    'MCP tools exposed over HTTP: 17',
    'The tool count is 17.',
    '## Tools (17)',
    '17 (seventeen) MCP tools',
    'The server exposes seventeen carefully scoped tools.',
    'The server ships with **17**\nMCP tools.',
    '41+ tools',
    'over 200 API routes',
    'more than two hundred HTTP endpoints',
    'nearly 1,136 routes',
    'a 41-method SDK',
    'The SDK has 41 public functions.',
    'The Python client has 61 methods',
    'the Python SDK **61**',
    'three read-only MCP resources',
    'twenty policy types',
    '20 kinds of guard policy',
    '20 live `policy_type` values',
    'ten one-click shields',
    'nine pre-built safety switches',
    'a dozen MCP tools',
    '43 stable, 18 beta',
    'Routes 136 · Tools 17',
    '| MCP tools | 41 |',
    '| 41 | MCP tools |',
    '| Routes | Shields |\n|---|---|\n| 136 | 10 |',
    '![tools](https://img.shields.io/badge/MCP_tools-17-orange)',
    '"description": "17 MCP tools for governance"',
    '**Core governance (5)**',
    'The server offers at most 41 tools.',
    'It ships with up to 41 tools.',
    'Your agent used all 41 tools.',
    'You can call 41 tools over MCP.',
    'The downloads page lists 41 tools.',
    'across 6 groups',
    'DashClaw has five tools.',
    'The server gives your agent seven tools.',
    'There are nine routes.',
    'Seven MCP tools let an agent ask for approval.',
    'When all ten tools are on, nothing slips through.',
    '## 9 tools',
    'Nine tools, one server',
    'Work orders: 8 methods (create, list, close)',
    '17 tools plus 3 read-only resources',
    'four of 17 tools',
    'dashclaw_guard and 16 other tools',
    'If you connect it, your agent sees 17 tools.',
    'A team that installs DashClaw gets 17 tools.',
    'The sample app calls all 17 MCP tools.',
    'Your server has 140 routes.',
    'Your DashClaw project has 140 routes.',
    'Codex sees 17 DashClaw tools.',
  ])('catches %j', (text) => {
    expect(findCounts(text)).not.toEqual([]);
  });

  it.each([
    'dozens of tools',
    'The agent used 12 tools in one run.',
    'In that session it called about 30 tools.',
    'Resources come in pages of 50 resources.',
    'Returns at most 100 resources.',
    'up to 20 methods per call',
    'The hook watches three file tools.',
    'the last 10 tools',
    'Each page holds 50 resources.',
    'A page has at most 50 resources.',
    'one tool call',
    'Two transports, one tool surface',
    'five tool calls were blocked',
    'a six-hour run, cannot watch every tool',
    '3 minutes per tool',
    'A command over 8192 characters and most other tools are sent without an act',
    'A digest keyed with the API key goes along: two calls never look the same',
    'It returns 200 from every route.',
    '401 on protected routes',
    'RFC 9728 OAuth Protected Resource',
    'step 2 of the tools guide',
    'Resources (512 MB)',
    'In 2026 the tools moved.',
    'every route on port 3000',
    'v2 tools',
    '1. Open the tools\n2. Pick a route\n3. Read the resources',
    'timeout: 60\n\npost_tool_call: true',
    '| Tools | 80% |',
    'We compared it with three other governance tools.',
    'If two policy types match, the stricter one wins.',
    'When two routes answer the same path, the first one is used.',
    'The sample app has three routes.',
    'An example store with 12 routes shows the pattern.',
    'Picture a team with 40 endpoints behind a proxy.',
    'Your API has 25 endpoints and one of them deletes data.',
    'It maps five Windsurf tools and three Gemini CLI tools.',
    'We moved two endpoints behind the admin check.',
    'Pick two or three tools to start with.',
    'These two methods return the same shape.',
  ])('accepts %j', (text) => {
    expect(findCounts(text)).toEqual([]);
  });
});

describe('visibleText', () => {
  it.each([
    '<p><strong>41</strong> MCP tools</p>',
    '<p>\n  The server exposes seventeen\n  MCP tools.\n</p>',
    '<p>{41} tools</p>',
    '<p>17{" "}<em>tools</em></p>',
    '<Stat value="41" label="MCP tools" />',
    '<Stat label="MCP tools" value={41} />',
    '<dl><dt>Policy types</dt><dd>20</dd></dl>',
    "const stats = [{ value: 41, label: 'MCP tools' }];",
    "const stats = [['Policy types', 20]];",
    "const text = 'DashClaw ships 41 ' +\n  'SDK methods';",
    'const text = `${name} has 17 MCP tools`;',
    "export const metadata = { description: 'Seventeen MCP tools' };",
  ])('leaves the count in %j', (source) => {
    expect(findCounts(visibleText(source))).not.toEqual([]);
  });

  it.each([
    '<p>{counts.mcp.tools} MCP tools</p>',
    'const text = `${counts.sdk.node} methods`;',
    '// 17 tools\nconst x = 1;',
    "import tools from '17-tools';",
    '<div><Icon size={16} />Tools</div>',
    '<p className="mt-10">Tools</p>',
    'const first = tools.slice(0, 5);',
    "json({ error: 'No such route' }, { status: 404 });",
  ])('hides what no visitor reads in %j', (source) => {
    expect(findCounts(visibleText(source))).toEqual([]);
  });
});

describe('findHandKeptCounts', () => {
  it('reads docs, manifests, examples and code, and leaves history and tests alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'counts-'));
    try {
      const put = (file, text) => {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
      };
      const read = [
        '.claude-plugin/marketplace.json', 'README.md', 'app/page.tsx', 'docs/a-new-guide.md', 'examples/demo/main.py',
        'glama.json', 'hooks/a.py', 'install-mac.sh', 'mcp-server/server.json', 'plugins/dashclaw/.hermes-plugin/plugin.yaml',
        'plugins/dashclaw/skills/dashclaw-governance/SKILL.md', 'public/a.svg', 'public/embed.html', 'sdk-python/pyproject.toml', 'sdk/README.md',
      ];
      for (const file of read) put(file, file.endsWith('.tsx') ? '\n<p>17 MCP tools</p>' : '\n"17 MCP tools"');
      put('app/marked.tsx', '\n// typed-number-ok: another product\nexport const T = "17 MCP tools";');
      put('docs/dated.md', '## Tested on 2026-12-29\n\n17 MCP tools');
      put('app/stats.js', 'const TOOL_COUNT = 17;');
      for (const file of ['CHANGELOG.md', 'docs/releases/v5.md', 'app/page.test.tsx']) put(file, '<p>17 MCP tools</p>');

      const found = findHandKeptCounts(root).map((f) => `${f.file}:${f.line}`);
      expect(found.sort()).toEqual([...read.map((f) => `${f}:2`), 'app/stats.js:1'].sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
