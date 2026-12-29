/**
 * Guard engine: the tool registry.
 *
 * Merges the reader maps for cloud, data and dev command line tools and
 * dispatches by tool name. Readers receive argv as plain strings with the
 * tool name at index 0, plus the command as written.
 *
 * Pure and synchronous. Never throws: a reader that throws is treated as
 * "could not read" and reported as such by the caller.
 */
import type { CliReader, Effect } from './types';
import { cloudReaders } from './cli/cloud';
import { dataReaders } from './cli/data';
import { devReaders } from './cli/dev';
import { netReaders } from './cli/net';

const SOURCES: Array<Record<string, CliReader>> = [dataReaders, cloudReaders, devReaders];

/** Everyday tools. Asked only when no other family knows the name. */
const FALLBACK: Record<string, CliReader> = netReaders;

/** Which family a tool belongs to, for callers that treat database clients specially. */
export function readerFamily(tool: string): 'data' | 'cloud' | 'dev' | null {
  const key = tool.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(dataReaders, key)) return 'data';
  if (Object.prototype.hasOwnProperty.call(cloudReaders, key)) return 'cloud';
  if (Object.prototype.hasOwnProperty.call(devReaders, key)) return 'dev';
  return null;
}

/** The reader for a tool name ("git", "psql", "aws"), or null when nobody claims it. */
export function lookupReader(tool: string): CliReader | null {
  if (!tool) return null;
  const key = tool.toLowerCase();
  const found: CliReader[] = [];
  for (const map of SOURCES) {
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      const r = map[key];
      if (typeof r === 'function') found.push(r);
    }
  }
  if (found.length === 0) return Object.prototype.hasOwnProperty.call(FALLBACK, key) ? FALLBACK[key] ?? null : null;
  if (found.length === 1 && found[0]) return found[0];
  // More than one family claims the name: ask each and keep everything they say.
  return (argv: string[], raw: string): Effect[] | null => {
    let out: Effect[] | null = null;
    for (const r of found) {
      const got = safeRead(r, argv, raw);
      if (got) out = out ? out.concat(got) : got;
    }
    return out;
  };
}

/** Call a reader without letting it throw. `undefined` means it threw. */
export function safeRead(reader: CliReader, argv: string[], raw: string): Effect[] | null | undefined {
  try {
    const r = reader(argv, raw);
    if (r === null) return null;
    return Array.isArray(r) ? r.filter((e) => e && typeof e.kind === 'string' && typeof e.harm === 'string') : null;
  } catch {
    return undefined;
  }
}

/** Every tool name that has a reader. */
export function knownTools(): string[] {
  const names = new Set<string>();
  for (const map of SOURCES) for (const k of Object.keys(map)) names.add(k);
  for (const k of Object.keys(FALLBACK)) names.add(k);
  return Array.from(names).sort();
}
