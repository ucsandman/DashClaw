import { describe, expect, it } from 'vitest';
import { answeredIn, median, summarize } from '../../scripts/mobile-acceptance/ledger-latency.mjs';

const at = (s) => new Date(Date.UTC(2026, 11, 1, 0, 0, s)).toISOString();
const row = (created, approved, by, agent = 'deploy-bot') => ({ created_at: at(created), approved_at: approved === null ? null : at(approved), approved_by: by, agent_id: agent });

describe('ledger latency', () => {
  it('takes a real median', () => {
    expect(median([])).toBeNull();
    expect(median([30, 10, 20])).toBe(20);
    expect(median([10, 40, 20, 30])).toBe(25);
  });
  it('groups by where the answer came from', () => {
    expect(answeredIn('slack:U1')).toBe('slack');
    expect(answeredIn('sms:*0199')).toBe('sms');
    expect(answeredIn('operator')).toBe('dashclaw');
    expect(answeredIn('usr_1:slack')).toBe('dashclaw');
  });
  it('skips denials, test approvals and impossible times', () => {
    expect(summarize([
      row(0, 10, 'slack:U1'), row(0, 30, 'operator'), row(0, null, null),
      row(0, 1, 'slack:U1', 'dashclaw-channel-test'), row(20, 10, 'operator'),
    ])).toEqual({ all: [
      { where: 'everywhere', approvals: 2, medianSeconds: 20 },
      { where: 'slack', approvals: 1, medianSeconds: 10 },
      { where: 'dashclaw', approvals: 1, medianSeconds: 30 },
    ] });
  });
  it('splits before and after a date', () => {
    const result = summarize([row(0, 50, 'operator'), row(100, 105, 'slack:U1')], Date.parse(at(60)));
    expect(result.before[0]).toEqual({ where: 'everywhere', approvals: 1, medianSeconds: 50 });
    expect(result.after[0]).toEqual({ where: 'everywhere', approvals: 1, medianSeconds: 5 });
  });
});
