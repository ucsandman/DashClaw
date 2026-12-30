import { stripUnstorableChars } from './pg-text.js';

/**
 * JSON going into, and coming out of, a jsonb column.
 *
 * Bind the text and cast it `::text::jsonb`, never `::jsonb` alone or no cast:
 * postgres.js JSON-encodes a parameter the server reports as jsonb, so text
 * that is already JSON would be stored as one quoted JSON string. Neon sends
 * the text as is, and the double cast means the same thing there.
 */

/** The JSON text to bind, or null for SQL NULL. jsonb rejects NUL and lone surrogates, so they are dropped. */
export function toJsonbText(value: unknown): string | null {
  return value == null ? null : JSON.stringify(stripUnstorableChars(value));
}

/**
 * Decode a jsonb value that releases up to 5.42.0 may have encoded twice on
 * postgres.js. Only text that holds an object or an array is decoded. Anything
 * else, a plain text included, is returned as it is.
 */
export function decodeStoredJson(stored: unknown): unknown {
  if (typeof stored !== 'string') return stored;
  try {
    const parsed: unknown = JSON.parse(stored);
    return parsed && typeof parsed === 'object' ? parsed : stored;
  } catch {
    return stored;
  }
}

/** `decodeStoredJson` for the named columns of a row. Other columns are untouched. */
export function decodeJsonColumns<T extends object>(row: T, columns: ReadonlyArray<keyof T & string>): T {
  const encoded = columns.filter((column) => typeof row[column] === 'string');
  if (encoded.length === 0) return row;
  return { ...row, ...Object.fromEntries(encoded.map((column) => [column, decodeStoredJson(row[column])])) };
}
