// Glob matching for `repo_boundary` (repo-boundary.ts), with a hard limit on
// how long it can take.
//
// Patterns come from commands an agent wrote (`rm data/*.db`) as well as from
// rules, and the guard runs on one thread for every organisation. A regular
// expression built from such a pattern can take minutes on a few dozen
// characters. This matcher keeps the set of places it can be in the pattern and
// moves all of them one character at a time, so the work is at most pattern
// length times text length, whatever the pattern looks like.

const SLASH = 47;

/** One evaluation may take this many steps; past it the caller holds the call. */
const WORK_LIMIT = 12_000_000;
let left = WORK_LIMIT;
export const startWork = (): void => { left = WORK_LIMIT; };
export const outOfWork = (): boolean => left <= 0;
/** Count work done outside the matcher; false once the limit is reached. */
export function spend(steps: number): boolean {
  left -= steps;
  return left > 0;
}

/** More wildcards, or a longer pattern, than any real path needs. validate.js mirrors the first number. */
export const MAX_WILDCARDS = 12;
const MAX_PATTERN = 512;
const MAX_TEXT = 4096;

type Step =
  | { is: 'char'; code: number }
  | { is: 'one' }                       // `?`: one character, not a slash
  | { is: 'many'; cross: boolean }      // `*`; `cross` when it runs through folders
  | { is: 'dirs' }                      // `**/`: any number of whole folders
  | { is: 'set'; codes: Array<[number, number]>; not: boolean; none: boolean; more: boolean }; // `[0-9]`, `[0-9]+`

export interface Glob {
  /** No wildcard at all. */
  literal: boolean;
  /** Too complex to be a real path: it counts as matching everything. */
  wide: boolean;
  /** `is` when the whole text matches, `inside` when a leading folder of it does. */
  match(text: string): 'is' | 'inside' | null;
}

export interface GlobOptions {
  /** `*` runs through folders, as in `find -path` and in branch patterns. */
  cross?: boolean;
  /** `[0-9]` and `[0-9]+` are character sets, as in CI tag filters. */
  sets?: boolean;
}

function readSet(p: string, at: number): { step: Step; next: number } | null {
  const close = p.indexOf(']', at + 2);
  const body = close > 0 && close - at <= 40 ? p.slice(at + 1, close) : '';
  if (!/^[\^!]?[\w-]+$/.test(body)) return null;
  const not = /^[\^!]/.test(body);
  const inner = not ? body.slice(1) : body;
  const codes: Array<[number, number]> = [];
  for (let i = 0; i < inner.length; i += 1) {
    const from = inner.charCodeAt(i);
    if (inner[i + 1] === '-' && i + 2 < inner.length) { codes.push([from, inner.charCodeAt(i + 2)]); i += 2; } else codes.push([from, from]);
  }
  const after = p[close + 1];
  const counted = after === '+' || after === '*' || after === '?';
  return { step: { is: 'set', codes, not, none: after === '*' || after === '?', more: after === '+' || after === '*' }, next: close + (counted ? 2 : 1) };
}

function compile(pattern: string, options: GlobOptions): { steps: Step[]; wildcards: number } {
  const p = pattern.toLowerCase();
  const steps: Step[] = [];
  let wildcards = 0;
  for (let i = 0; i < p.length;) {
    const ch = p[i]!;
    if (ch === '*') {
      let end = i;
      while (p[end] === '*') end += 1;
      const deep = end - i > 1;
      wildcards += 1;
      if (deep && !options.cross && p[end] === '/' && (i === 0 || p[i - 1] === '/')) {
        steps.push({ is: 'dirs' });
        i = end + 1;
        // `**/**/x` is `**/x`.
        while (p.startsWith('**/', i)) i += 3;
      } else {
        steps.push({ is: 'many', cross: deep || options.cross === true });
        i = end;
      }
      continue;
    }
    const set = ch === '[' && options.sets ? readSet(p, i) : null;
    if (set) { steps.push(set.step); wildcards += 1; i = set.next; continue; }
    if (ch === '?') { steps.push({ is: 'one' }); wildcards += 1; } else steps.push({ is: 'char', code: ch.charCodeAt(0) });
    i += 1;
  }
  return { steps, wildcards };
}

const inSet = (step: Extract<Step, { is: 'set' }>, code: number) => step.codes.some(([a, b]) => code >= a && code <= b) !== step.not;

/** A place that can be left without reading a character, or only once a folder has ended. */
const OPEN = 2;
const MID = 1;

function run(steps: Step[], text: string): 'is' | 'inside' | null {
  const n = steps.length;
  let now = new Uint8Array(n + 1);
  let next = new Uint8Array(n + 1);
  const settle = (state: Uint8Array) => {
    for (let i = 0; i < n; i += 1) {
      if (state[i] !== OPEN || state[i + 1] === OPEN) continue;
      const step = steps[i]!;
      if (step.is === 'many' || step.is === 'dirs' || (step.is === 'set' && step.none)) state[i + 1] = OPEN;
    }
  };
  now[0] = OPEN;
  settle(now);
  let inside = false;
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code === SLASH && at > 0 && now[n]) inside = true;
    next.fill(0);
    let alive = false;
    for (let i = 0; i < n; i += 1) {
      const place = now[i];
      if (!place) continue;
      const step = steps[i]!;
      if (step.is === 'char') { if (step.code === code) { next[i + 1] = OPEN; alive = true; } }
      else if (step.is === 'one') { if (code !== SLASH) { next[i + 1] = OPEN; alive = true; } }
      else if (step.is === 'many') { if (step.cross || code !== SLASH) { next[i] = OPEN; alive = true; } }
      else if (step.is === 'dirs') { next[i] = code === SLASH ? OPEN : Math.max(next[i]!, MID); alive = true; }
      else if (inSet(step, code)) { next[i + 1] = OPEN; if (step.more) next[i] = OPEN; alive = true; }
    }
    settle(next);
    [now, next] = [next, now];
    if (!alive) return inside ? 'inside' : null;
  }
  return now[n] ? 'is' : inside ? 'inside' : null;
}

export function compileGlob(pattern: string, options: GlobOptions = {}): Glob {
  const { steps, wildcards } = pattern.length > MAX_PATTERN ? { steps: [], wildcards: Infinity } : compile(pattern, options);
  const wide = wildcards > MAX_WILDCARDS;
  const literal = wildcards === 0;
  const plain = pattern.toLowerCase();
  return {
    literal,
    wide,
    match(text) {
      if (wide) return 'is';
      if (literal) {
        spend(1);
        if (text.length < plain.length || !text.toLowerCase().startsWith(plain)) return null;
        return text.length === plain.length ? 'is' : text.charCodeAt(plain.length) === SLASH ? 'inside' : null;
      }
      // Nothing real is this long, and there is no telling what it reaches.
      if (text.length > MAX_TEXT || !spend((steps.length + 1) * (text.length + 1))) return 'is';
      return run(steps, text.toLowerCase());
    },
  };
}
