import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import DecisionReadout from '../../app/decisions/[actionId]/_components/DecisionReadout';

const command = 'cd /c/work/shop && npm run build && npm test -- --reporter verbose | tail -20';
const action = {
  action_id: 'act_example', agent_id: 'builder', status: 'completed', duration_ms: 2400,
  declared_goal: `Bash: ${command}`, output_summary: 'Tests 12 passed\nDone',
};
const writeText = vi.fn();

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(cleanup);

const show = (over = {}, guardDecision: any = { decision: 'allow' }) =>
  render(<DecisionReadout action={{ ...action, ...over }} guardDecision={guardDecision} />).container;

describe('DecisionReadout', () => {
  it('tells the decision in words and shows the command and the output once', () => {
    const text = show().textContent!;
    expect(text).toContain('builder asked to run a command. DashClaw allowed it. It completed after 2.4 s.');
    expect(text.split('npm run build')).toHaveLength(2);
    expect(text.split('Tests 12 passed\nDone')).toHaveLength(2);
  });

  it.each([
    ['Copy command', command],
    ['Copy output', 'Tests 12 passed\nDone'],
    ['Copy path', 'C:\\work\\shop'],
  ])('%s copies exactly what was recorded', async (name, expected) => {
    show();
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expected));
    await screen.findByText('Copied');
  });

  it('copies a command that opens the folder, and links to VS Code', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Copy Explorer command' }));
    await waitFor(() => expect(writeText.mock.calls[0]![0]).toContain("Invoke-Item -LiteralPath 'C:\\work\\shop'"));
    expect(screen.getByRole('link', { name: 'Open in VS Code' }).getAttribute('href')).toBe('vscode://file/C:/work/shop/');
  });

  it('says so when copying fails', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    expect(await screen.findByText("Couldn't copy")).toBeTruthy();
  });

  it('shows the folder that the hook recorded', () => {
    show({ declared_goal: 'PowerShell: npm test' }, { decision: 'allow', context: { cwd: 'C:\\work\\shop' } });
    expect(screen.getByRole('region', { name: 'Folder' }).textContent).toContain('C:\\work\\shop');
    cleanup();
    show({ declared_goal: 'Bash: cd .. && npm test' }, { decision: 'allow', context: { cwd: 'C:\\work\\shop' } });
    expect(screen.getByRole('region', { name: 'Folder it started in' })).toBeTruthy();
  });

  it('says when no folder was recorded', () => {
    expect(show({ declared_goal: 'Bash: npm test' }).textContent).toContain("doesn't say which folder");
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('folds a long output until it is asked for', () => {
    show({ output_summary: Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') });
    const toggle = screen.getByRole('button', { name: 'Show all 40 lines' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps a plain goal and a missing check simple', () => {
    const text = show({ declared_goal: 'Read the example docs', output_summary: null, status: 'running' }, null).textContent!;
    expect(text).toContain('builder asked to do this. It has not reported an end yet.');
    expect(text).toContain('Read the example docs');
    expect(text).not.toContain('Folder');
  });
});
