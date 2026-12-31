/**
 * The hook only governs the tools its matcher names, and the matcher has
 * copies: two installers, two shipped settings files, the guide, and the regex
 * the Stop hook counts coverage with. A copy that lags leaves tool calls
 * running with no guard call (PowerShell did, until 2026-12).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HOOK_EVENTS, MANAGED_HOOK_FILES as CLI_MANAGED } from '../../cli/lib/claude/install.js';
import { CODEX_TOOL_MATCHER } from '../../cli/lib/codex/install.js';
import { globalGovernanceBlocks, hookBlocks, MANAGED_HOOK_FILES } from '../../scripts/install-hooks.mjs';

const read = (p) => readFileSync(path.join(process.cwd(), p), 'utf8');
const PRE = HOOK_EVENTS.PreToolUse.matcher;
const POST = HOOK_EVENTS.PostToolUse.matcher;

const pair = (hooks) => [hooks.PreToolUse[0].matcher, hooks.PostToolUse[0].matcher];

describe('Claude Code matcher copies', () => {
  it.each([
    ['scripts/install-hooks.mjs (project)', () => pair(hookBlocks())],
    ['scripts/install-hooks.mjs (global)', () => pair(globalGovernanceBlocks('/repo'))],
    ['hooks/settings.json', () => pair(JSON.parse(read('hooks/settings.json')).hooks)],
    ['plugins/dashclaw/hooks/hooks.json', () => pair(JSON.parse(read('plugins/dashclaw/hooks/hooks.json')).hooks)],
    ['app/guides/claude-code/page.tsx', () => [...read('app/guides/claude-code/page.tsx').matchAll(/"matcher": "([^"]+)"/g)].map((m) => m[1])],
    ['public/guides/platform-guide-data.json', () => [...read('public/guides/platform-guide-data.json').matchAll(/hooks\.json (?:Pre|Post)ToolUse, matcher `([^`]+)`/g)].map((m) => m[1])],
  ])('%s equals the CLI installer', (_name, get) => {
    expect(get()).toEqual([PRE, POST]);
  });

  it('PostToolUse is PreToolUse without Skill', () => {
    expect(POST.split('|')).toEqual(PRE.split('|').filter((t) => t !== 'Skill'));
  });

  it('both installers call the same scripts their own', () => {
    expect(CLI_MANAGED).toEqual(MANAGED_HOOK_FILES);
  });

  it('the Stop hook counts coverage over the same tools', () => {
    const source = read('hooks/dashclaw_agent_intel/stop_transcript.py');
    expect(source.match(/GOVERNED_TOOL_RE = re\.compile\(\s*r"\^\(\?:(.+)\)\$"/)?.[1]).toBe(PRE);
  });

  it('hooks/README.md quotes it', () => {
    expect(read('hooks/README.md')).toContain(`ships as \`${PRE}\``);
  });
});

describe('Codex matcher copies', () => {
  it.each([['app/guides/codex/page.tsx'], ['app/landingData.js']])('%s', (file) => {
    const found = [...read(file).matchAll(/^matcher = "([^"]+)"/gm)].map((m) => m[1]);
    expect(found.length).toBeGreaterThan(0);
    expect(new Set(found)).toEqual(new Set([CODEX_TOOL_MATCHER]));
  });
});

describe('Hermes matcher copies', () => {
  it('the guide equals the shipped snippet', () => {
    const matchers = (p) => [...read(p).matchAll(/- matcher: "([^"]+)"/g)].map((m) => m[1]);
    const shipped = matchers('plugins/dashclaw/.hermes-plugin/hermes_config_snippet.yaml');
    expect(shipped).toHaveLength(2);
    expect(matchers('app/guides/hermes/page.tsx')).toEqual(shipped);
  });
});
