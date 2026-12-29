import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { load } from 'js-yaml';
import { EFFECT_CODES } from '@/lib/guard/effect-codes';
import { SPEND_ACTION_TYPES } from '@/lib/guard/evaluate.effect';

const root = path.resolve(import.meta.dirname, '../..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');

// The hook grades findings on the agent's machine; the server grades them again
// from its own table. The two are written in different languages, so nothing
// but this test keeps them the same.
describe('effect codes: hook table and server table', () => {
  const hook = JSON.parse(read('hooks/dashclaw_agent_intel/effect_preview/codes.json')).codes;

  it('the server knows every code the hook can send, at the same level', () => {
    const server = Object.fromEntries(Object.keys(hook).map((code) => [code, EFFECT_CODES[code]?.level ?? 'MISSING']));
    expect(server).toEqual(hook);
  });

  it('the server has no code the hook does not send', () => {
    expect(Object.keys(EFFECT_CODES).filter((code) => !(code in hook))).toEqual([]);
  });
});

describe('spend types an auto pass refuses', () => {
  it('are the ones the spend-lockdown pack holds', () => {
    const pack = load(read('app/lib/guardrails/packs/spend-lockdown/policies.yml'));
    const hold = pack.policies.find((p) => p.id === 'hold_all_spend');
    expect([...SPEND_ACTION_TYPES].sort()).toEqual([...hold.rules.action_types].sort());
  });
});
