import { describe, expect, it } from 'vitest';
import { successRate } from '../../app/lib/success-rate';

describe('successRate', () => {
  it('leaves unknown outcomes out of the total', () => {
    expect(successRate({ total: '10', completed: '3', unknown: '4' }).label).toBe('50%');
    expect(successRate({ total: 4, completed: 3 }).label).toBe('75%');
  });

  it('shows 0% when no outcome is known, and says how many were left out', () => {
    expect(successRate({}).label).toBe('0%');
    const none = successRate({ total: 2, completed: 0, unknown: 2 });
    expect(none.label).toBe('0%');
    expect(none.title).toContain('2 with an unconfirmed outcome are left out');
  });
});
