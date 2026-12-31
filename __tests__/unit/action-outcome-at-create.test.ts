import { describe, expect, it, vi } from 'vitest';
import { ACTION_TERMINAL_STATES, effectiveOutcome, outcomeAtCreate, visibleOutcome } from '../../app/lib/action-lifecycle';
import { confidenceLabel } from '../../app/lib/confidence-calibration';
import {
  createActionRecord, createBlockedActionRecord, getActionOutcome, getActionWithRelations, listActions,
} from '../../app/lib/repositories/actions.repository';
import { actionInsertValuesByColumn } from './helpers/action-insert-values.js';

vi.mock('../../app/lib/repositories/usage.repository', () => ({ incrementUsageRollup: vi.fn() }));

/** Tagged SQL mock: records each statement and answers from `respond`. */
function makeSql(respond: (text: string) => unknown[] = () => [{ action_id: 'act_1' }]) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const sql = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    calls.push({ text, values });
    return Promise.resolve(respond(text));
  });
  return { sql: sql as never, calls };
}

async function insertedRow(actionStatus: string, data: Record<string, unknown> = {}) {
  const { sql, calls } = makeSql();
  await createActionRecord(sql, {
    orgId: 'org_1',
    action_id: 'act_1',
    data: { agent_id: 'agent_a', action_type: 'research', declared_goal: 'read the docs', ...data },
    actionStatus,
    signature: null,
    verified: false,
    timestamp_start: '2026-07-04T00:00:00.000Z',
  });
  return actionInsertValuesByColumn(calls[0]);
}

describe('a record created in a final state', () => {
  it.each(['completed', 'failed'])('%s carries its outcome, with a time', async (status) => {
    const row = await insertedRow(status);
    expect(row.outcome_status).toBe(status);
    expect(row.outcome_at).toBe(true); // binds the flag of CASE WHEN ? THEN NOW() END
  });

  it.each(['running', 'pending', 'pending_approval', 'cancelled'])('%s keeps a pending outcome and no end', async (status) => {
    const row = await insertedRow(status);
    expect(row.outcome_status).toBe('pending');
    expect(row.outcome_at).toBe(false);
    expect(row.timestamp_end).toBeNull();
  });

  it('a blocked action never ran, so it has no execution outcome', async () => {
    const { sql, calls } = makeSql();
    await createBlockedActionRecord(sql, {
      orgId: 'org_1', action_id: 'act_1', data: { agent_id: 'agent_a', action_type: 'deploy' },
      guardDecision: { reason: 'nope' }, signature: null, verified: false, timestamp_start: '2026-07-04T00:00:00.000Z',
    });
    expect(actionInsertValuesByColumn(calls[0]).outcome_status).toBe('pending');
  });

  it('ends when it is logged if the client gave no start, and never gets a made up duration', async () => {
    const before = Date.now();
    const row = await insertedRow('completed');
    expect(Date.parse(row.timestamp_end as string)).toBeGreaterThanOrEqual(before);
    expect(row.duration_ms).toBeNull();
  });

  it('leaves the end empty when the client gave a start but no end', async () => {
    const row = await insertedRow('completed', { timestamp_start: '2026-07-01T00:00:00.000Z' });
    expect(row.timestamp_end).toBeNull();
    expect(row.duration_ms).toBeNull();
  });

  it('keeps the end and duration the client gave', async () => {
    const row = await insertedRow('completed', { timestamp_end: '2026-07-04T00:00:09.000Z', duration_ms: 9000 });
    expect(row.timestamp_end).toBe('2026-07-04T00:00:09.000Z');
    expect(row.duration_ms).toBe(9000);
  });
});

describe('outcome rules', () => {
  it('stamps only completed and failed at create', () => {
    expect(outcomeAtCreate('completed')).toBe('completed');
    expect(outcomeAtCreate('failed')).toBe('failed');
    expect(outcomeAtCreate('cancelled')).toBe('pending');
  });

  it('reads an older completed row as completed and changes nothing else', () => {
    expect(effectiveOutcome('completed', 'pending')).toBe('completed');
    expect(effectiveOutcome('completed', 'partial')).toBe('partial');
    expect(effectiveOutcome('failed', 'pending')).toBe('pending');
    expect(effectiveOutcome('running', 'pending')).toBe('pending');
  });

  it('never shows pending beside a final status', () => {
    for (const status of ACTION_TERMINAL_STATES) expect(visibleOutcome(status, 'pending'), status).not.toBe('pending');
    expect(visibleOutcome('completed', 'pending')).toBe('completed');
    expect(visibleOutcome('blocked', 'pending')).toBeNull();
    expect(visibleOutcome('running', 'pending')).toBe('pending');
    expect(visibleOutcome('unknown', 'lost_confirmation')).toBe('lost_confirmation');
    expect(visibleOutcome('completed', undefined)).toBeNull();
  });
});

describe('reading rows stored before the fix', () => {
  const stored = { action_id: 'act_old', status: 'completed', outcome_status: 'pending', outcome_at: null };

  it('GET outcome reports completed with no time and no elapsed time', async () => {
    const { sql } = makeSql(() => [{ ...stored, outcome_summary: null, outcome_error: null, outcome_progress: null, elapsed_ms: 86_400_000 }]);
    expect(await getActionOutcome(sql, 'org_1', 'act_old')).toMatchObject({ status: 'completed', outcome_at: null, elapsed_ms: null });
  });

  it('the list and the detail read agree', async () => {
    const list = makeSql((text) => (text.includes('ORDER BY timestamp_start') ? [stored] : [{ total: '1' }]));
    expect((await listActions(list.sql, 'org_1')).actions[0]?.outcome_status).toBe('completed');
    const detail = makeSql((text) => (text.includes('SELECT * FROM action_records') ? [stored] : []));
    expect((await getActionWithRelations(detail.sql, 'org_1', 'act_old'))?.action.outcome_status).toBe('completed');
  });
});

describe('confidenceLabel', () => {
  it.each([[50, 'Not stated'], ['50', 'Not stated'], [null, 'Not stated'], [undefined, 'Not stated'], [0, '0%'], [80, '80%'], [100, '100%']])(
    '%s shows %s', (value, label) => expect(confidenceLabel(value)).toBe(label),
  );
});
