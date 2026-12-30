import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/webhooks.js', () => ({ deliverGuardWebhook: vi.fn() }));
vi.mock('@/lib/llm.js', () => ({ checkSemanticGuardrail: vi.fn() }));
vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: vi.fn(async () => []) }));

import { classifyAct } from '@/lib/guard/evidence';
import { validateActionRecord, validateGuardInput } from '@/lib/validate.js';
import { guard, installed } from '../guard-pack-helper';

interface Checked { valid: boolean; errors: string[]; data: { tool_call?: Record<string, unknown> } }
const routes: Array<[string, (toolCall: unknown) => Checked]> = [
  ['guard', (tool_call) => validateGuardInput({ action_type: 'other', tool_call }) as unknown as Checked],
  ['actions', (tool_call) => validateActionRecord({ agent_id: 'a', action_type: 'other', declared_goal: 'g', tool_call }) as unknown as Checked],
];
const call = { tool: 'Bash', input: { command: 'ls' } };
const nested = (depth: number): unknown => (depth === 0 ? 'x' : { a: nested(depth - 1) });

describe.each(routes)('tool_call on the %s route', (_name, check) => {
  it('is optional', () => {
    const v = check(undefined);
    expect(v.valid).toBe(true);
    expect(v.data).not.toHaveProperty('tool_call');
  });

  it('keeps the known fields and drops the rest', () => {
    const known = { ...call, cwd: '/w', home: '/home/u', shell: 'posix', branch: 'main' };
    const v = check({ ...known, evidence_flags: ['git_message'], verdict: 'allow' });
    expect(v).toMatchObject({ valid: true, errors: [] });
    expect(v.data.tool_call).toEqual(known);
  });

  it.each([
    ['a string', 'ls', /tool_call/],
    ['no tool', { input: {} }, /tool_call\.tool must be a non-empty string/],
    ['a long tool name', { ...call, tool: 'x'.repeat(257) }, /tool_call\.tool exceeds/],
    ['no input', { tool: 'Bash' }, /tool_call\.input must be an object/],
    ['a list as input', { tool: 'Bash', input: ['ls'] }, /tool_call\.input must be an object/],
    ['a cwd that is not text', { ...call, cwd: 5 }, /tool_call\.cwd must be a string/],
    ['a long branch', { ...call, branch: 'x'.repeat(256) }, /tool_call\.branch exceeds/],
    ['an unknown shell', { ...call, shell: 'fish' }, /tool_call\.shell must be one of/],
    ['more than 64 KB', { tool: 'Bash', input: { command: 'x'.repeat(64 * 1024) } }, /TOOL_CALL_TOO_LARGE/],
    ['more than 64 levels', { tool: 'Bash', input: nested(80) }, /TOOL_CALL_TOO_DEEP/],
  ])('refuses %s', (_label, value, error) => {
    const v = check(value);
    expect(v.valid).toBe(false);
    expect(v.errors.join('\n')).toMatch(error);
    expect(v.data).not.toHaveProperty('tool_call');
  });

  it('survives a payload nested far past the limit', () => {
    let deep: unknown = 'x';
    for (let i = 0; i < 100_000; i++) deep = { a: deep };
    expect(check({ tool: 'Bash', input: deep }).valid).toBe(false);
  });
});

describe('what is stored of a tool_call', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

  it('has its secrets removed, by pattern and by name', async () => {
    const key = ['sk', 'live', 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('_');
    const stored: string[] = [];
    await guard(installed('catastrophe-only'), {
      declared_goal: 'Call the API',
      tool_call: { tool: 'mcp__crm__update', input: { note: `use ${key}`, client_secret: 'hunter2hunter2', nested: [{ password: 'pw-in-a-list' }] } },
    }, (_text, values) => { stored.push(JSON.stringify(values)); });
    const all = stored.join('\n');
    expect(all).toContain('mcp__crm__update');
    expect(all).toContain('[REDACTED');
    for (const secret of [key, 'hunter2hunter2', 'pw-in-a-list']) expect(all).not.toContain(secret);
  });
});

describe('every act kind through classifyAct', () => {
  it.each([
    ['shell', { kind: 'shell', command: 'rm -rf ~' }, 'security', 100, 'protected_target'],
    ['http', { kind: 'http', request: { method: 'POST', url: 'https://api.stripe.com/v1/charges', body_excerpt: 'amount=1' } }, 'security', 95, 'spend'],
    ['sql', { kind: 'sql', statement: 'DROP TABLE users' }, 'security', 95, 'destructive'],
    ['file', { kind: 'file', file: { path: '/work/app/.env', content_excerpt: 'A=1' } }, 'security', 95, 'engine_hold'],
  ])('%s harm is graded as harm', (_kind, act, type, risk, flag) => {
    const c = classifyAct(act as Parameters<typeof classifyAct>[0]);
    expect(c?.derived_action_type).toBe(type);
    expect((c?.base_risk ?? 0) + (c?.modifiers ?? []).reduce((s, m) => s + m.delta, 0)).toBeGreaterThanOrEqual(risk);
    expect(c?.flags).toContain(flag);
  });

  it.each([
    ['shell', { kind: 'shell', command: 'ls -la' }],
    ['http', { kind: 'http', request: { method: 'GET', url: 'https://example.com/' } }],
    ['sql', { kind: 'sql', statement: 'SELECT 1' }],
    ['file', { kind: 'file', file: { path: 'src/a.ts' } }],
  ])('%s work is not', (_kind, act) => {
    const c = classifyAct(act as Parameters<typeof classifyAct>[0]);
    expect(c).not.toBeNull();
    const flags = c?.flags ?? [];
    for (const f of ['engine_hold', 'engine_warn', 'destructive', 'protected_target', 'spend']) expect(flags).not.toContain(f);
  });
});
