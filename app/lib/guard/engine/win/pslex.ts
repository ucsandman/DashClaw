/**
 * Guard engine, Windows readers: PowerShell text scanning.
 *
 * Finds the end of strings, here strings, comments and bracket groups, and
 * splits a source into statements, chains and pipeline stages. No meaning is
 * given to anything here.
 */

/** Index just past the quoted string, here string or comment that starts at `i`, or `i` when none starts there. */
export function skipQuoted(src: string, i: number): number {
  const c = src.charAt(i);
  const n = src.charAt(i + 1);
  if (c === '@' && (n === '"' || n === "'") && /^[ \t]*\r?\n/.test(src.slice(i + 2, i + 40))) {
    const close = src.indexOf('\n' + n + '@', i + 2);
    return close < 0 ? src.length : close + 3;
  }
  if (c === "'" || c === '\u2018' || c === '\u2019') {
    let k = i + 1;
    for (; k < src.length; k++) {
      const d = src.charAt(k);
      if (d === "'" || d === '\u2018' || d === '\u2019') {
        if (src.charAt(k + 1) === "'") k++;
        else return k + 1;
      }
    }
    return src.length;
  }
  if (c === '"' || c === '\u201c' || c === '\u201d') {
    let k = i + 1;
    for (; k < src.length; k++) {
      const d = src.charAt(k);
      if (d === '`') k++;
      else if (d === '$' && src.charAt(k + 1) === '(') k = skipGroup(src, k + 1) - 1;
      else if (d === '"' || d === '\u201c' || d === '\u201d') {
        if (src.charAt(k + 1) === '"') k++;
        else return k + 1;
      }
    }
    return src.length;
  }
  if (c === '<' && n === '#') {
    const close = src.indexOf('#>', i + 2);
    return close < 0 ? src.length : close + 2;
  }
  if (c === '#' && (i === 0 || /[\s;({|]/.test(src.charAt(i - 1)))) {
    const close = src.indexOf('\n', i);
    return close < 0 ? src.length : close;
  }
  return i;
}

/** Index just past the group that opens at `i` (`(`, `{` or `[`). */
export function skipGroup(src: string, i: number): number {
  const open = src.charAt(i);
  const close = open === '(' ? ')' : open === '{' ? '}' : ']';
  let depth = 0;
  for (let k = i; k < src.length; k++) {
    const q = skipQuoted(src, k);
    if (q > k) {
      k = q - 1;
      continue;
    }
    const c = src.charAt(k);
    if (c === '`') {
      k++;
      continue;
    }
    if (c === open || (open !== '[' && (c === '(' || c === '{'))) depth++;
    else if (c === close || (open !== '[' && (c === ')' || c === '}'))) {
      depth--;
      if (depth === 0) return k + 1;
    }
  }
  return src.length;
}

/** Split at separators found outside strings and groups. Longer separators first. Comments are dropped. */
export function splitTop(src: string, seps: string[]): string[] {
  const out: string[] = [];
  let cur = '';
  for (let k = 0; k < src.length; k++) {
    const c = src.charAt(k);
    const q = skipQuoted(src, k);
    if (q > k) {
      if (!(c === '#' || (c === '<' && src.charAt(k + 1) === '#'))) cur += src.slice(k, q);
      k = q - 1;
      continue;
    }
    if (c === '`') {
      if (src.charAt(k + 1) === '\n') {
        cur += ' ';
        k++;
      } else if (src.charAt(k + 1) === '\r' && src.charAt(k + 2) === '\n') {
        cur += ' ';
        k += 2;
      } else {
        cur += c + src.charAt(k + 1);
        k++;
      }
      continue;
    }
    if (c === '(' || c === '{') {
      const end = skipGroup(src, k);
      cur += src.slice(k, end);
      k = end - 1;
      continue;
    }
    const sep = seps.find((s) => src.startsWith(s, k));
    if (sep !== undefined) {
      // `2>&1` is a redirect, `||` is not two pipes
      if (sep === '|' && src.charAt(k + 1) === '|') {
        cur += '||';
        k++;
        continue;
      }
      if (sep === '&&' || sep === '||' || sep !== '&') {
        out.push(cur);
        cur = '';
        k += sep.length - 1;
        continue;
      }
    }
    cur += c;
  }
  out.push(cur);
  return out;
}

/** Statements of a source: split on newlines and `;`, with lines that continue joined back. */
export function statements(src: string): string[] {
  const pieces = splitTop(src.replace(/\r\n?/g, '\n'), [';', '\n']);
  const out: string[] = [];
  for (const p of pieces) {
    const t = p.trim();
    if (!t) continue;
    const prev = out.length > 0 ? out[out.length - 1] ?? '' : '';
    if (prev && (/(\||&&|,|\+|=|-and|-or)\s*$/i.test(prev.slice(-60)) || /^(\||&&|\|\||else\b|elseif\b|catch\b|finally\b|until\b|while\b|\.[A-Za-z]+\()/i.test(t)) && !(/^while\b/i.test(t) && !/^\s*do\b/i.test(prev.slice(0, 60)))) {
      out[out.length - 1] = prev + ' ' + t;
    } else out.push(t);
  }
  return out;
}
