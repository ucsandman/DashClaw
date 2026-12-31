/**
 * Readers for __tests__/unit/constant-parity.test.js. Each one pulls a constant
 * out of a real source file without running that file, so a Python table and a
 * TypeScript table can be compared member by member.
 *
 * Every reader throws when it finds nothing. An empty result means the source
 * moved and the reader is blind, which must never pass as "equal".
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const readText = (file) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');

class Regex {
  constructor(source, flags = '') {
    // Python and JavaScript spell these parts differently for the same pattern.
    this.source = source.replaceAll('(?:', '(').replaceAll('\\/', '/').replace(/\\(["'])/g, '$1');
    this.ignoreCase = flags.includes('i');
  }
}

/** Offset just past `anchor`, which must match exactly once. */
function anchorEnd(file, code, anchor) {
  const hits = [...code.matchAll(new RegExp(anchor.source, 'gm'))];
  if (hits.length !== 1) throw new Error(`${file}: expected one match for ${anchor}, found ${hits.length}`);
  return hits[0].index + hits[0][0].length;
}

// JavaScript and TypeScript, through the TypeScript parser.

const NAMED = [ts.isVariableDeclaration, ts.isTypeAliasDeclaration, ts.isFunctionDeclaration, ts.isPropertyAssignment, ts.isPropertySignature];

