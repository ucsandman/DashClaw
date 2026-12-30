/**
 * When is a typed number a record and not a claim about today? Shared by the
 * version check and the count check, so both read a sentence the same way.
 */

/** Words that make a sentence about the present, whatever date it carries. */
export const CURRENT = /\b(?:current|currently|latest|newest|today|as of|up to date|now (?:at|on|is|runs?|ships?))\b/i;

const DATE = /\b20\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/;
// "typed-number-ok: the reason", on the line or alone on the line above it.
const MARKER = /typed-number-ok: ?\w[^\n]{2,}/;

function lineAround(text, index) {
  const from = text.lastIndexOf('\n', index - 1) + 1;
  const to = text.indexOf('\n', index);
  return { from, line: text.slice(from, to < 0 ? text.length : to) };
}

/** Somebody said, with a reason, that the number on this line stays true. */
export function isMarked(text, index) {
  const { from, line } = lineAround(text, index);
  const above = from === 0 ? '' : lineAround(text, from - 1).line;
  return MARKER.test(line) || MARKER.test(above);
}

/** The section a markdown position is in has a date in its heading: a log entry, a test report. */
export function inDatedSection(text, index) {
  const headings = text.slice(0, index).match(/^#{1,6} .*$/gm);
  return headings !== null && DATE.test(headings.at(-1));
}

/** The line names the day of the observation: "3.1.11 (checked 2026-12-29)". */
export function isDatedLine(text, index) {
  const { from, line } = lineAround(text, index);
  if (!DATE.test(line)) return false;
  // The sentence or table cell around the number, without splitting x.y.z.
  const at = index - from;
  const start = Math.max(...[...line.slice(0, at).matchAll(/[.;!?]\s|\|/g)].map((m) => m.index + 1), 0);
  const rest = line.slice(at).search(/[.;!?]\s|\|/);
  return !CURRENT.test(line.slice(start, rest < 0 ? line.length : at + rest));
}
