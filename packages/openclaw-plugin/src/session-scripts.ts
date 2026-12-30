/**
 * Which files the agent wrote in this process, so that a script it wrote and
 * then runs can be read. The hook for Claude Code keeps the same list on disk:
 * hooks/dashclaw_agent_intel/written_paths_ledger.py.
 *
 * Only the path and the time are kept. The text is read from disk when the
 * script is about to run, so it is the text that runs.
 */

import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, sep } from 'node:path';
import { followLinks } from './write-paths.js';

const MAX_ENTRIES = 500;
const MAX_PATH = 4096; // no system call opens a longer one
const KEPT_MS = 60 * 60_000;
const MAX_BYTES = 256 * 1024;

/** Path -> when it was written last, the oldest first. */
const writtenAt = new Map<string, number>();

function keyOf(path: string, known?: Map<string, string>): string {
  const real = followLinks(path, known);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/** Remember the absolute paths among the names of a call. */
export function rememberWrites(paths: string[], now = Date.now()): void {
  const files = paths.filter((path) => path.length <= MAX_PATH && isAbsolute(path) && !/[\\/]$/.test(path));
  const known = new Map<string, string>();
  for (const path of files.slice(-MAX_ENTRIES)) {
    // A copy, because a piece of a long text keeps the whole of it in memory.
    const key = Buffer.from(keyOf(path, known), 'utf16le').toString('utf16le');
    writtenAt.delete(key);
    writtenAt.set(key, now);
  }
  for (const [key, at] of writtenAt) {
    if (writtenAt.size <= MAX_ENTRIES && now - at <= KEPT_MS) break;
    writtenAt.delete(key);
  }
}

/** The text of a script this session wrote: see ScriptText in write-paths.ts. */
export function sessionScriptText(path: string, now = Date.now()): string | false | null {
  // Without a known folder only the end of the path can be compared.
  const key = isAbsolute(path) ? keyOf(path) : [...writtenAt.keys()].reverse().find((each) => each.endsWith(sep + path));
  const at = key === undefined ? undefined : writtenAt.get(key);
  if (key === undefined || at === undefined || now - at > KEPT_MS) return null;
  try {
    const file = statSync(key);
    if (!file.isFile() || file.size > MAX_BYTES) return false;
    const text = readFileSync(key, 'utf8');
    return text.includes('\0') ? false : text; // a compiled program is no script
  } catch {
    return false;
  }
}
