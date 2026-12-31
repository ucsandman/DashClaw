import { describe, expect, it } from 'vitest';
import { scanPython, scanScript } from './source-scan.mjs';

/** The release checks see only what these scanners see, so each way to write a path or an import is pinned here. */
const js = (text, opts) => scanScript('pkg/lib/a.js', text, opts);
const py = (text) => scanPython('pkg/lib/a.py', text);

describe('scanScript', () => {
  it.each([
    ["new URL('./data/x.json', import.meta.url)", 'pkg/lib/data/x.json'],
    ["fileURLToPath(new URL('../x.json', import.meta.url))", 'pkg/x.json'],
    ["join(__dirname, 'x.json')", 'pkg/lib/x.json'],
    ["path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'x.json')", 'pkg/data/x.json'],
    ["path.join(import.meta.dirname, 'x.json')", 'pkg/lib/x.json'],
    ["__dirname + '/x.json'", 'pkg/lib/x.json'],
    ['`${__dirname}/data/x.json`', 'pkg/lib/data/x.json'],
    ["join(new URL('.', import.meta.url).pathname, 'x.json')", 'pkg/lib/x.json'],
  ])('follows %s', (expression, path) => {
    expect(js(`readFileSync(${expression}, 'utf8');`).paths).toEqual([path]);
  });

  it('follows constants and renamed imports', () => {
    const text = `
      import { join as at } from 'node:path';
      const here = dirname(fileURLToPath(import.meta.url));
      const DATA = at(here, '..', 'data');
      export const load = () => readFileSync(at(DATA, 'x.json'));`;
    expect(js(text).paths).toContain('pkg/data/x.json');
  });

  it('makes no guess about a path that depends on something else', () => {
    expect(js("readFileSync(join(process.cwd(), 'x.json')); readFileSync(join(dir, 'y.json')); const load = (__dirname) => join(__dirname, 'z.json');").paths).toEqual([]);
    expect(js("readFileSync('docs/x.md'); resolve(process.cwd(), 'docs', 'y.md');", { cwd: '.' }).paths).toEqual(['docs/x.md', 'docs/y.md']);
  });

  it('finds every kind of import, and none in text', () => {
    const text = `
      import a from 'a'; import 'b'; export * from './c.js';
      const load = createRequire(import.meta.url);
      load('./d.json'); require.resolve('e'); await import('f');
      // import g from 'g'
      const help = \`import { h } from 'h'\`; other('i');`;
    expect(js(text).imports).toEqual(['a', 'b', './c.js', './d.json', 'e', 'f']);
    expect(js("const x = require('e');").imports).toEqual(['e']);
    expect(scanScript('pkg/lib/a.d.ts', "export declare const a: import('b').B;").imports).toEqual(['b']);
  });
});

describe('scanPython', () => {
  it.each([
    ['Path(__file__).parent / "x.json"', 'pkg/lib/x.json'],
    ["pathlib.Path(__file__).resolve().parent.parent / 'data' / 'x.json'", 'pkg/data/x.json'],
    ['Path(__file__).parents[1] / "x.json"', 'pkg/x.json'],
    ['Path(__file__).with_name("x.json")', 'pkg/lib/x.json'],
    ['Path(__file__).parent.joinpath("data", "x.json")', 'pkg/lib/data/x.json'],
    ['os.path.join(os.path.dirname(__file__), "x.json")', 'pkg/lib/x.json'],
    ["os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data', 'x.json')", 'pkg/lib/data/x.json'],
    ['importlib.resources.files(__package__) / "x.json"', 'pkg/lib/x.json'],
    ['pkgutil.get_data(__name__, "x.json")', 'pkg/lib/x.json'],
    ['(Path(__file__).parent / "x.json").read_text()', 'pkg/lib/x.json'],
  ])('follows %s', (expression, path) => {
    expect(py(`DATA = load(${expression})\n`).paths).toEqual([path]);
  });

  it('follows a constant, and makes no guess about a name that is set twice', () => {
    expect(py('HERE: Path = Path(__file__).parent\nopen(HERE / "x.json")\n').paths).toContain('pkg/lib/x.json');
    expect(py('d = os.path.dirname(__file__)\nd = other()\nopen(os.path.join(d, "x.json"))\n').paths).toEqual(['pkg/lib']);
    expect(py('open(os.path.join(os.getcwd(), "x.json"))  # Path(__file__).parent / "y.json"\n').paths).toEqual([]);
  });

  it('finds the imports that have to work, and none in text', () => {
    const text = '"""\nimport a\n"""\nimport os, yaml as y\nfrom .client import C\ndef f():\n    import c.d\n    importlib.import_module("e")\n';
    expect(py(text).imports).toEqual(['os', 'yaml', '.client', 'c.d', 'e']);
  });

  it('leaves out an import inside try, and one for type checkers', () => {
    expect(py('def f():\n  try:\n    if x:\n      import a\n  except ImportError:\n    pass\nif TYPE_CHECKING:\n    from b import B\n').imports).toEqual([]);
    expect(py('try:\n    import a\nexcept ImportError:\n    import b\nelse:\n    import c\n').imports).toEqual(['b', 'c']);
    expect(py('try:\n    x()\nfinally:\n    y()\nif z:\n    import a\n').imports).toEqual(['a']);
  });
});
