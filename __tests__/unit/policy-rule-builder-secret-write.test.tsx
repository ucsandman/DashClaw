import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const { default: PolicyRuleBuilderSection } = await import(
  '@/policies/components/PolicyRuleBuilderSection'
);

const form = { type: 'protected_path', name: 'Secret files', action: 'require_approval', protectedPaths: ['**/.env'], anySecretWrite: false };
const show = (over = {}, onChange = () => {}) =>
  render(<PolicyRuleBuilderSection form={{ ...form, ...over }} actionOptions={[]} onChange={onChange} />);
const box = () => screen.getByRole('checkbox', { name: /Writing a secret file, from any tool/ }) as HTMLInputElement;

describe('PolicyRuleBuilderSection, protected_path', () => {
  it('shows whether the rule covers shell writes', () => {
    show();
    expect(box().checked).toBe(false);
  });

  it('shows the choice of the default pack', () => {
    show({ anySecretWrite: true });
    expect(box().checked).toBe(true);
  });

  it('one click turns it on for an installed rule', () => {
    const onChange = vi.fn();
    show({}, onChange);
    fireEvent.click(box());
    expect(onChange).toHaveBeenCalledWith('anySecretWrite', true);
  });
});
