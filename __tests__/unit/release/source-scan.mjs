/**
 * What a source file loads: the modules it imports, and the files and folders it
 * finds from its own place in the repository.
 *
 * Only a path that the text itself settles is followed. One that depends on an
 * argument or on the environment is left out, so nothing here is a guess.
 */
import { posix } from 'node:path';
import ts from 'typescript';

// A made up place for the repository, deep enough that a path which climbs out of it stays recognisable.
const ROOT = '/scan/a/b/c/d/repo';
const isUrl = (value) => value instanceof URL;
const urlPath = (url) => decodeURIComponent(url.pathname);

/** The module name in `import x from`, `export from`, `import()` and a TypeScript import type. */
function importOf(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node)) return node.argument.literal;
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return node.arguments[0];
  return undefined;
}

/**
 * Scan JavaScript or TypeScript with the TypeScript parser, so code inside a
 * comment, a string or a template is not taken for code.
 *
 * @param {string} file path of the file in the repository
 * @param {string} text
 * @param {{ cwd?: string }} [opts] the folder that process.cwd() is, when that is known
 * @returns {{ imports: string[], paths: string[], strings: string[] }} module names as
 *   written, repository paths, and every plain string
 */
export function scanScript(file, text, { cwd } = {}) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const own = posix.join(ROOT, file);
  const here = cwd === undefined ? undefined : posix.join(ROOT, cwd);
  const constants = new Map(); // name to value, or to null when the name can hold more than one
  const renamed = new Map(); // import { resolve as resolvePath }

  const visit = (node, fn) => {
    if (fn(node) !== false) ts.forEachChild(node, (child) => visit(child, fn));
  };
  visit(source, (node) => {
    if (ts.isImportSpecifier(node) && node.propertyName) renamed.set(node.name.text, node.propertyName.text);
    if (!(ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) || !ts.isIdentifier(node.name)) return;
    const fixed = ts.isVariableDeclaration(node) && (node.parent.flags & ts.NodeFlags.Const) && !constants.has(node.name.text);
    constants.set(node.name.text, fixed ? node.initializer : null);
  });

  const nameOf = (node) => {
    const name = ts.isPropertyAccessExpression(node) ? node.name.text : ts.isIdentifier(node) ? node.text : undefined;
    return renamed.get(name) ?? name;
  };
  /** `require`, `require.resolve`, `import.meta.resolve`, and whatever holds a createRequire(). */
  const isLoader = (node) => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text === 'resolve' && (ts.isMetaProperty(node.expression) || isLoader(node.expression));
    if (ts.isCallExpression(node)) return nameOf(node.expression) === 'createRequire';
    if (!ts.isIdentifier(node)) return false;
    return constants.has(node.text) ? Boolean(constants.get(node.text)) && isLoader(constants.get(node.text)) : node.text === 'require';
  };

  /** The string or URL that an expression always has, or undefined. */
  const evaluate = (node) => {
    if (!node) return undefined;
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return evaluate(node.expression);
    if (ts.isIdentifier(node)) {
      if (constants.has(node.text)) return evaluate(constants.get(node.text));
      return { __filename: own, __dirname: posix.dirname(own) }[node.text];
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (ts.isMetaProperty(node.expression)) return { url: new URL(`file://${own}`), filename: own, dirname: posix.dirname(own) }[node.name.text];
      const url = node.name.text === 'pathname' ? evaluate(node.expression) : undefined;
      return isUrl(url) ? urlPath(url) : undefined;
    }
    if (ts.isTemplateExpression(node)) {
      const parts = node.templateSpans.flatMap((span) => [evaluate(span.expression), span.literal.text]);
      return parts.every((part) => typeof part === 'string') ? node.head.text + parts.join('') : undefined;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const sides = [evaluate(node.left), evaluate(node.right)];
      return sides.every((side) => typeof side === 'string') ? sides.join('') : undefined;
    }
    if (ts.isNewExpression(node) && nameOf(node.expression) === 'URL') {
      const [target, base] = (node.arguments ?? []).map(evaluate);
      if (isUrl(target)) return target;
      return typeof target === 'string' && isUrl(base) ? new URL(target, base) : undefined;
    }
    if (!ts.isCallExpression(node)) return undefined;
    const name = nameOf(node.expression);
    if (name === 'cwd') return here;
    const args = node.arguments.map(evaluate);
    if (name === 'fileURLToPath') return isUrl(args[0]) ? urlPath(args[0]) : undefined;
    if (args.length === 0 || !args.every((arg) => typeof arg === 'string')) return undefined;
    if (name === 'dirname') return posix.dirname(args[0]);
    if (name === 'normalize' || name === 'realpathSync') return args[0];
    if (name === 'join') return posix.join(...args);
    if (name !== 'resolve') return undefined;
    return args[0].startsWith('/') ? posix.resolve(...args) : here && posix.resolve(here, ...args);
  };

  const imports = new Set();
  const paths = new Set();
  const strings = new Set();
  const addPath = (path) => paths.add(posix.relative(ROOT, path) || '.');
  visit(source, (node) => {
    const loaded = importOf(node) ?? (ts.isCallExpression(node) && isLoader(node.expression) ? node.arguments[0] : undefined);
    if (loaded && ts.isStringLiteralLike(loaded)) imports.add(loaded.text);
    if (ts.isStringLiteralLike(node)) strings.add(node.text);
    if (here && ts.isCallExpression(node) && /^(?:read(?:File|dir)|exists|stat|createReadStream)/.test(nameOf(node.expression) ?? '')) {
      const path = evaluate(node.arguments[0]);
      if (typeof path === 'string') addPath(posix.resolve(here, path));
    }
    const value = evaluate(node);
    const path = isUrl(value) ? urlPath(value) : value;
    if (typeof path !== 'string' || !path.startsWith('/scan/')) return true;
    addPath(path);
    return false; // the parts of a path are not paths of their own
  });
  return { imports: [...imports], paths: [...paths], strings: [...strings] };
}

