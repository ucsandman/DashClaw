/** The sentence on the approval card: describeAction with the guard engine's reading. */
import { describe, expect, it } from 'vitest';
import { describeAction, withEngineSentence } from '@/lib/plain-language';

const mcp = (input: unknown) => ({ kind: 'tool', tool: { name: 'mcp__postgres__query', input_excerpt: JSON.stringify(input) } });

describe('withEngineSentence', () => {
  const older = { headline: 'Does something', reversible: true as boolean | null, warnings: ['w'], intentKey: 'k', category: 'shell' };
  const reading = { parsed: true, effects: [{ kind: 'delete', harm: 'stop', rule: 'r', sure: true }], harm: 'stop', flags: ['effect_stop', 'effect_delete'], sentence: 'Deletes it.', confident: true, reversible: false };

  it('puts the engine sentence first and never calls a stop reversible', () => {
    const d = withEngineSentence(older as never, reading as never);
    expect(d.headline).toBe('Deletes it.');
    expect(d.reversible).toBe(false);
    expect(withEngineSentence(older as never, { ...reading, reversible: null } as never).reversible).not.toBe(true);
  });

  it('keeps the older description when the engine has nothing to say', () => {
    expect(withEngineSentence(older as never, null as never)).toEqual(older);
  });
});

describe('describeAction', () => {
  it('reads the command a person is asked about', () => {
    const d = describeAction({ action_type: 'security', declared_goal: 'Bash: rm -rf ~' } as never);
    expect(d.headline).toContain('home folder');
    expect(d.reversible).toBe(false);
  });

  it('reads the act when it is there, so a held MCP call says what it does', () => {
    const goal = { action_type: 'api', declared_goal: 'MCP: postgres/query' };
    const d = describeAction({ ...goal, act: mcp({ sql: 'DROP TABLE users' }) } as never);
    expect(d.headline).toContain('Deletes the table "users"');
    expect(d.reversible).not.toBe(true);
    expect(describeAction({ ...goal, act: mcp({ sql: 'SELECT 1' }) } as never).headline).toBe(describeAction(goal as never).headline);
  });

  it('falls back to the tags the guard stored: a held act is never described as reversible', () => {
    const d = describeAction({ action_type: 'apply', declared_goal: 'Write: cleanup.sh', evidence_flags: ['effect_stop', 'effect_delete'] } as never);
    expect(d.reversible).not.toBe(true);
    expect(d.warnings).toContain('Deletes files or folders in bulk.');
  });

  it('survives any act and any flags', () => {
    for (const bad of [null, 7, 'x', [], {}, { kind: 'tool' }, { kind: 'shell', command: 7 }]) {
      expect(() => describeAction({ action_type: 'x', declared_goal: 'Bash: ls', act: bad, evidence_flags: bad } as never)).not.toThrow();
    }
  });
});
