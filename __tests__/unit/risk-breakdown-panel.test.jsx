import React from 'react';
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import RiskBreakdownPanel from '@/components/RiskBreakdownPanel';

// What a person reads on the decision page. The arithmetic itself is covered
// in risk-explanation.test.js.

const BREAKDOWN = {
  base: { action_type: 'research', score: 10 },
  modifiers: [],
  server_total: 10,
  template: { id: 'rt_1', name: 'Production Safety', score: 15 },
  client_reported: 10,
  effective: 15,
  predictive: { adjustment: 5, statistical_adjustment: 5, llm: null, basis: 'no_history' },
  final: 20,
};

describe('RiskBreakdownPanel', () => {
  it('groups the competing scores, marks the highest, and prints the sum', () => {
    const { container, getAllByText } = render(<RiskBreakdownPanel breakdown={BREAKDOWN} />);
    const text = container.textContent;
    expect(text).toContain('DashClaw takes the highest of these scores');
    expect(text).toContain('not added together');
    expect(getAllByText('Highest')).toHaveLength(1);
    const highest = container.querySelectorAll('[data-highest="true"]');
    expect(highest).toHaveLength(1);
    expect(highest[0].textContent).toContain('Production Safety');
    expect(highest[0].textContent).toContain('15');
    expect(text).toContain('No history yet');
    expect(text).toContain('15 + 5 = 20');
    expect(text).not.toMatch(/max-folded|prior|clamped|effective/i);
  });

  it('names a tie, and drops the comparison when there is one score', () => {
    const tie = render(<RiskBreakdownPanel breakdown={{ ...BREAKDOWN, client_reported: 15 }} />);
    expect(tie.getAllByText('Tied for highest')).toHaveLength(2);

    const one = render(<RiskBreakdownPanel breakdown={{ ...BREAKDOWN, template: null, client_reported: null, effective: 10, predictive: null, final: 10 }} />);
    expect(one.container.textContent).toContain('The starting score');
    expect(one.container.textContent).not.toContain('Highest');
    expect(one.container.textContent).not.toContain('Then it adjusts');
  });

  it('shows no sum for a record that does not add up, and says why', () => {
    const text = render(<RiskBreakdownPanel breakdown={{ ...BREAKDOWN, final: 60 }} />).container.textContent;
    expect(text).not.toContain('=');
    expect(text).toContain('the saved score is 60');
  });

  it('renders nothing for a missing/malformed breakdown', () => {
    expect(render(<RiskBreakdownPanel breakdown={null} />).container.textContent).toBe('');
    expect(render(<RiskBreakdownPanel breakdown={{}} />).container.textContent).toBe('');
  });
});
