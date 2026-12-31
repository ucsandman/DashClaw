import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import ApprovalRoutingPanel from '../../app/integrations/ApprovalRoutingPanel';
import { REMOTE_APPROVAL_DESTINATIONS } from '../../app/lib/remoteApprovalRouting';

afterEach(() => vi.unstubAllGlobals());

it('lets admins add, order and save routing rules using the settings API', async () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({ ok: true }));
  vi.stubGlobal('fetch', fetchMock);
  const panel = render(<ApprovalRoutingPanel initialValue='[{"destination":"dashboard"}]' />);
  fireEvent.click(panel.getByRole('button', { name: 'Add rule' }));
  const newRule = within(panel.getByRole('group', { name: 'Rule 2' }));
  fireEvent.change(newRule.getByLabelText('Agent ID'), { target: { value: 'codex' } });
  fireEvent.change(newRule.getByLabelText('Deployment environment'), { target: { value: 'production' } });
  fireEvent.change(newRule.getByLabelText('Action category'), { target: { value: 'deploy' } });
  fireEvent.change(newRule.getByLabelText('Risk'), { target: { value: 'high' } });
  fireEvent.change(newRule.getByLabelText('Policy ID'), { target: { value: 'pol_release' } });
  fireEvent.change(newRule.getByLabelText('Destination'), { target: { value: 'discord' } });
  fireEvent.click(newRule.getByRole('button', { name: 'Move up' }));
  fireEvent.click(panel.getByRole('button', { name: 'Save routing' }));
  await waitFor(() => expect(panel.getByRole('status').textContent).toBe('Approval routing saved.'));

  const [url, request] = fetchMock.mock.calls[0]!;
  expect(url).toBe('/api/settings');
  expect(request.method).toBe('POST');
  const setting = JSON.parse(String(request.body));
  expect(setting).toMatchObject({ key: 'REMOTE_APPROVAL_ROUTING', category: 'integration' });
  expect(JSON.parse(setting.value)).toEqual([
    { destination: 'discord', agent: 'codex', environment: 'production', category: 'deploy', risk: 'high', policy: 'pol_release' },
    { destination: 'dashboard' },
  ]);
});

it('offers every destination the rules accept', () => {
  const panel = render(<ApprovalRoutingPanel initialValue='[{"destination":"slack"}]' />);
  const select = within(panel.getByRole('group', { name: 'Rule 1' })).getByLabelText<HTMLSelectElement>('Destination');
  expect(select.value).toBe('slack');
  expect([...select.options].map((option) => option.value).sort()).toEqual([...REMOTE_APPROVAL_DESTINATIONS].sort());
});
