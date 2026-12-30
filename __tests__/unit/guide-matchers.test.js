/**
 * The guides and the landing page show the hook settings people paste by hand.
 * They must show what the installers write, or a hand made install governs less.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as jsYaml from 'js-yaml';
import { describe, expect, it } from 'vitest';

import { buildConfigTomlBlock } from '../../cli/lib/codex/install.js';

const read = (file) => readFileSync(path.join(process.cwd(), file), 'utf8');
const shipped = JSON.parse(read('hooks/settings.json')).hooks;
const matcherOf = (event) => shipped[event][0].matcher;

function matcherLines(text, event) {
  return [...text.matchAll(new RegExp(`\\[\\[hooks\\.${event}\\]\\]\\nmatcher = ("[^"]*")`, 'g'))].map((m) => JSON.parse(m[1]));
}

describe('hook matchers shown to people', () => {
  it('Claude Code guide shows the shipped settings', () => {
    const block = read('app/guides/claude-code/page.tsx').match(/const hookSettingsJson = `([\s\S]*?)`;/)[1];
    const guide = JSON.parse(block).hooks;
    expect(guide.PreToolUse[0].matcher).toBe(matcherOf('PreToolUse'));
    expect(guide.PostToolUse[0].matcher).toBe(matcherOf('PostToolUse'));
  });

  it('platform guide names the shipped matchers', () => {
    const guide = read('public/guides/platform-guide-data.json');
    expect(guide).toContain(`hooks.json PreToolUse, matcher \`${matcherOf('PreToolUse')}\``);
    expect(guide).toContain(`hooks.json PostToolUse, matcher \`${matcherOf('PostToolUse')}\``);
  });

  it.each(['app/guides/codex/page.tsx', 'app/landingData.js'])('%s shows the block the Codex installer writes', (file) => {
    const page = read(file);
    const written = buildConfigTomlBlock({ hooksDir: '/h', mcpServerPath: '/m' });
    expect(matcherLines(page, 'PreToolUse')).toEqual(matcherLines(written, 'PreToolUse'));
    const post = matcherLines(page, 'PostToolUse');
    if (post.length) expect(post).toEqual(matcherLines(written, 'PostToolUse'));
  });

  it('Hermes guide shows the shipped snippet', () => {
    const snippet = jsYaml.load(read('plugins/dashclaw/.hermes-plugin/hermes_config_snippet.yaml')).hooks;
    const block = read('app/guides/hermes/page.tsx').match(/const hermesConfigYamlBlock = `([\s\S]*?)`;/)[1];
    const guide = jsYaml.load(block.replace(/\\\$\{/g, '${')).hooks;
    for (const event of ['pre_tool_call', 'post_tool_call']) {
      expect(guide[event].map((h) => h.matcher)).toEqual(snippet[event].map((h) => h.matcher));
    }
  });
});
