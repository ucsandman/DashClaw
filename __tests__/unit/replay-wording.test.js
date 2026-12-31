import { describe, it, expect } from 'vitest';
import { replayWording } from '@/lib/replay-wording';
import { ACTION_STATES } from '@/lib/action-lifecycle';

const words = (status, decision, outcome_status) => {
  const w = replayWording({ status, outcome_status }, decision);
  return [w.decision, w.result];
};

describe('replayWording', () => {
  it.each([
    ['pending_approval', 'require_approval', 'pending', 'REQUIRE APPROVAL', 'Waiting for approval'],
    ['pending_approval', undefined, 'pending', 'REQUIRE APPROVAL', 'Waiting for approval'],
    ['expired', undefined, 'pending', 'REQUIRE APPROVAL', 'Approval expired'],
    ['blocked', undefined, 'pending', 'BLOCK', 'Action blocked'],
    ['cancelled', 'allow', 'pending', 'ALLOW', 'Action cancelled'],
    ['running', 'allow', 'pending', 'ALLOW', 'No result yet'],
    ['pending', 'warn', 'pending', 'WARN', 'No result yet'],
    ['unknown', 'allow', 'lost_confirmation', 'ALLOW', 'Outcome unconfirmed'],
    ['completed', 'allow', 'completed', 'ALLOW', 'Action completed'],
    ['completed', 'allow_contained', 'pending', 'ALLOW CONTAINED', 'Action completed'],
    ['completed', 'allow', 'partial', 'ALLOW', 'Partly completed'],
    ['completed', 'allow', 'lost_confirmation', 'ALLOW', 'Outcome unconfirmed'],
    ['failed', 'allow', 'failed', 'ALLOW', 'Action failed'],
    ['failed', 'require_approval', 'pending', 'REQUIRE APPROVAL', 'Denied or failed'],
    ['failed', 'require_approval', 'failed', 'REQUIRE APPROVAL', 'Action failed'],
  ])('%s after %s with outcome %s', (status, decision, outcome, ...expected) => {
    expect(words(status, decision, outcome)).toEqual(expected);
  });

  it('never makes up a check that was not recorded', () => {
    for (const status of ['completed', 'failed', 'running', 'pending', 'cancelled', 'unknown']) {
      expect(words(status, undefined, 'pending')[0]).toBe('NOT RECORDED');
    }
  });

  it('calls only a failed, denied or blocked action an error, and has words for every state', () => {
    const errors = ACTION_STATES.filter((status) => replayWording({ status }, undefined).resultTone === 'error');
    expect(errors).toEqual(['blocked', 'failed']);
    expect(ACTION_STATES.filter((status) => replayWording({ status }, undefined).result === 'No result recorded')).toEqual([]);
    expect(replayWording({}, null).result).toBe('No result recorded');
  });
});
