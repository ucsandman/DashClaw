'use client';

import { useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, SlidersHorizontal } from 'lucide-react';
import type { ColumnTable, TableColumn } from '../lib/useColumnTable';

const FIELD =
  'w-full min-w-0 rounded-md border bg-surface-tertiary px-1.5 py-1 text-xs font-normal normal-case tracking-normal text-secondary placeholder:text-tertiary focus:border-brand focus:outline-none disabled:opacity-40';

interface Props<T> {
  column: TableColumn<T>;
  table: ColumnTable<T>;
}

/** The name of a column. A click sorts by it, a second click turns the order around. */
export function ColumnSort<T>({ column, table }: Props<T>) {
  const dir = table.sort?.key === column.key ? table.sort.dir : null;
  const Icon = dir === 'asc' ? ArrowUp : dir === 'desc' ? ArrowDown : ArrowUpDown;
  return (
    <button
      type="button"
      disabled={column.off}
      onClick={() => table.sortBy(column.key)}
      aria-label={`Sort by ${column.label}${dir ? `, now ${dir === 'asc' ? 'ascending' : 'descending'}` : ''}`}
      className={`group/sort inline-flex max-w-full items-center gap-1 text-left font-semibold uppercase transition-colors hover:text-white disabled:pointer-events-none ${dir ? 'text-white' : ''}`}
    >
      <span className="truncate">{column.label}</span>
      <Icon size={11} aria-hidden="true" className={`shrink-0 ${dir ? 'text-brand' : 'opacity-40 group-hover/sort:opacity-100'}`} />
    </button>
  );
}

/** The filters of a column, side by side. */
export function ColumnFilters<T>({ column, table }: Props<T>) {
  return (
    <div className="flex min-w-0 gap-1.5">
      {column.filters.map((filter) => {
        const value = table.values[filter.key] ?? '';
        const shared = {
          'aria-label': filter.label,
          title: filter.label,
          value,
          disabled: column.off,
          className: `${FIELD} ${value ? 'border-brand/50 text-white' : 'border-border'}`,
        };
        if (filter.kind === 'choice') {
          return (
            <select key={filter.key} {...shared} onChange={(e) => table.setFilter(filter.key, e.target.value)}>
              <option value="">Any</option>
              {filter.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          );
        }
        return (
          <input
            key={filter.key}
            {...shared}
            type={filter.kind === 'min' ? 'number' : 'text'}
            min={filter.kind === 'min' ? 0 : undefined}
            placeholder={filter.kind === 'min' ? 'Min' : 'Contains'}
            onChange={(e) => table.setFilter(filter.key, e.target.value)}
          />
        );
      })}
    </div>
  );
}

/** The same controls for a narrow screen, where a list has no column heads. */
export function ColumnPanel<T>({ table, className = '' }: { table: ColumnTable<T>; className?: string }) {
  const [open, setOpen] = useState(false);
  const usable = table.columns.filter((c) => !c.off);
  const sorted = usable.find((c) => c.key === table.sort?.key);
  const button = 'inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-tertiary px-2.5 py-1.5 text-xs text-secondary';
  return (
    <div className={className}>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Sort by"
          value={sorted?.key ?? ''}
          onChange={(e) => table.sortBy(e.target.value)}
          className="rounded-lg border border-border bg-surface-tertiary px-2.5 py-1.5 text-xs text-secondary"
        >
          {!sorted && <option value="">Sort by</option>}
          {usable.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
        </select>
        {sorted && (
          <button type="button" onClick={() => table.sortBy(sorted.key)} aria-label="Turn the order around" className={button}>
            {table.sort?.dir === 'desc' ? <ArrowDown size={13} /> : <ArrowUp size={13} />}
          </button>
        )}
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={button}>
          <SlidersHorizontal size={13} /> Filters
        </button>
      </div>
      {open && (
        <div className="mt-3 grid grid-cols-2 gap-3 rounded-xl border border-border bg-surface-secondary p-4 sm:grid-cols-3">
          {usable.map((c) => (
            <div key={c.key} className={c.filters.length > 1 ? 'col-span-2' : ''}>
              <div className="mb-1 text-xs text-tertiary">{c.label}</div>
              <ColumnFilters column={c} table={table} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
