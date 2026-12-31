/**
 * Text from an agent, made safe to put in a Discord message. Every sender uses
 * this one file: an agent writes the goal, its own name and the names inside a
 * sentence, and unescaped `[Approve](https://…)` becomes a link while
 * `||rm -rf ~||` hides behind a spoiler bar.
 */

/** Put this on every message: nothing in the text may notify anyone, whatever it says. */
export const NO_MENTIONS: { parse: never[] } = { parse: [] };

/**
 * One character as Discord must be given it to show it as itself. `#`, `-`, `+`
 * and `>` mean something only at the start of a line, and so does the dot of `1.`.
 */
function escapeAt(text: string, i: number, ch: string): string {
  if ('\\*_~`|[]()<>'.includes(ch)) return `\\${ch}`;
  if ('#-+.'.includes(ch)) {
    const line = text.slice(text.lastIndexOf('\n', i - 1) + 1, i);
    if (ch === '.' ? /^\s*\d+$/.test(line) : /^\s*$/.test(line)) return `\\${ch}`;
  }
  return ch;
}

/**
 * Escaped text of at most `max` characters. A cut is marked, in characters of
 * the original, so leave room for the marker (about 30) under Discord's limit.
 */
export function discordText(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : String(value ?? '');
  let out = '';
  let i = 0;
  for (const ch of text) {
    const next = escapeAt(text, i, ch);
    if (out.length + next.length > max) return `${out}… (+${text.length - i} more chars)`;
    out += next;
    i += ch.length;
  }
  return out;
}