// Python is read with patterns, because a test machine may have no Python. A path
// that is already known is written into the text as «like/this», and each rule
// folds one more step around it until nothing changes.
const known = (path) => `«${posix.normalize(path).replace(/(.)\/$/, '$1')}»`;
const OS_PATH = String.raw`(?:\b(?:os\.)?path\.|(?<![\w.]))`;
const rule = (pattern, fold) => [new RegExp(pattern
  .replaceAll('PATH', '«([^»]*)»')
  .replaceAll('STRING', String.raw`[rbuRBU]?["']([^"'{}\\]*)["']`), 'g'), fold];
const PYTHON_RULES = [
  rule(String.raw`(?:\b(?:pathlib\.)?(?:Pure)?Path|\bstr|\bos\.fspath|${OS_PATH}(?:abspath|realpath|normpath))\(\s*PATH\s*\)`, (_, p) => known(p)),
  rule(String.raw`(?<![\w\])])\(\s*PATH\s*\)`, (_, p) => known(p)),
  rule(String.raw`PATH\s*\.(?:resolve|absolute|as_posix)\(\)`, (_, p) => known(p)),
  rule(String.raw`PATH\s*\.parents\[(\d+)\]`, (_, p, n) => known(posix.join(p, '../'.repeat(Number(n) + 1)))),
  rule(String.raw`PATH\s*\.parent\b`, (_, p) => known(posix.dirname(p))),
  rule(String.raw`${OS_PATH}dirname\(\s*PATH\s*\)`, (_, p) => known(posix.dirname(p))),
  rule(String.raw`PATH\s*/\s*STRING`, (_, p, s) => known(posix.join(p, s))),
  rule(String.raw`PATH\s*\.with_name\(\s*STRING\s*\)`, (_, p, s) => known(posix.join(posix.dirname(p), s))),
  // One argument at a time: join(«a», "b", "c") becomes join(«a/b», "c").
  rule(String.raw`PATH\s*\.joinpath\(\s*STRING\s*(,?)\s*(\)?)`, (_, p, s, more, end) => known(posix.join(p, s)) + (end ? '' : '.joinpath(')),
  rule(String.raw`(${OS_PATH}join\()\s*PATH\s*,\s*STRING\s*(,?)\s*(\)?)`, (_, call, p, s, more, end) => (end ? known(posix.join(p, s)) : `${call}${known(posix.join(p, s))}${more} `)),
];

