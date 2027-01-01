import { expect, it, vi } from 'vitest';
import { approvedRunIsOver, findRequestForAsk } from '../../app/lib/guard/ask-key';

type Row = Record<string, unknown>;
const open: Row = { action_id: 'act_1', execution_protocol: null, status: 'running', outcome_status: 'pending', approved_by: 'usr_1' };
const claimed = { ...open, execution_claimed_at: '2027-01-01T00:00:00Z' };
const fits = (row: Row) => !approvedRunIsOver(row);
const none = async () => null;

it('knows when the run of an approved record is over', () => {
  expect(approvedRunIsOver(open)).toBe(false);
  expect(approvedRunIsOver(claimed)).toBe(true);
  expect(approvedRunIsOver({ ...open, approval_grant_used_at: '2027-01-01T00:00:00Z' })).toBe(true);
  expect(approvedRunIsOver({ ...open, status: 'completed', outcome_status: 'completed' })).toBe(true);
  expect(approvedRunIsOver({ ...open, status: 'unknown', outcome_status: 'lost_confirmation' })).toBe(true);
  // A request that waits, or that was denied, keeps its answer.
  expect(approvedRunIsOver({ ...open, approved_by: null, status: 'pending_approval' })).toBe(false);
  expect(approvedRunIsOver({ ...open, approved_by: null, status: 'failed' })).toBe(false);
});

it('keeps the key while the request fits, or when there is none', async () => {
  expect(await findRequestForAsk('k', open, none, fits)).toEqual({ key: 'k', existing: open });
  expect(await findRequestForAsk('k', null, none, fits)).toEqual({ key: 'k', existing: null });
});

it('keeps the key of a client that claims its own execution', async () => {
  const row = { ...claimed, execution_protocol: 1 };
  expect(await findRequestForAsk('k', row, none, fits)).toEqual({ key: 'k', existing: row });
});

it('moves on once the run is over, and a retry finds the same next request', async () => {
  const rows = new Map<string, Row>();
  const lookup = vi.fn(async (key: string) => rows.get(key) ?? null);
  const first = await findRequestForAsk<Row>('k', claimed, lookup, fits);
  expect(first.existing).toBeNull();
  expect(first.key).toMatch(/^[0-9a-f]{64}$/);
  const second = { ...open, action_id: 'act_2' };
  rows.set(first.key!, second);
  expect(await findRequestForAsk<Row>('k', claimed, lookup, fits)).toEqual({ key: first.key, existing: second });
  rows.set(first.key!, { ...claimed, action_id: 'act_2' });
  const third = await findRequestForAsk<Row>('k', claimed, lookup, fits);
  expect(third.existing).toBeNull();
  expect(third.key).not.toBe(first.key);
});

it('gives up the key instead of following a very long chain', async () => {
  expect(await findRequestForAsk('k', claimed, async () => claimed, fits)).toEqual({ key: undefined, existing: null });
});
