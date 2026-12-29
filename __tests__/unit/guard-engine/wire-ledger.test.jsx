import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('') }));

const { default: Ledger } = await import('@/policies/components/Ledger.tsx');

const row = (id, name, rules) => ({ id, name, policy_type: 'risk_threshold', active: 1, agent_ids: null, rules: JSON.stringify(rules) });
const rows = [
  row('gp_fx', 'Effects line', { threshold: 0, action: 'require_approval', short_list: true, only_evidence_flags: ['effect_db_destroy', 'effect_cloud_destroy'] }),
  row('gp_odd', 'Odd flag line', { threshold: 0, action: 'require_approval', short_list: true, only_evidence_flags: ['my_flag'] }),
  row('gp_both', 'Flag and score line', { threshold: 90, action: 'require_approval', short_list: true, only_evidence_flags: ['protected_target'] }),
  { ...row('gp_push', 'Push line', { action: 'require_approval', short_list: true, git_push: { force: true, branches: ['main', 'release/*'] } }), policy_type: 'require_approval' },
  { ...row('gp_types', 'Types line', { action: 'require_approval', short_list: true, action_types: ['deploy'] }), policy_type: 'require_approval' },
  row('gp_score', 'Score line', { threshold: 70, action: 'require_approval', short_list: true }),
];

let calls;
const mount = async () => {
  render(<Ledger summary={null} contract={null} highlightPolicy={null} prefill={null} refreshSignal={0} onChanged={() => {}} registerActions={() => {}} />);
  await screen.findByText('Effects line');
};
const rowOf = (name) => screen.getByText(name).closest('tr');

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 200, json: async () => ({ policies: rows }) };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('a policy line keyed on effects, in the rules ledger', () => {
  it('says what it holds on, with no score to read or edit', async () => {
    await mount();
    const tr = rowOf('Effects line');
    expect(tr.textContent).toContain('Require approval for any action that deletes a database or the data in it or a cloud resource');
    expect(tr.textContent).not.toContain('≥');
    expect(tr.querySelector('select')).toBeNull();
    expect(screen.queryByLabelText('Edit Effects line')).toBeNull();
    // Pausing it stays one click.
    expect(screen.getByLabelText('Pause Effects line')).toBeTruthy();
  });

  it('names the tag when a flag has no words', async () => {
    await mount();
    expect(rowOf('Odd flag line').textContent).toContain('any action whose evidence is tagged my_flag');
    expect(rowOf('Odd flag line').textContent).not.toContain('≥');
  });

  it('says which pushes a git rule covers', async () => {
    await mount();
    expect(rowOf('Push line').textContent).toContain('Require approval for force pushes over main or a release branch');
    expect(rowOf('Types line').textContent).toContain('Require approval for deploy');
  });

  it('leaves a score line as it was', async () => {
    await mount();
    expect(rowOf('Score line').textContent).toContain('any action scoring risk ≥ 70');
    expect(screen.getByLabelText('Edit threshold for Score line').value).toBe('70');
    expect(screen.getByLabelText('Edit Score line')).toBeTruthy();
  });

  it('keeps the flags when a line with flags and a score is edited in the form', async () => {
    await mount();
    for (const [name, flags] of [['Flag and score line', ['protected_target']], ['Score line', undefined]]) {
      calls = [];
      fireEvent.click(screen.getByLabelText(`Edit ${name}`));
      fireEvent.click(await screen.findByRole('button', { name: /^(save|update)/i }));
      await waitFor(() => expect(calls.some((c) => c.init?.method === 'PATCH')).toBe(true));
      const sent = JSON.parse(JSON.parse(calls.find((c) => c.init?.method === 'PATCH').init.body).rules);
      expect(sent.only_evidence_flags).toEqual(flags);
      await screen.findByText('Effects line');
    }
  });
});
