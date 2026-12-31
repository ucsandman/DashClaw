import { describe, expect, it } from 'vitest';
import { applyColumns, type TableColumn } from '@/lib/useColumnTable';

interface Row { id: string; n: number | null }
const ROWS: Row[] = [{ id: 'b', n: 2 }, { id: 'agent-10', n: null }, { id: 'agent-2', n: 9 }, { id: 'A', n: 2 }];
const COLUMNS: TableColumn<Row>[] = [
  { key: 'id', label: 'ID', sort: (r) => r.id, filters: [{ key: 'text', label: 'ID', kind: 'text', text: (r) => r.id }] },
  {
    key: 'n', label: 'N', sort: (r) => r.n, filters: [
      { key: 'min', label: 'Min', kind: 'min', value: (r) => r.n ?? 0 },
      { key: 'known', label: 'Known', kind: 'choice', options: [{ value: 'no', label: 'No', test: (r) => r.n === null }] },
    ],
  },
];
const ids = (sort: Parameters<typeof applyColumns>[2], values = {}, columns = COLUMNS) => applyColumns(ROWS, columns, sort, values).map((r) => r.id);

describe('applyColumns', () => {
  it('keeps the order it was given without a sort', () => {
    expect(ids(null)).toEqual(['b', 'agent-10', 'agent-2', 'A']);
  });

  it('sorts names as people do, and numbers by size', () => {
    expect(ids({ key: 'id', dir: 'asc' })).toEqual(['A', 'agent-2', 'agent-10', 'b']);
    expect(ids({ key: 'n', dir: 'desc' })).toEqual(['agent-2', 'b', 'A', 'agent-10']);
  });

  it('leaves a row without a value last in both directions, and ties in their order', () => {
    expect(ids({ key: 'n', dir: 'asc' })).toEqual(['b', 'A', 'agent-2', 'agent-10']);
  });

  it('combines filters', () => {
    expect(ids(null, { text: ' AGENT ', min: '3' })).toEqual(['agent-2']);
    expect(ids(null, { known: 'no' })).toEqual(['agent-10']);
  });

  it('ignores a value that it cannot read, and a column that is off', () => {
    expect(ids(null, { min: 'many', known: 'maybe' })).toHaveLength(4);
    const off = COLUMNS.map((c) => ({ ...c, off: c.key === 'n' }));
    expect(ids({ key: 'n', dir: 'asc' }, { min: '3' }, off)).toEqual(['b', 'agent-10', 'agent-2', 'A']);
  });
});
