import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import EffectPreviewPanel from '../../app/policies/components/EffectPreviewPanel';
import PolicyAuthoringPanel from '../../app/policies/components/PolicyAuthoringPanel';
import { createDefaultPolicyFormState } from '../../app/policies/lib/policyFormModel';

// The switch on /policies for the one setting that lets a preview remove a
// question. A small fake of /api/policies stands in for the server.
type Row = { id: string; policy_type: string; active: number; agent_ids: string | null; rules: string; name?: string };
const row = (rules: object, extra: Partial<Row> = {}): Row => ({
  id: 'gp_1', policy_type: 'effect_preview', active: 1, agent_ids: null, rules: JSON.stringify(rules), ...extra,
});

function serve(rows: Row[], refuse?: { status: number; error: string }) {
  const writes: Array<{ method: string; body: any }> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET') return { ok: true, status: 200, json: async () => ({ policies: rows }) };
    const body = JSON.parse(String(init?.body));
    writes.push({ method, body });
    if (refuse) return { ok: false, status: refuse.status, json: async () => ({ error: refuse.error }) };
    if (method === 'POST') rows.push(row(JSON.parse(body.rules), { id: 'gp_new' }));
    else Object.assign(rows.find((r) => r.id === body.id) as Row, { rules: JSON.stringify(body.rules), ...(body.active ? { active: 1 } : {}) });
    return { ok: true, status: 200, json: async () => ({}) };
  }));
  return writes;
}

