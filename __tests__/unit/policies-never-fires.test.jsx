import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('') }));

const { default: Ledger } = await import('@/policies/components/Ledger');

const row = (id, target_prefix) => ({
  id, name: `Rule ${id}`, policy_type: 'require_approval', active: 1, created_at: null,
  rules: JSON.stringify({ action_types: ['api'], target_prefix }),
});

function show(policies) {
  vi.stubGlobal('fetch', vi.fn(async (url) => ({
    ok: true, status: 200,
    json: async () => (String(url).split('?')[0] === '/api/policies' ? { policies } : { agents: [] }),
  })));
  const contract = { governed: true, mode_id: null, interrupts: [], silent: [], blocks: [], grants: [], custom: [], friction: {} };
  const summary = { rules: [], shortList: [], inert: [] };
  render(<Ledger summary={summary} contract={contract} onChanged={() => {}} registerActions={() => {}} />);
}

describe('/policies: a rule whose host cannot be read', () => {
  beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('says that the rule never fires and offers the host for editing', async () => {
    show([row('bad', 'pay.*.com'), row('good', 'https://pay.example.com')]);
    expect(await screen.findAllByText(/This rule may never fire/)).toHaveLength(1);
    expect(screen.getByText('https://pay.example.com')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Edit Rule bad'));
    expect(screen.getByLabelText(/Host or folder/).value).toBe('pay.*.com');
  });
});