function jsNodes(source, test) {
  const found = [];
  const visit = (node) => {
    if (test(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The value of a literal expression. A Map stands for an object, an array for any list. */
function jsValue(node) {
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) return jsValue(node.expression);
  if (ts.isLiteralTypeNode(node)) return jsValue(node.literal);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return jsValue(node.left) * jsValue(node.right);
  if (ts.isRegularExpressionLiteral(node)) {
    const end = node.text.lastIndexOf('/');
    return new Regex(node.text.slice(1, end), node.text.slice(end + 1));
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(jsValue);
  if (ts.isUnionTypeNode(node)) return node.types.map(jsValue);
  if (ts.isObjectLiteralExpression(node)) {
    return new Map(node.properties.map((p) => [p.name.text, p.initializer ? jsValue(p.initializer) : p.name.text]));
  }
  if (ts.isNewExpression(node) && ['Set', 'Map'].includes(node.expression.getText())) {
    const items = jsValue(node.arguments[0]);
    return node.expression.getText() === 'Map' ? new Map(items) : items;
  }
  if (ts.isNewExpression(node) && node.expression.getText() === 'RegExp') return new Regex(jsValue(node.arguments[0]), jsValue(node.arguments[1]));
  if (ts.isTaggedTemplateExpression(node) && node.tag.getText() === 'String.raw') return node.template.rawText ?? node.template.getText().slice(1, -1);
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'join') {
    return jsValue(node.expression.expression).join(jsValue(node.arguments[0]));
  }
  return node.getText();
}

/** `where` is a declared name, or a RegExp that ends right before the literal. */
function jsNode(file, where) {
  const code = readText(file);
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const start = where instanceof RegExp ? anchorEnd(file, code, where) : -1;
  const found = where instanceof RegExp
    ? jsNodes(source, (n) => n.getStart() === start && !ts.isPropertyAccessExpression(n) && !ts.isCallExpression(n)).slice(-1)
    : jsNodes(source, (n) => NAMED.some((is) => is(n)) && n.name.text === where);
  if (found.length !== 1) throw new Error(`${file}: expected one declaration of ${where}, found ${found.length}`);
  return found[0];
}

export function js(file, where, view = members) {
  return { file, read: () => {
    const node = jsNode(file, where);
    return view(jsValue(node.initializer ?? node.type ?? node));
  } };
}

/** What a named replacer writes in the plain case: the first text it returns. */
function replacerText(file, name) {
  const [first] = jsNodes(jsNode(file, name), (n) => ts.isReturnStatement(n) && n.expression && ts.isTemplateExpression(n.expression));
  if (!first) throw new Error(`${file}: ${name} returns no readable replacement`);
  return first.expression.getText().slice(1, -1);
}

/**
 * Every `.replace(regex, replacement)` inside a function, in the order it runs.
 * Where the function chooses with `flag ? a : b`, `when` says which one is read.
 */
export function jsReplacements(file, name, when = false) {
  const chosen = (node) => (ts.isConditionalExpression(node) ? node[when ? 'whenTrue' : 'whenFalse'] : node);
  return { file, read: () => {
    const calls = jsNodes(jsNode(file, name), (n) => ts.isCallExpression(n) && n.expression.name?.text === 'replace');
    return calls.sort((a, b) => a.end - b.end).map((call, i) => {
      const to = chosen(call.arguments[1]);
      const template = ts.isArrowFunction(to) ? to.body.getText().slice(1, -1) : ts.isIdentifier(to) && replacerText(file, to.text);
      const written = template ? template.replace('${key}', '$1') : jsValue(to);
      const from = chosen(call.arguments[0]);
      const regex = jsValue(ts.isIdentifier(from) ? jsNode(file, from.text).initializer : from);
      if (!(regex instanceof Regex)) throw new Error(`${file}: ${name} replaces ${from.getText()}, which is not a readable regex`);
      return scrubStep(i, regex, written);
    });
  } };
}

// Python literals. Enough of the grammar for a constant table, and a throw for anything else.

const PY_TOKEN = /\s+|#[^\n]*|(?<str>[rR]?(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'))|(?<num>\d[\d_]*)|(?<name>[A-Za-z_][\w.]*)|(?<op>[()[\]{}:,*])/y;

function pyTokens(file, code, start) {
  const tokens = [];
  let depth = 0;
  PY_TOKEN.lastIndex = start;
  for (;;) {
    const from = PY_TOKEN.lastIndex;
    const hit = PY_TOKEN.exec(code);
    if (!hit) {
      if (depth > 0) throw new Error(`${file}: cannot read the Python literal near ${JSON.stringify(code.slice(from, from + 40))}`);
      return tokens;
    }
    const [kind, value] = Object.entries(hit.groups).find(([, v]) => v !== undefined) ?? [];
    if (depth === 0 && tokens.length > 0 && hit[0].includes('\n')) return tokens;
    if (!kind) continue;
    if ('([{'.includes(value)) depth += 1;
    if (')]}'.includes(value)) depth -= 1;
    if (depth < 0 || (depth === 0 && value === ':')) return tokens;
    tokens.push({ kind, value });
  }
}

const PY_ESCAPES = { n: '\n', t: '\t' };
function pyString(raw) {
  const isRaw = /^r/i.test(raw);
  const body = raw.slice(isRaw ? 2 : 1, -1);
  return isRaw ? body : body.replace(/\\(.)/g, (_all, c) => PY_ESCAPES[c] ?? c);
}

function pyValue(tokens) {
  const next = () => tokens.shift() ?? {};
  const peek = (value) => tokens[0]?.value === value;
  const list = (close, item) => {
    const items = [];
    let commas = 0;
    while (!peek(close)) {
      items.push(item());
      if (peek(',')) { next(); commas += 1; }
    }
    next();
    return { items, commas };
  };
  const atom = () => {
    const { kind, value } = next();
    if (kind === 'str') {
      let whole = pyString(value);
      while (tokens[0]?.kind === 'str') whole += pyString(next().value);
      return whole;
    }
    if (kind === 'num') return Number(value.replaceAll('_', ''));
    if (value === '[') return list(']', expression).items;
    if (value === '(') {
      const { items, commas } = list(')', expression);
      return commas === 0 && items.length === 1 ? items[0] : items;
    }
    if (value === '{') {
      let isDict = false;
      const { items } = list('}', () => {
        const key = expression();
        if (!peek(':')) return key;
        next();
        isDict = true;
        return [key, expression()];
      });
      return isDict ? new Map(items) : items;
    }
    if (kind === 'name' && peek('(')) {
      next();
      const { items } = list(')', expression);
      if (value === 're.compile') return new Regex(items[0], items[1] === 're.IGNORECASE' ? 'i' : '');
      if (['frozenset', 'set', 'tuple'].includes(value)) return items[0];
    }
    if (kind === 'name') return value;
    throw new Error(`cannot read a Python literal at ${JSON.stringify(value)}`);
  };
  const expression = () => {
    let value = atom();
    while (peek('*')) { next(); value *= atom(); }
    return value;
  };
  return expression();
}

/** `where` is a module constant, or a RegExp that ends right before the literal. */
export function py(file, where, view = members) {
  return { file, read: () => {
    const code = readText(file);
    const anchor = where instanceof RegExp ? where : new RegExp(`^ *${where}(?:: [^=\\n]+)? = `);
    return view(pyValue(pyTokens(file, code, anchorEnd(file, code, anchor))));
  } };
}

/** What `pattern` captures in any text file, for SQL, JSX and other embedded text. */
export function text(file, pattern, view = ([group]) => group.split('|')) {
  return { file, read: () => [...readText(file).matchAll(new RegExp(pattern.source, 'gs'))].flatMap(([, ...groups]) => view(groups)) };
}
/** A view for text(): the words in single quotes, escaped or not. */
export const quotedWords = ([group]) => [...group.matchAll(/\\?'([^'\\]+)\\?'/g)].map((hit) => hit[1]);

/** The names of the files in a directory. */
export const filesIn = (dir, pattern) => ({ file: `${dir}/`, read: () => fs.readdirSync(path.join(process.cwd(), dir)).filter((name) => pattern.test(name)) });

/** The union of several sides, for a table that is split up on one side only. */
export const together = (...sides) => ({ file: [...new Set(sides.map((side) => side.file))].join(' with '), read: () => sides.flatMap((side) => side.read()) });

// Views turn a value into the list of members that gets compared.

/** Keys of an object, items of a list, or the one value of a scalar. */
export function members(value) {
  if (value instanceof Map) return [...value.keys()];
  if (value instanceof Regex) return [value.source];
  return [value].flat().map((v) => (Array.isArray(v) ? v.join(' ') : String(v)));
}
export const entries = (value) => [...value].map(([key, v]) => `${key}: ${v}`);
export const values = (value) => [...value.values()].flat().map(String);
export const field = (name) => (value) => value.map((item) => item.get(name));
export const ordered = (value) => members(value).map((member, i) => `${i + 1}. ${member}`);
export const at = (key, view = members) => (value) => {
  const found = value.get(key);
  if (found === undefined) throw new Error(`no ${key} in the table`);
  return view(found);
};
export const only = (pattern, view = members) => (value) => view(value).filter((member) => pattern.test(member));

const scrubStep = (i, regex, to) => `${i + 1}. /${regex.source}/${regex.ignoreCase ? 'i' : ''} becomes ${to}`;
/** Python's list of (regex, replacement) pairs, in the shape jsReplacements returns. */
export const scrubSteps = (value) => value.map(([regex, to], i) => scrubStep(i, regex, to));
export const lastScrubStep = (n) => (regex) => [scrubStep(n - 1, regex, '$1=[REDACTED]')];

/**
 * Every phrase a regex accepts, so two spellings of one word list compare equal:
 * `top-?up` and `top-up|topup` both give topup and top-up. A part that matches
 * open text becomes `…`. Anchors, word boundaries and lookarounds are dropped.
 */
export function phrases(regex) {
  const source = regex.source;
  let i = 0;
  const cross = (left, right) => left.flatMap((a) => right.map((b) => a + b));
  const quantified = (atom) => {
    const mark = /^(?:[*+?]|\{[\d,]+\})/.exec(source.slice(i))?.[0];
    if (!mark) return atom;
    i += mark.length;
    if (mark === '?') return ['', ...atom];
    if (atom[0] === ' ') return mark === '*' ? [''] : [' '];
    return ['…'];
  };
  const characterClass = () => {
    const end = source.indexOf(']', i + 1);
    const body = source.slice(i, end);
    i = end + 1;
    return /^[^\\^]+$/.test(body) && !/\w-\w/.test(body) ? [...body] : ['…'];
  };
  const escape = () => {
    const c = source[i];
    i += 1;
    if (c === 'b') return [''];
    if (c === 's') return [' '];
    return /[dwSDW]/.test(c) ? ['…'] : [c];
  };
  const group = () => {
    const look = /^\?<?[!=]/.exec(source.slice(i));
    if (look) i += look[0].length;
    const inner = alternatives();
    i += 1;
    return look ? [''] : inner;
  };
  const atom = () => {
    const c = source[i];
    i += 1;
    if (c === '(') return group();
    if (c === '[') return characterClass();
    if (c === '\\') return escape();
    if (c === '^' || c === '$') return [''];
    return c === '.' ? ['…'] : [c];
  };
  const alternatives = () => {
    const all = [];
    let current = [''];
    while (i < source.length && source[i] !== ')') {
      if (source[i] === '|') { i += 1; all.push(...current); current = ['']; } else current = cross(current, quantified(atom()));
    }
    return [...all, ...current];
  };
  return [...new Set(alternatives().map((s) => s.replace(/…+/g, '…').trim()))];
}

/** The phrases of the innermost group that contains `word`, ignoring the rest of the regex. */
export const phrasesAround = (word) => ({ source }) => {
  const hit = source.indexOf(word);
  if (hit < 0) throw new Error(`no ${word} in /${source}/`);
  let start = hit;
  for (let depth = 0; start > 0; start -= 1) {
    const c = source[start - 1];
    if (c === ')') depth += 1;
    if (c === '(' && depth === 0) break;
    if (c === '(') depth -= 1;
  }
  let end = hit;
  for (let depth = 0; end < source.length; end += 1) {
    if (source[end] === '(') depth += 1;
    if (source[end] === ')' && depth === 0) break;
    if (source[end] === ')') depth -= 1;
  }
  return phrases({ source: source.slice(start, end) });
};