const SKIP = 'Skip the question when a preview shows no harm';
const WIDE = 'Also skip it for commands whose text does not say what they do';
const theSwitch = (name = SKIP) => screen.findByRole('switch', { name });
const now = (name = SKIP) => screen.getByRole('switch', { name });
// Saved and read back: the state is right and the switch takes clicks again.
const isOn = (on: boolean, name = SKIP) => waitFor(() => {
  expect(now(name).getAttribute('aria-checked')).toBe(String(on));
  expect(now().getAttribute('aria-disabled')).toBe('false');
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('EffectPreviewPanel', () => {
  it('shows the built-in behaviour and the trade with no rule at all', async () => {
    serve([]);
    render(<EffectPreviewPanel />);
    expect((await theSwitch()).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(/If the preview shows harm, you are asked/)).toBeTruthy();
    expect(screen.getByText(/turning this on means trusting that machine/)).toBeTruthy();
  });

  it('one click creates the rule, a second turns it off again', async () => {
    const writes = serve([]);
    const onChanged = vi.fn();
    render(<EffectPreviewPanel onChanged={onChanged} />);
    fireEvent.click(await theSwitch());
    await isOn(true);
    expect(writes[0]).toEqual({
      method: 'POST',
      body: { name: 'Effect preview', policy_type: 'effect_preview', rules: JSON.stringify({ on_harmful: 'require_approval', auto_pass_harmless: true }) },
    });
    fireEvent.click(now());
    await isOn(false);
    expect(writes[1]).toEqual({ method: 'PATCH', body: { id: 'gp_new', rules: { on_harmful: 'require_approval', auto_pass_harmless: false } } });
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('keeps everything else in a rule it edits', async () => {
    const writes = serve([row({ on_harmful: 'warn', shape_exceptions: ['bash:x'] })]);
    render(<EffectPreviewPanel />);
    expect(await screen.findByText(/your rule warns and lets the command run/)).toBeTruthy();
    fireEvent.click(await theSwitch());
    await isOn(true);
    expect(writes[0]?.body.rules).toEqual({ on_harmful: 'warn', shape_exceptions: ['bash:x'], auto_pass_harmless: true });
  });

  it('waking a paused rule does not quietly turn the hold into a warning', async () => {
    const writes = serve([row({ on_harmful: 'warn' }, { active: 0 })]);
    render(<EffectPreviewPanel />);
    fireEvent.click(await theSwitch());
    await isOn(true);
    expect(writes[0]?.body).toEqual({ id: 'gp_1', active: true, rules: { on_harmful: 'require_approval', auto_pass_harmless: true } });
  });

  it('is on only when every rule that covers all agents says so', async () => {
    serve([row({ auto_pass_harmless: true }), row({}, { id: 'gp_2' }), row({}, { id: 'gp_3', agent_ids: '["a"]' })]);
    render(<EffectPreviewPanel />);
    expect((await theSwitch()).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(/One more rule covers specific agents/)).toBeTruthy();
  });

  it('the second switch waits for the first, then raises the risk limit it stops at', async () => {
    const writes = serve([row({ on_harmful: 'warn', auto_pass_harmless: false })]);
    render(<EffectPreviewPanel />);
    expect((await theSwitch(WIDE)).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(now(WIDE));
    expect(writes).toHaveLength(0);
    expect(screen.getByText(/commands at risk 70 or higher/)).toBeTruthy();

    fireEvent.click(now());
    await isOn(true);
    expect(writes[0]?.body.rules).not.toHaveProperty('max_risk');
    fireEvent.click(now(WIDE));
    await isOn(true, WIDE);
    expect(writes[1]?.body.rules).toEqual({ on_harmful: 'warn', auto_pass_harmless: true, max_risk: 90 });
    expect(screen.getByText(/commands at risk 90 or higher/)).toBeTruthy();

    fireEvent.click(now(WIDE));
    await isOn(false, WIDE);
    expect(writes[2]?.body.rules).toEqual({ on_harmful: 'warn', auto_pass_harmless: true });
  });

  it('turning the first switch off clears the second', async () => {
    const writes = serve([row({ auto_pass_harmless: true, max_risk: 90 })]);
    render(<EffectPreviewPanel />);
    await theSwitch();
    await isOn(true, WIDE);
    fireEvent.click(now());
    await isOn(false);
    expect(writes[0]?.body.rules).toEqual({ auto_pass_harmless: false });
    expect(now(WIDE).getAttribute('aria-checked')).toBe('false');
    expect(now(WIDE).getAttribute('aria-disabled')).toBe('true');
  });

  it('shows the lowest limit, as the guard reads it, and keeps one stricter than the default', async () => {
    const writes = serve([row({ auto_pass_harmless: true, max_risk: 90 }), row({ auto_pass_harmless: true, max_risk: 40 }, { id: 'gp_2' })]);
    render(<EffectPreviewPanel />);
    await theSwitch();
    await isOn(false, WIDE);
    expect(screen.getByText(/commands at risk 40 or higher/)).toBeTruthy();
    fireEvent.click(now());
    await isOn(false);
    expect(writes.map((w) => w.body.rules)).toEqual([{ auto_pass_harmless: false }, { auto_pass_harmless: false, max_risk: 40 }]);
  });

  it('keeps focus on the switch while it saves, and ignores a second click', async () => {
    const writes = serve([]);
    render(<EffectPreviewPanel />);
    const button = await theSwitch() as HTMLButtonElement;
    button.focus();
    fireEvent.click(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await isOn(true);
    expect(document.activeElement).toBe(now());
    expect(writes).toHaveLength(1);
  });

  it('takes a click on its words', async () => {
    const writes = serve([]);
    render(<EffectPreviewPanel />);
    fireEvent.click(await screen.findByText(SKIP));
    await isOn(true);
    expect(writes).toHaveLength(1);
  });

  it('says so when the server refuses, and stays off', async () => {
    serve([], { status: 403, error: 'Admin access required' });
    render(<EffectPreviewPanel />);
    fireEvent.click(await theSwitch());
    expect((await screen.findByRole('alert')).textContent).toBe('Admin access required');
    await isOn(false);
  });
});

describe('the rule editor', () => {
  const editor = (type: string, extra: object = {}) => {
    const onChange = vi.fn();
    render(<PolicyAuthoringPanel {...({ form: { ...createDefaultPolicyFormState(), type, ...extra }, onChange, agents: [], actionOptions: [], policyTypes: [], onSubmit: () => {} } as any)} />);
    return onChange;
  };

  it('offers both controls with the opt in off', () => {
    editor('effect_preview');
    expect((screen.getByLabelText('Effect preview on harm') as HTMLSelectElement).value).toBe('require_approval');
    expect((screen.getByLabelText(/Skip the question when the preview shows no harm/) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('Still ask at this risk or higher') as HTMLInputElement).disabled).toBe(true);
  });

  it('keeps the risk limit at or below the critical line', () => {
    const onChange = editor('effect_preview', { autoPassHarmless: true });
    const limit = screen.getByLabelText('Still ask at this risk or higher');
    fireEvent.change(limit, { target: { value: '99' } });
    // The panel hands its parent an updater, not a value.
    expect(onChange.mock.calls[0]?.[0](createDefaultPolicyFormState()).previewMaxRisk).toBe(90);
  });

  it('does not claim this rule stays silent without a Short List line', () => {
    editor('effect_preview');
    expect(screen.queryByText(/it just never stops the agent/)).toBeNull();
    cleanup();
    editor('protected_path');
    expect(screen.getByText(/it just never stops the agent/)).toBeTruthy();
  });
});
