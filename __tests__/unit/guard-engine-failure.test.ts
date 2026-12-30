import { beforeEach, describe, expect, it, vi } from 'vitest';

const { analyze } = vi.hoisted(() => ({ analyze: vi.fn() }));
vi.mock('@/lib/engine', async (original) => ({ ...(await original<object>()), analyze }));
vi.mock('@/lib/webhooks.js', () => ({ deliverGuardWebhook: vi.fn() }));
vi.mock('@/lib/llm.js', () => ({ checkSemanticGuardrail: vi.fn() }));
vi.mock('@/lib/repositories/settings.repository.js', () => ({ getSettings: vi.fn(async () => []) }));

import { unreadableReport } from '@/lib/engine/verdict';
import { guard as run, installed } from '../guard-pack-helper';

/**
 * When the engine itself fails, nothing was read, so nobody can rule out a
 * catastrophe. The default pack has to hold the call then, even a harmless one.
 */
const rows = installed('catastrophe-only');
const guard = (context: Record<string, unknown>) => run(rows, { declared_goal: 'Bash: ls', ...context });

const toolCall = { tool_call: { tool: 'Bash', input: { command: 'ls' } } };
const act = { act: { kind: 'shell', command: 'ls' } };

describe('an engine that fails', () => {
  beforeEach(() => {
    analyze.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it.each([
    ['throws', () => { throw new Error('boom'); }],
    ['reports that it could not get through the call', () => unreadableReport()],
  ])('is held by the default pack when it %s', async (_how, behaviour) => {
    analyze.mockImplementation(behaviour);
    for (const evidence of [toolCall, act, { ...toolCall, ...act }]) {
      const v = await guard(evidence);
      expect(v.decision).toBe('require_approval');
      expect(v.matched_policies).toContain('hold_mass_destructive');
      expect(v.engine).toMatchObject({ verdict: 'hold', rules: ['H8.unreadable'], confident: false });
    }
  });

  it('changes nothing for a client that sends no evidence', async () => {
    analyze.mockImplementation(() => { throw new Error('boom'); });
    const v = await guard({});
    expect(v.decision).toBe('allow');
    expect(v.engine).toBeUndefined();
    expect(analyze).not.toHaveBeenCalled();
  });
});
