import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const { default: PolicyAuthoringPanel } = await import(
  '@/policies/components/PolicyAuthoringPanel'
);
const { createDefaultPolicyFormState, POLICY_TYPE_OPTIONS } = await import(
  '@/policies/lib/policyFormModel.js'
);

function renderPanel(type: string) {
  const form = { ...createDefaultPolicyFormState(), type };
  const onChange = vi.fn();
  render(
    <PolicyAuthoringPanel
      form={form}
      policyTypes={POLICY_TYPE_OPTIONS as any}
      actionOptions={[]}
      agents={[]}
      onChange={onChange}
    />,
  );
  return { form, onChange };
}

describe('PolicyAuthoringPanel: Short List section', () => {
  it('states the slot for a webhook_check instead of offering an opt-out the server refuses', () => {
    const { form, onChange } = renderPanel('webhook_check');
    expect(screen.getByText('This rule occupies a Short List slot when enabled.')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /Interrupts unattended runs/ })).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: /Ungrantable/ }));
    expect(onChange.mock.calls[0]![0](form)).toMatchObject({ ungrantable: true });
  });

  it('keeps the opt-in checkbox, off by default, for a type that can be watched', () => {
    renderPanel('risk_threshold');
    const box = screen.getByRole('checkbox', { name: /Interrupts unattended runs/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.queryByRole('checkbox', { name: /Ungrantable/ })).toBeNull();
  });
});
