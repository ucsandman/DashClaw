import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import { isProductDoc, listFiles } from '../../scripts/lib/product-files.mjs';
import * as esm from '../../sdk/dashclaw.js';

/**
 * The types that ship with the Node SDK, and the documents that show how to
 * call it, describe code that they do not run. The examples of the Python SDK
 * are checked in sdk-python/tests/test_documented_calls.py.
 */
const cjs = createRequire(import.meta.url)('../../sdk/index.cjs');
const read = (path) => readFileSync(path, 'utf8');
const lineAt = (text, index) => text.slice(0, index).split('\n').length;

// It describes the API of the removed v1 SDK and of routes that are gone with it.
const REMOVED = ['.claude/skills/dashclaw-agent/compliance-drift-evals/SKILL.md'];
const docs = listFiles(process.cwd()).filter((file) => isProductDoc(file) && !REMOVED.includes(file));

/** The code of a document that uses the SDK, and each signature in the reference, written as a call. */
const snippets = docs.flatMap((file) => {
  const text = read(file);
  const blocks = [...text.matchAll(/^[ \t]*```(?:[cm]?[jt]sx?|javascript|typescript)\b.*\n([\s\S]*?)^[ \t]*```/gm)]
    .filter(([, code]) => /['"]dashclaw|\b(?:claw|dc)\./.test(code))
    .map((m) => ({ file, line: lineAt(text, m.index) + 1, code: m[1] }));
  const signatures = file !== 'sdk/README.md' ? [] : [...text.matchAll(/^- `(\w+\(.*?\))`/gm)]
    .map((m) => ({ file, line: lineAt(text, m.index), code: `claw.${m[1].replace(/\?(?=\s*[,)}])| = (?:\{\}|[\w']+)/g, '')}` }));
  return [...blocks, ...signatures];
});

const dir = mkdtempSync(join(tmpdir(), 'dashclaw-sdk-types-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const write = (name, text) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
// A context may hold any key, so that a client can send a field that is newer than
// its types. A document names only fields that the types know.
const open = 'interface GuardContext extends JsonObject';
const types = write('dashclaw.d.ts', read('sdk/dashclaw.d.ts').replace(open, 'interface GuardContext'));
const globals = write('globals.d.ts', "declare const claw: import('dashclaw').DashClaw;\ndeclare const dc: typeof claw;\n");
const files = snippets.map(({ code }, i) => write(`${i}.ts`, `${code}\nexport {};\n`));
const program = ts.createProgram([types, globals, ...files], {
  noEmit: true,
  skipLibCheck: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ['lib.es2022.d.ts'],
  types: ['node'],
  typeRoots: [resolve('node_modules/@types')],
  paths: { dashclaw: [types] },
});
const checker = program.getTypeChecker();

describe('the types of the Node SDK', () => {
  it('give the names that import gives, and require gives the same', () => {
    const entry = checker.getSymbolAtLocation(program.getSourceFile(types));
    const typed = checker.getExportsOfModule(entry).filter((s) => s.flags & ts.SymbolFlags.Value).map((s) => s.name);
    expect(typed.sort()).toEqual(Object.keys(esm).sort());
    expect(Object.keys(cjs).sort()).toEqual(Object.keys(esm).sort());
  });

  it('have every public method of the client, with its parameters and options', () => {
    /** Each public method, and for each parameter its options, or null when the code does not take it apart. */
    const methods = (source, optionsOf) => {
      const client = source.statements.find((s) => ts.isClassDeclaration(s) && s.name.text === 'DashClaw');
      return Object.fromEntries(client.members.filter((m) => m.parameters && !m.name?.text.startsWith('_')).map((m) => {
        const name = m.name?.text ?? 'constructor';
        return [name, m.parameters.map((p, i) => optionsOf(p, name, i)?.sort() ?? null)];
      }));
    };
    const code = methods(ts.createSourceFile('dashclaw.js', read('sdk/dashclaw.js'), ts.ScriptTarget.Latest, true),
      (p) => (ts.isObjectBindingPattern(p.name) ? p.name.elements.map((e) => (e.propertyName ?? e.name).text) : null));
    const typed = methods(program.getSourceFile(types),
      (p, name, i) => (code[name]?.[i] ? checker.getTypeAtLocation(p).getProperties().map((s) => s.name) : null));
    expect(Object.keys(code).length).toBeGreaterThan(1);
    expect(typed, 'correct sdk/dashclaw.d.ts').toEqual(code);
  });
});

describe('the documents and pages that show the SDK', () => {
  // The demo shows records of made up agents, not code to copy.
  const pages = listFiles(process.cwd()).filter((file) => /^app\/.*\.[jt]sx?$/.test(file) && !file.startsWith('app/lib/demo/'));

  it('name only methods and imports that one of the SDKs has', () => {
    const python = [...read('sdk-python/dashclaw/client.py').matchAll(/^ {4}def (\w+)/gm)].map((m) => m[1]);
    const methods = new Set([...python, ...Object.getOwnPropertyNames(esm.DashClaw.prototype)]);
    const names = new Set([...read('sdk-python/dashclaw/__init__.py').matchAll(/^ {4}"(\w+)"/gm)].map((m) => m[1]).concat(Object.keys(esm)));
    const unknown = [...docs, ...pages].flatMap((file) => {
      const text = read(file);
      const called = [...text.matchAll(/\b(?:claw|dc)\.(\w+)\(/g)].filter((m) => !methods.has(m[1]));
      const imported = [...text.matchAll(/\bfrom dashclaw import (\w+(?:, *\w+)*)|\bimport \{([^}]*)\} from ['"]dashclaw['"]/g)]
        .filter((m) => (m[1] ?? m[2]).split(',').some((name) => name.trim() && !names.has(name.trim())));
      return [...called, ...imported].map((m) => `${file}:${lineAt(text, m.index)} ${m[0]}`);
    });
    expect(unknown).toEqual([]);
  });

  it('call the Node SDK as its types say', () => {
    expect(read('sdk/dashclaw.d.ts')).toContain(open);
    const wrong = files.flatMap((path, i) => {
      const source = program.getSourceFile(path);
      return program.getSemanticDiagnostics(source).map((d) => ({ ...d, text: ts.flattenDiagnosticMessageText(d.messageText, ' ') }))
        // A snippet leaves out the variables of the reader, the function around it, and modules that are not the SDK.
        .filter(({ code, text }) => ![1108, 2304, 2552, 18004].includes(code) && !(code === 2307 && !text.includes("'dashclaw")))
        .map((d) => `${snippets[i].file}:${snippets[i].line + source.getLineAndCharacterOfPosition(d.start).line} ${d.text}`);
    });
    expect(wrong, 'correct the document, or sdk/dashclaw.d.ts when the code takes it').toEqual([]);
  });
});
