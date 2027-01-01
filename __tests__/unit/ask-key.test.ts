import { expect, it, vi } from 'vitest';
import { findRequestForAsk } from '../../app/lib/guard/ask-key';

const claimed = (action_id: string, extra = {}) => ({ action_id, execution_protocol: null, execution_claimed_at: '2027-01-01T00:00:00Z', ...extra });

it('keeps the key while the request is open, or when there is none', async () => {
  const open = { action_id: 'act_1', execution_protocol: null, execution_claimed_at: null };
  expect(await findRequestForAsk('k', async () => open)).toEqual({ key: 'k', existing: open });
  expect(await findRequestForAsk('k', async () => null)).toEqual({ key: 'k', existing: null });
});

it('keeps the key of a client that claims its own execution', async () => {
  const row = claimed('act_1', { execution_protocol: 1 });
  expect(await findRequestForAsk('k', async () => row)).toEqual({ key: 'k', existing: row });
});

it('moves on once the run was claimed, and a retry finds the same next request', async () => {
  const rows = new Map<string, Record<string, unknown>>([['k', claimed('act_1')]]);
  const lookup = vi.fn(async (key: string) => rows.get(key) ?? null);
  const first = await findRequestForAsk('k', lookup);
  expect(first.existing).toBeNull();
  expect(first.key).toMatch(/^[0-9a-f]{64}$/);
  const second = { action_id: 'act_2', execution_protocol: null, execution_claimed_at: null };
  rows.set(first.key!, second);
  expect(await findRequestForAsk('k', lookup)).toEqual({ key: first.key, existing: second });
  rows.set(first.key!, claimed('act_2'));
  const third = await findRequestForAsk('k', lookup);
  expect(third.existing).toBeNull();
  expect(third.key).not.toBe(first.key);
});

it('gives up the key instead of following a very long chain', async () => {
  expect(await findRequestForAsk('k', async (key) => claimed(key))).toEqual({ key: undefined, existing: null });
});
