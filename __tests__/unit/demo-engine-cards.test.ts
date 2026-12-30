import { describe, expect, it } from 'vitest';
import { actions } from '@/lib/demo/fixtures/realistic-agents';
import { engineInputFor } from '@/lib/guard/engineReport';
import { describeAction } from '@/lib/plain-language';

/**
 * The demo cannot carry the engine, so its cards are written by hand. This is
 * what keeps them honest: each card must be what the engine says today.
 */
const pending = [...new Map(
  actions.filter((a) => a.status === 'pending_approval').map((a) => [String(a.declared_goal), a]),
).values()];

function toolCallOf(goal: string) {
  const at = goal.indexOf(': ');
  const [tool, payload] = [goal.slice(0, at), goal.slice(at + 2)];
  return { tool, input: tool === 'Bash' ? { command: payload } : { file_path: payload } };
}

describe('demo approval cards', () => {
  it('shows every card of the pool', () => {
    expect(pending.length).toBeGreaterThanOrEqual(10);
  });

  it.each(pending.map((a) => [String(a.declared_goal), a] as const))('%s', (goal, action) => {
    const read = engineInputFor({ tool_call: toolCallOf(goal) });
    expect(action.engine).toEqual(read.engine);
    expect(action.engine_reading ?? null).toBe(read.engine_reading ?? null);
  });

  it('shows held, routine and unreadable calls', () => {
    const cards = pending.map((a) => describeAction(a as Parameters<typeof describeAction>[0]));
    expect(cards.some((c) => c.ruleId === 'engine.hold' && c.reversible === false)).toBe(true);
    expect(cards.some((c) => c.reassurance)).toBe(true);
    expect(cards.some((c) => c.confidence === 'unknown')).toBe(true);
  });
});