/** Write the value of a name that is set once, to a known path, wherever the name is used. */
function inlineConstants(code) {
  for (const [, name, path] of code.matchAll(/^\s*(\w+)\s*(?::[^=\n]+)?=\s*«([^»]*)»[ \t]*$/gm)) {
    const set = String.raw`\s*(?::[^=\n]+)?=(?!=)`;
    if (code.match(new RegExp(String.raw`(?<![\w.])${name}\b${set}`, 'g')).length > 1) continue;
    code = code.replace(new RegExp(String.raw`(?<![\w.])${name}\b(?!${set})`, 'g'), known(path));
  }
  return code;
}

const indentOf = (line) => /^[ \t]*/.exec(line)[0].length;
/** Whether the code expects this line to fail, because it is inside `try`, or never runs it, because it is for type checkers. */
function isOptional(lines, at) {
  let indent = indentOf(lines[at]);
  for (let i = at - 1; i >= 0 && indent > 0; i -= 1) {
    if (!lines[i].trim() || indentOf(lines[i]) >= indent) continue;
    if (/^\s*(?:try|if\s+(?:typing\.)?TYPE_CHECKING)\s*:/.test(lines[i])) return true;
    indent = indentOf(lines[i]);
  }
  return false;
}

/**
 * Scan Python.
 *
 * @returns {{ imports: string[], paths: string[] }} the modules that have to be there, also
 *   when only one function imports them, and repository paths
 */
export function scanPython(file, text) {
  // A string is matched before a comment, so a `#` inside a string does not start one.
  let code = text.replace(/("""|''')[\s\S]*?\1|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|#.*/g, (_, triple, string) => string ?? '');
  const lines = code.split('\n');
  const imports = lines.flatMap((line, at) => {
    const [, from, list] = /^\s*(?:from\s+([\w.]+)\s+import\b|import\s+([^;]+))/.exec(line) ?? /\b(?:import_module|__import__)\(\s*["']([\w.]+)["']/.exec(line) ?? [];
    if (!(from || list) || isOptional(lines, at)) return [];
    return from ? [from] : list.split(',').map((name) => name.trim().split(/\s/)[0]);
  });
  const folder = known(posix.dirname(file));
  code = code
    .replace(/(?<![\w.])__file__\b/g, known(file))
    .replace(/\bfiles\(\s*__(?:package|name)__\s*\)/g, folder)
    .replace(/\b(?:get_data|resources\.\w+)\(\s*__(?:package|name)__\s*,/g, `os.path.join(${folder},`);
  for (let before; before !== code;) {
    before = code;
    code = inlineConstants(PYTHON_RULES.reduce((result, [pattern, fold]) => result.replace(pattern, fold), code));
  }
  return { imports: [...new Set(imports)], paths: [...new Set([...code.matchAll(/«([^»]*)»/g)].map((m) => m[1]))] };
}

/** Modules that come with Python: sys.stdlib_module_names of 3.13 without the private ones. */
export const PYTHON_STDLIB = new Set(`__future__ abc argparse array ast asyncio atexit base64 bdb binascii bisect builtins bz2
cProfile calendar cmath cmd code codecs codeop collections colorsys compileall concurrent configparser contextlib contextvars copy
copyreg csv ctypes curses dataclasses datetime dbm decimal difflib dis doctest email encodings ensurepip enum errno faulthandler
fcntl filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib
heapq hmac html http imaplib importlib inspect io ipaddress itertools json keyword linecache locale logging lzma mailbox marshal
math mimetypes mmap modulefinder msvcrt multiprocessing netrc nt ntpath nturl2path numbers opcode operator optparse os pathlib pdb
pickle pickletools pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc queue
quopri random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtplib
socket socketserver sqlite3 ssl stat statistics string stringprep struct subprocess symtable sys sysconfig syslog tabnanny tarfile
tempfile termios textwrap threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle types typing
unicodedata unittest urllib uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xml xmlrpc zipapp zipfile zipimport
zlib zoneinfo`.split(/\s+/));
