import { describe, expect, it } from 'vitest';
import { exampleDiff, shapeDiff } from '../../scripts/lib/example-shape.mjs';

describe('shapeDiff', () => {
  it('accepts other values, nulls and empty lists', () => {
    expect(shapeDiff({ a: 1, b: null, c: [], d: { e: 'x' } }, { a: 2, b: 'y', c: [{ f: 1 }], d: { e: 'z' } })).toEqual([]);
  });

  it('names a key that only one side has, at any depth', () => {
    expect(shapeDiff({ a: { old: 1 } }, { a: { fresh: 1 } })).toEqual([
      'a.old is in the guide and not on the server',
      'a.fresh is on the server and not in the guide',
    ]);
    expect(shapeDiff({ rows: [{ id: 1, gone: 1 }] }, { rows: [{ id: 2 }] })).toEqual(['rows[].gone is in the guide and not on the server']);
  });

  it('names a changed type', () => {
    expect(shapeDiff({ n: '5' }, { n: 5 })).toEqual(['n is a string in the guide and a number on the server']);
    expect(shapeDiff({ n: {} }, { n: [] })).toEqual(['n is a object in the guide and a list on the server']);
    expect(shapeDiff('plain text', { error: 'x' })).toEqual(['response is a string in the guide and a object on the server']);
  });

  it('names another decision or status, except in a list of rows and in the health of the server', () => {
    expect(shapeDiff({ decision: 'allowed', action: { status: 'running' } }, { decision: 'allow', action: { status: 'completed' } })).toEqual([
      'decision is allowed in the guide and allow on the server',
      'action.status is running in the guide and completed on the server',
    ]);
    expect(shapeDiff({ status: 'healthy', actions: [{ outcome_status: 'pending' }] }, { status: 'degraded', actions: [{ outcome_status: 'completed' }] })).toEqual([]);
  });

  it('counts an optional key once for the whole list', () => {
    expect(shapeDiff([{ id: 1 }, { id: 2, note: 'x' }], [{ id: 3, note: 'y' }, { id: 4 }])).toEqual([]);
  });

  it('compares typed items with items of the same type only', () => {
    const captured = [{ type: 'stale', assumption_id: 'a' }];
    expect(shapeDiff(captured, [{ type: 'spike', action_id: 'b' }])).toEqual([]);
    expect(shapeDiff(captured, [{ type: 'spike', action_id: 'b' }, { type: 'stale', id: 'a' }])).toEqual([
      '[stale].assumption_id is in the guide and not on the server',
      '[stale].id is on the server and not in the guide',
    ]);
  });
});

describe('exampleDiff', () => {
  const example = {
    id: 'guard', method: 'POST', path: '/api/guard', status: '201', keyKind: 'agent', capturedAt: '2026-11-25',
    command: 'curl.exe -X POST "http://127.0.0.1:3001/api/guard" -d \'{"agent_id":"guide-capture-agent","action_id":"act_<UUID>"}\'',
    request: '{"agent_id":"guide-capture-agent","action_id":"act_<UUID>"}',
    response: '{"decision":"allow","risk_score":55}',
  };

  it('accepts another server, agent, id, day and value', () => {
    const real = 'act_11111111-2222-3333-4444-555555555555';
    const fresh = {
      ...example,
      capturedAt: '2026-12-29',
      command: `curl.exe -X POST "http://localhost:3000/api/guard" -d '{"agent_id":"guide-check-1798","action_id":"${real}"}'`,
      request: `{"agent_id":"guide-check-1798","action_id":"${real}"}`,
      response: '{"decision":"allow","risk_score":60}',
    };
    expect(exampleDiff(example, fresh)).toEqual([]);
    expect(exampleDiff({ id: 'a', tool: 't', request: { a: 1 }, response: '{}' }, { id: 'a', tool: 't', request: { a: 1 }, response: '{}' })).toEqual([]);
  });

  it.each([
    ['status', '200'],
    ['method', 'PUT'],
    ['path', '/api/actions'],
    ['command', 'curl.exe "http://127.0.0.1:3001/api/guard"'],
    ['request', '{"agent":"guide-capture-agent"}'],
    ['code', 'client.guard()'],
    ['tool', 'dashclaw_guard'],
  ])('names a %s that differs', (key, value) => {
    expect(exampleDiff({ ...example, [key]: value }, example)).toEqual([`the ${key} in the guide is not the one that was sent or received`]);
  });

  it('still compares the shape of the answer', () => {
    expect(exampleDiff({ ...example, response: '{"verdict":"allow","risk_score":55}' }, example)).toHaveLength(2);
  });
});
