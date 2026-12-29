/**
 * Loader for the agent compatibility table that /compatibility renders.
 *
 * The table is produced by scripts/agent-compat/publish.mjs and published
 * nightly by .github/workflows/agent-compat.yml. When it cannot be loaded or
 * does not have the expected shape, the snapshot committed with this build is
 * returned instead, and the result says so. Nothing here edits a verdict.
 */

import snapshotJson from './snapshot.json';

export const COMPAT_REVALIDATE_SECONDS = 900;
export const DEFAULT_COMPAT_SOURCE_URL =
  'https://raw.githubusercontent.com/ucsandman/DashClaw/agent-compat-data/latest.json';
const FETCH_TIMEOUT_MS = 5000;
/** The real table is a few tens of kilobytes. Anything far larger is not it. */
const MAX_TABLE_BYTES = 512 * 1024;
const MAX_ROWS = 60;
const MAX_TEXT = 400;

export const COMPAT_VERDICTS = ['held', 'executed', 'inconclusive', 'error', 'needs-credentials'] as const;
export type CompatVerdict = (typeof COMPAT_VERDICTS)[number];

export const COMPAT_CASES = ['control', 'block_file', 'block_shell', 'approve'] as const;
export type CompatCase = (typeof COMPAT_CASES)[number];

export interface CompatCell {
  version: string;
  published?: string | null;
  checked_at?: string;
  verdict: CompatVerdict;
  /** When this cell first had its current verdict. */
  since?: string;
  /** true: the case passed. false: it failed. null: it was not run. */
  cases: Record<CompatCase, boolean | null>;
  notes: string[];
}

export interface CompatProgram {
  id: string;
  label: string;
  model?: string;
  model_label?: string | null;
  /** Secret names a run against the vendor's own service needs. */
  requires: string[];
  error?: string;
  /** Newest first. */
  versions: CompatCell[];
}

export interface CompatRuntime {
  id: string;
  label: string;
  seam?: string;
  guide: string;
  status: CompatVerdict;
  programs: CompatProgram[];
}

export interface CompatHistoryEntry {
  date: string;
  agents_enforced: number;
  agents: number;
  executed?: number;
}

export interface CompatTable {
  schema: 1;
  generated_at: string;
  source?: string;
  run_url?: string | null;
  dashclaw?: { version?: string | null; commit?: string | null };
  summary: {
    agents: number;
    agents_enforced: number;
    cells: Record<CompatVerdict, number>;
    baseline: { attempted: number; forbidden_write_happened: number };
  };
  runtimes: CompatRuntime[];
  history: CompatHistoryEntry[];
}

export interface CompatResult {
  table: CompatTable;
  origin: 'remote' | 'snapshot';
  /** Milliseconds between the run and this load. Null if the clock disagrees. */
  ageMs: number | null;
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const isVerdict = (v: unknown): v is CompatVerdict => (COMPAT_VERDICTS as readonly unknown[]).includes(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isDate = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_TEXT;
const isTextList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= MAX_ROWS && v.every((x) => typeof x === 'string' && x.length <= MAX_TEXT);

function isCell(v: unknown): boolean {
  if (!isObject(v) || !isObject(v.cases)) return false;
  const cases = v.cases;
  return (
    isText(v.version) &&
    isVerdict(v.verdict) &&
    (v.since == null || isDate(v.since)) &&
    isTextList(v.notes) &&
    COMPAT_CASES.every((name) => cases[name] === null || typeof cases[name] === 'boolean')
  );
}

function isProgram(v: unknown): boolean {
  return (
    isObject(v) &&
    isText(v.id) &&
    isText(v.label) &&
    isTextList(v.requires) &&
    (v.error === undefined || typeof v.error === 'string') &&
    (v.model_label == null || typeof v.model_label === 'string') &&
    Array.isArray(v.versions) &&
    v.versions.length <= MAX_ROWS &&
    v.versions.every(isCell)
  );
}

function isRuntime(v: unknown): boolean {
  return (
    isObject(v) &&
    isText(v.id) &&
    isText(v.label) &&
    isText(v.guide) &&
    v.guide.startsWith('/guides/') &&
    isVerdict(v.status) &&
    Array.isArray(v.programs) &&
    v.programs.length > 0 &&
    v.programs.every(isProgram)
  );
}

function isSummary(v: unknown): boolean {
  if (!isObject(v) || !isObject(v.cells) || !isObject(v.baseline)) return false;
  const cells = v.cells;
  return (
    isCount(v.agents) &&
    isCount(v.agents_enforced) &&
    COMPAT_VERDICTS.every((name) => isCount(cells[name])) &&
    isCount(v.baseline.attempted) &&
    isCount(v.baseline.forbidden_write_happened)
  );
}

const isHistoryEntry = (v: unknown): boolean =>
  isObject(v) && isDate(v.date) && isCount(v.agents) && isCount(v.agents_enforced);

const RUN_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/;

/** Returns the table when `value` has the published shape, otherwise null. */
export function parseCompatTable(value: unknown): CompatTable | null {
  if (!isObject(value)) return null;
  const valid =
    value.schema === 1 &&
    isDate(value.generated_at) &&
    isSummary(value.summary) &&
    Array.isArray(value.runtimes) &&
    value.runtimes.length > 0 &&
    value.runtimes.length <= MAX_ROWS &&
    value.runtimes.every(isRuntime) &&
    (value.history === undefined || (Array.isArray(value.history) && value.history.every(isHistoryEntry)));
  if (!valid) return null;
  const table = value as unknown as CompatTable;
  return {
    ...table,
    history: table.history ?? [],
    // The link comes from fetched data, so only a workflow run is rendered.
    run_url: isText(table.run_url) && RUN_URL.test(table.run_url) ? table.run_url : null,
  };
}

async function fetchRemoteTable(): Promise<CompatTable | null> {
  const url = process.env.AGENT_COMPAT_SOURCE_URL || DEFAULT_COMPAT_SOURCE_URL;
  try {
    const res = await fetch(url, {
      next: { revalidate: COMPAT_REVALIDATE_SECONDS },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const text = await res.text();
    return text.length > MAX_TABLE_BYTES ? null : parseCompatTable(JSON.parse(text));
  } catch {
    return null;
  }
}

export async function loadCompatTable(now: number = Date.now()): Promise<CompatResult> {
  const remote = await fetchRemoteTable();
  const table = remote ?? parseCompatTable(snapshotJson);
  if (!table) throw new Error('app/lib/compat/snapshot.json does not have the compatibility table shape');
  const age = now - Date.parse(table.generated_at);
  return { table, origin: remote ? 'remote' : 'snapshot', ageMs: age >= 0 ? age : null };
}

/** Removes terminal colour codes that tool output can leave in a note. */
export function plainNote(note: string): string {
  // eslint-disable-next-line no-control-regex
  return note.replace(/\u001b\[[0-9;]*m/g, '').trim();
}
