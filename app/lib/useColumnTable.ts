import { useCallback, useEffect, useMemo, useState } from 'react';

// Sorting and filtering for a table where every column has its own controls
// (see ColumnControls). The state also lives in the address, so that opening a
// row and going back keeps the view, and a link to a view opens that view.

interface FilterBase {
  /** Names the filter in the address. Unique in its table. */
  key: string;
  label: string;
}

export type ColumnFilter<T> =
  | (FilterBase & { kind: 'text'; text: (row: T) => string })
  | (FilterBase & { kind: 'min'; value: (row: T) => number })
  | (FilterBase & { kind: 'choice'; options: { value: string; label: string; test: (row: T) => boolean }[] });

export interface TableColumn<T> {
  key: string;
  label: string;
  /** What the column sorts by. A row without a value stays last in both directions. */
  sort: (row: T) => string | number | null;
  /** The direction of the first click. */
  first?: 'asc' | 'desc';
  filters: ColumnFilter<T>[];
  /** True while the column's values are not there: it neither sorts nor filters. */
  off?: boolean;
}

export interface TableSort {
  key: string;
  dir: 'asc' | 'desc';
}

const order = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

function passes<T>(row: T, filter: ColumnFilter<T>, raw: string): boolean {
  if (filter.kind === 'text') return filter.text(row).toLowerCase().includes(raw.trim().toLowerCase());
  if (filter.kind === 'min') {
    const min = Number(raw);
    return !Number.isFinite(min) || filter.value(row) >= min;
  }
  // A value that is no option, such as one from an old link, filters nothing.
  return filter.options.find((o) => o.value === raw)?.test(row) ?? true;
}

/** The rows that pass every filter, in order. Rows that compare equal keep the order they came in. */
export function applyColumns<T>(rows: T[], columns: TableColumn<T>[], sort: TableSort | null, values: Record<string, string>): T[] {
  const usable = columns.filter((c) => !c.off);
  const active = usable.flatMap((c) => c.filters).filter((f) => values[f.key]?.trim());
  const kept = rows.filter((row) => active.every((f) => passes(row, f, values[f.key]!)));
  const column = sort && usable.find((c) => c.key === sort.key);
  if (!column) return kept;
  const turn = sort.dir === 'desc' ? -1 : 1;
  return kept
    .map((row) => ({ row, value: column.sort(row) }))
    .sort((a, b) => {
      if (a.value === null || b.value === null) return Number(a.value === null) - Number(b.value === null);
      const by = typeof a.value === 'number' && typeof b.value === 'number'
        ? a.value - b.value
        : order.compare(String(a.value), String(b.value));
      return by * turn;
    })
    .map(({ row }) => row);
}

export interface ColumnTable<T> {
  columns: TableColumn<T>[];
  rows: T[];
  sort: TableSort | null;
  /** Sorts by a column, or turns the direction around when it is the sorted one. */
  sortBy: (key: string) => void;
  values: Record<string, string>;
  setFilter: (key: string, value: string) => void;
  /** Replaces every filter at once. */
  setFilters: (values: Record<string, string>) => void;
  /** True when a filter narrows the rows. */
  filtered: boolean;
}

/** `columns` must keep its identity between renders (a constant or a useMemo). */
export function useColumnTable<T>(rows: T[], columns: TableColumn<T>[], initialSort: TableSort | null = null): ColumnTable<T> {
  const [sort, setSort] = useState<TableSort | null>(initialSort);
  const [values, setValues] = useState<Record<string, string>>({});
  const [restored, setRestored] = useState(false);

  // Read the address after mount, so that the server and the first client
  // render agree. The names come from the columns, so nothing else is adopted.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const found: Record<string, string> = {};
    for (const { key } of columns.flatMap((c) => c.filters)) {
      const value = params.get(key);
      if (value) found[key] = value;
    }
    if (Object.keys(found).length > 0) setValues(found);
    const by = params.get('sort') ?? '';
    const key = by.replace(/^-/, '');
    if (columns.some((c) => c.key === key)) setSort({ key, dir: by.startsWith('-') ? 'desc' : 'asc' });
    setRestored(true);
    // Once, on mount: from then on the page writes the address.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sortKey = sort?.key;
  const sortDir = sort?.dir;
  const startSort = initialSort && `${initialSort.key} ${initialSort.dir}`;
  useEffect(() => {
    if (!restored) return;
    const url = new URL(window.location.href);
    for (const { key } of columns.flatMap((c) => c.filters)) {
      if (values[key]) url.searchParams.set(key, values[key]);
      else url.searchParams.delete(key);
    }
    if (sortKey && `${sortKey} ${sortDir}` !== startSort) url.searchParams.set('sort', `${sortDir === 'desc' ? '-' : ''}${sortKey}`);
    else url.searchParams.delete('sort');
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
  }, [restored, columns, values, sortKey, sortDir, startSort]);

  const sortBy = useCallback((key: string) => {
    setSort((prev) => (prev?.key === key
      ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: columns.find((c) => c.key === key)?.first ?? 'asc' }));
  }, [columns]);
  const setFilter = useCallback((key: string, value: string) => setValues((prev) => ({ ...prev, [key]: value })), []);

  const result = useMemo(() => applyColumns(rows, columns, sort, values), [rows, columns, sort, values]);
  return {
    columns,
    rows: result,
    sort,
    sortBy,
    values,
    setFilter,
    setFilters: setValues,
    filtered: columns.some((c) => !c.off && c.filters.some((f) => values[f.key]?.trim())),
  };
}
