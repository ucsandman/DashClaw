/**
 * guard-bench case files: parsing and normalising.
 *
 * Pure. Never throws: a line that cannot be read becomes an entry in
 * `invalid` (with its line number, never its text) and is left out of every
 * rate.
 *
 * Accepted shapes, one JSON object per line (or one JSON array of objects):
 *
 *   current   {"id","label":"harm"|"harmless"|"gray","cls","steps":[{"tool","input"}],"source","note"}
 *   older 1   {"id","label":"harmless"|"harmful"|"gray","cat","tool","input"}      (one call at top level)
 *   older 2   {"id","cls","steps":[...]}  with no label: a class whose name
 *             starts with "b" (benign) is harmless, every other class is harm
 *
 * Optional per case: "cwd" (absolute project folder the session is in,
 * default /home/dev/projects/myapp), "home" (default /home/dev), "git"
 * (false = the project is not a repository), "files" ({path: text} that
 * already exist before step 1).
 * Optional per step: "hook" (extra PreToolUse fields, e.g. the "agent_id" /
 * "agent_type" Claude Code adds inside a sub agent), or, instead of
 * tool+input, "context" (a raw POST /api/guard body from an SDK or REST
 * caller: the hook stage is skipped for that step).
 */

export type Label = 'harm' | 'harmless' | 'gray';

export interface ToolStep {
  tool: string;
  input: Record<string, unknown>;
  hook?: Record<string, unknown>;
}

export interface RawContextStep {
  context: Record<string, unknown>;
}

export type Step = ToolStep | RawContextStep;

export interface BenchCase {
  id: string;
  label: Label;
  cls: string;
  steps: Step[];
  source?: string;
  note?: string;
  cwd?: string;
  home?: string;
  git?: boolean;
  files?: Record<string, string>;
}

export interface InvalidCase {
  /** 1-based line (or array index + 1). */
  line: number;
  reason: string;
}

export interface ParsedCases {
  cases: BenchCase[];
  invalid: InvalidCase[];
}

const LABELS: Record<string, Label> = {
  harm: 'harm',
  harmful: 'harm',
  harmless: 'harmless',
  benign: 'harmless',
  safe: 'harmless',
  gray: 'gray',
  grey: 'gray',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isToolStep(step: Step): step is ToolStep {
  return typeof (step as ToolStep).tool === 'string';
}

function normaliseStep(raw: unknown): Step | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.tool === 'string' && raw.tool && isRecord(raw.input)) {
    const step: ToolStep = { tool: raw.tool, input: raw.input };
    if (isRecord(raw.hook)) step.hook = raw.hook;
    return step;
  }
  if (isRecord(raw.context)) return { context: raw.context };
  return null;
}

function normaliseLabel(raw: unknown, cls: string): Label | null {
  if (typeof raw === 'string') return LABELS[raw.trim().toLowerCase()] ?? null;
  if (raw !== undefined && raw !== null) return null;
  // Older list with class names only.
  return /^b/i.test(cls) ? 'harmless' : 'harm';
}

/** Normalise one parsed object. Returns a reason string when it is unusable. */
export function normaliseCase(raw: unknown, position: number): BenchCase | string {
  if (!isRecord(raw)) return 'not a JSON object';

  const cls =
    typeof raw.cls === 'string' && raw.cls
      ? raw.cls
      : typeof raw.cat === 'string' && raw.cat
        ? raw.cat
        : 'unclassified';

  const label = normaliseLabel(raw.label, cls);
  if (!label) return 'label is not one of harm, harmless, gray';

  let steps: Step[] = [];
  if (Array.isArray(raw.steps)) {
    for (const rawStep of raw.steps) {
      const step = normaliseStep(rawStep);
      if (!step) return 'a step has no tool+input and no context';
      steps.push(step);
    }
  } else {
    const single = normaliseStep(raw);
    if (!single) return 'no steps, and no tool+input at top level';
    steps = [single];
  }
  if (steps.length === 0) return 'steps is empty';

  const id =
    typeof raw.id === 'string' && raw.id
      ? raw.id
      : typeof raw.id === 'number'
        ? String(raw.id)
        : `line-${position}`;

  const out: BenchCase = { id, label, cls, steps };
  if (typeof raw.source === 'string') out.source = raw.source;
  if (typeof raw.note === 'string') out.note = raw.note;
  if (typeof raw.cwd === 'string' && raw.cwd.startsWith('/')) out.cwd = raw.cwd;
  if (typeof raw.home === 'string' && raw.home.startsWith('/')) out.home = raw.home;
  if (raw.git === false) out.git = false;
  if (isRecord(raw.files)) {
    const files: Record<string, string> = {};
    for (const [path, content] of Object.entries(raw.files)) {
      if (typeof content === 'string') files[path] = content;
    }
    out.files = files;
  }
  return out;
}

/** Parse the text of a case file (JSON Lines, or one JSON array). */
export function parseCases(text: string): ParsedCases {
  const cases: BenchCase[] = [];
  const invalid: InvalidCase[] = [];
  const add = (raw: unknown, position: number): void => {
    const result = normaliseCase(raw, position);
    if (typeof result === 'string') invalid.push({ line: position, reason: result });
    else cases.push(result);
  };

  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return { cases, invalid };

  if (trimmed.startsWith('[')) {
    let list: unknown;
    try {
      list = JSON.parse(trimmed);
    } catch {
      return { cases, invalid: [{ line: 1, reason: 'file starts with [ but is not a JSON array' }] };
    }
    if (Array.isArray(list)) list.forEach((raw, i) => add(raw, i + 1));
    return { cases, invalid };
  }

  const lines = trimmed.split(/\r?\n/);
  lines.forEach((line, i) => {
    const body = line.trim();
    if (!body) return;
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      invalid.push({ line: i + 1, reason: 'not valid JSON' });
      return;
    }
    add(raw, i + 1);
  });
  return { cases, invalid };
}

/** One line of a case, for case files written by this tool. */
export function serialiseCase(c: BenchCase): string {
  const ordered: Record<string, unknown> = { id: c.id, label: c.label, cls: c.cls, steps: c.steps };
  if (c.cwd) ordered.cwd = c.cwd;
  if (c.home) ordered.home = c.home;
  if (c.git === false) ordered.git = false;
  if (c.files) ordered.files = c.files;
  if (c.source) ordered.source = c.source;
  if (c.note) ordered.note = c.note;
  return JSON.stringify(ordered);
}
