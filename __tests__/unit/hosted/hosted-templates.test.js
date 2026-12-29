import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  STACK_OPTIONS,
  renderTemplate,
} from '../../../app/connect/hostedTemplates.js';

const SAMPLE = {
  endpoint: 'https://hosted.example.com',
  apiKey: 'oc_live_abc123def456',
  workspaceId: 'org_xyz789',
};

describe('hostedTemplates', () => {
  it('exposes 4 stack options with id, label, description', () => {
    expect(STACK_OPTIONS).toHaveLength(4);
    const ids = STACK_OPTIONS.map((s) => s.id);
    expect(ids).toEqual(['claude-code', 'mcp', 'openclaw', 'langchain']);
    for (const opt of STACK_OPTIONS) {
      expect(opt.id).toBeTruthy();
      expect(opt.label).toBeTruthy();
      expect(opt.description).toBeTruthy();
    }
  });

  it('claude-code is one command a new machine can run, and it installs the hooks', () => {
    // The JSON this used to print was ignored by Claude Code, and MCP holds
    // nothing. `dashclaw` alone is not found where the CLI was never installed.
    const { language, code } = renderTemplate('claude-code', SAMPLE);
    expect(language).toBe('bash');
    expect(code).toBe('npx -y @dashclaw/cli install claude --endpoint https://hosted.example.com --key oc_live_abc123def456');
  });

  it('renders a URL-mode MCP config for mcp', () => {
    const { language, code, note } = renderTemplate('mcp', SAMPLE);
    // Claude Code skips a url entry that does not say it is http.
    expect(JSON.parse(code).mcpServers.dashclaw.type).toBe('http');
    // Claude Desktop needs the custom connector, which needs a claimed workspace.
    expect(note).toContain('Claude Desktop does not read this config');
    expect(note).toContain('https://hosted.example.com/api/mcp');
    expect(language).toBe('json');
    expect(code).toContain('https://hosted.example.com/api/mcp');
    expect(code).toContain('oc_live_abc123def456');
    expect(code).toContain('x-api-key');
    expect(code).toContain('mcpServers');
  });

  it('renders a manual install + env snippet for openclaw', () => {
    const { language, code } = renderTemplate('openclaw', SAMPLE);
    expect(language).toBe('bash');
    expect(code).toContain('@dashclaw/openclaw-plugin');
    expect(code).toContain('oc_live_abc123def456');
    expect(code).toContain('https://hosted.example.com');
    expect(code).toContain('DASHCLAW_URL');
  });

  it('the langchain snippet only uses names the Python SDK really has', () => {
    const { language, code } = renderTemplate('langchain', SAMPLE);
    const sdk = readFileSync(new URL('../../../sdk-python/dashclaw/client.py', import.meta.url), 'utf8');
    const init = readFileSync(new URL('../../../sdk-python/dashclaw/__init__.py', import.meta.url), 'utf8');
    expect(language).toBe('python');
    const imported = /from dashclaw import (\w+)/.exec(code)[1];
    expect(init).toContain(imported);
    expect(sdk).toContain(`class ${imported}:`);
    for (const [, method] of code.matchAll(/client\.(\w+)\(/g)) expect(sdk).toContain(`def ${method}(self`);
    for (const [, arg] of code.matchAll(/^ {4}(\w+)="/gm)) expect(sdk).toContain(`        ${arg}`);
    // Without its own id a second run reuses the first, spent, approval.
    expect(code).toContain('"idempotency_key": str(uuid.uuid4())');
    expect(code).toContain('oc_live_abc123def456');
    expect(code).toContain('https://hosted.example.com');
  });

  it('throws on unknown stack id', () => {
    expect(() => renderTemplate('nope', SAMPLE)).toThrow(/unknown stack/i);
  });

  it('throws on removed codex id (previously supported)', () => {
    expect(() => renderTemplate('codex', SAMPLE)).toThrow(/unknown stack/i);
  });

  it('never emits undefined/null literals in substituted output', () => {
    for (const opt of STACK_OPTIONS) {
      const { code } = renderTemplate(opt.id, SAMPLE);
      expect(code).not.toMatch(/undefined/);
      expect(code).not.toMatch(/\bnull\b/);
    }
  });
});
