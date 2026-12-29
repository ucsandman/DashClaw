import { describe, expect, it } from 'vitest';
import { shapeDiff } from '../../scripts/lib/example-shape.mjs';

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
