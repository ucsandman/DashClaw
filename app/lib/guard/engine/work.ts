/**
 * Guard engine: how much was read, and what was left out.
 *
 * One act may cost only so much reading. Steps are counted (characters and
 * commands handed to a reader), the clock is never asked, so the same act
 * always gets the same answer. When the allowance is used up every reader
 * stops at its next `spend`, and the entry point reports the act as unread.
 *
 * `miss()` is called wherever a reader leaves something out: a list cut at its
 * cap, a text cut at its limit, a tool nobody knows. One miss and the result
 * says `understood: false`.
 *
 * Synchronous. The state belongs to the act being read and is reset by the
 * outermost entry point.
 */

/** About 100 ms of reading on an ordinary machine. A long script (8 KB) needs a fifth of it. */
export const MAX_WORK = 600_000;

export class OutOfWork extends Error {}
/** Made once: a stack trace for each reader that has to stop would cost more than the reading. */
const STOP_READING = new OutOfWork('out of work');

interface Work {
  nest: number;
  steps: number;
  over: boolean;
  missed: boolean;
}

const now: Work = { nest: 0, steps: 0, over: false, missed: false };

/** Take `n` steps off the allowance. Throws when it is used up, and keeps throwing until the act ends. */
export function spend(n: number): void {
  if (now.nest === 0) return;
  now.steps += n > 0 ? n : 1;
  if (now.steps > MAX_WORK) {
    now.over = true;
    now.missed = true;
    throw STOP_READING;
  }
}

/** Something in this act was not read. */
export function miss(): void {
  now.missed = true;
}

/** The first `n` items. Leaving some out is a miss. */
export function firstOf<T>(list: T[], n: number): T[] {
  if (list.length <= n) return list;
  now.missed = true;
  return list.slice(0, n);
}

/** The first `n` characters. Leaving some out is a miss. */
export function cutTo(text: string, n: number): string {
  if (text.length <= n) return text;
  now.missed = true;
  return text.slice(0, n);
}

/** Whether the allowance ran out, whether something was missed, the steps used, and whether another entry point asked. */
export function workState(): { over: boolean; missed: boolean; steps: number; nested: boolean } {
  return { over: now.over, missed: now.missed, steps: now.steps, nested: now.nest > 1 };
}

/** Run one entry point. Entry points call each other: only the outermost one starts the count. */
export function metered<T>(run: () => T): T {
  if (now.nest === 0) {
    now.steps = 0;
    now.over = false;
    now.missed = false;
  }
  now.nest++;
  try {
    return run();
  } finally {
    now.nest--;
  }
}

/**
 * Where the first statement of an SQL text starts, past blanks and comments.
 * A loop, not a pattern: `(\/\*...\*\/\s*)*` takes exponential time on `/*\/` repeated.
 */
export function pastSqlComments(text: string): string {
  let i = 0;
  const n = text.length;
  for (;;) {
    while (i < n && /\s/.test(text.charAt(i))) i++;
    if (text.startsWith('--', i)) {
      const end = text.indexOf('\n', i);
      if (end < 0) return '';
      i = end + 1;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return '';
      i = end + 2;
    } else return text.slice(i);
  }
}

/** One more round of a loop with a cap. Reaching the cap leaves something unread, so it counts as a miss. */
export function more(round: number, cap: number): boolean {
  if (round < cap) return true;
  miss();
  return false;
}
