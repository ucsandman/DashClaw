/**
 * The packages that ship compiled TypeScript:
 *
 *   mcp-server/src               to mcp-server/lib, which the npm package,
 *                                app/api/mcp/route.ts and the unit tests load
 *   packages/openclaw-plugin/src to packages/openclaw-plugin/dist
 *
 * The compile takes its options and file list from the package's tsconfig.json,
 * as its own `npm run build` does, with two differences:
 *
 *   1. Only relative imports are resolved. Packages (zod, the MCP SDK, the Node
 *      types) are never looked up, so the output cannot depend on whether the
 *      package's node_modules is installed or on what it holds. This loses
 *      nothing: both tsconfigs set isolatedModules and isolatedDeclarations, which
 *      reject any source whose output needs types from another module.
 *   2. Types are not checked here. The package's typecheck does that.
 *
 * TypeScript comes from the root node_modules, and a new compiler can change
 * what users get. __tests__/unit/release/packages.test.js therefore wants the
 * same TypeScript in the package's own lock file, and that file is part of the
 * package: raising the compiler releases it.
 *
 * When the inputs and the built files match the record in node_modules/.cache,
 * nothing is loaded or written.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGES = [
  { dir: 'mcp-server', src: 'mcp-server/src', out: 'mcp-server/lib', cache: 'mcp-lib' },
  { dir: 'packages/openclaw-plugin', src: 'packages/openclaw-plugin/src', out: 'packages/openclaw-plugin/dist', cache: 'openclaw-dist' },
];
const cachePath = (pkg) => `node_modules/.cache/dashclaw-derive/${pkg.cache}.json`;

const require = createRequire(import.meta.url);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
// A Windows checkout may hold CRLF. The output must not depend on that.
const readLf = (path) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

function walk(root, dir, out = []) {
  if (!existsSync(join(root, dir))) return out;
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (entry.isDirectory()) walk(root, `${dir}/${entry.name}`, out);
    else out.push(`${dir}/${entry.name}`);
  }
  return out.sort();
}

function hashFiles(root, files) {
  return Object.fromEntries(files.map((file) => [file, sha256(readFileSync(join(root, file)))]));
}

function readCache(root, pkg) {
  try {
    return JSON.parse(readFileSync(join(root, cachePath(pkg)), 'utf8'));
  } catch {
    return null;
  }
}

function writeCache(root, pkg, record) {
  try {
    mkdirSync(dirname(join(root, cachePath(pkg))), { recursive: true });
    writeFileSync(join(root, cachePath(pkg)), `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    /* a read-only node_modules only costs the next run a compile */
  }
}

/**
 * The TypeScript of this checkout, or of the checkout a nested worktree sits in.
 * A plain require would also accept a global one through NODE_PATH, and another
 * version can print different bytes.
 */
function findTypescript(root) {
  for (let dir = root; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', 'typescript');
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) return null;
  }
}

/** Everything the output is a function of. */
function inputKey(root, pkg, sources, tsVersion) {
  const hash = createHash('sha256');
  const add = (name, text) => hash.update(`${name}\0${text.length}\0${text}\0`);
  add('typescript', tsVersion);
  add('step', readLf(fileURLToPath(import.meta.url)));
  add('tsconfig', readLf(join(root, pkg.dir, 'tsconfig.json')));
  add('type', String(JSON.parse(readFileSync(join(root, pkg.dir, 'package.json'), 'utf8')).type));
  for (const file of sources) add(file, readLf(join(root, file)));
  return hash.digest('hex');
}

/** Compile in memory; returns a Map of repo-relative path to text. */
function compile(ts, root, pkg) {
  const pkgDir = join(root, pkg.dir);
  const configPath = join(pkgDir, 'tsconfig.json');
  const fail = (diagnostics) => {
    throw new Error(`ts-lib: cannot compile ${pkg.src}\n${ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (f) => f,
      getCurrentDirectory: () => root,
      getNewLine: () => '\n',
    })}`);
  };
  const { config, error } = ts.readConfigFile(configPath, readLf);
  if (error) fail([error]);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, pkgDir);
  if (parsed.errors.length) fail(parsed.errors);
  const options = {
    ...parsed.options,
    noCheck: true,
    noEmit: false,
    noEmitOnError: false,
    types: [],
    newLine: ts.NewLineKind.LineFeed,
  };

  const host = ts.createCompilerHost(options, true);
  const readFile = host.readFile.bind(host);
  host.readFile = (file) => readFile(file)?.replace(/\r\n/g, '\n');
  host.resolveModuleNameLiterals = (literals, containingFile, redirected, opts, sourceFile) =>
    literals.map((literal) => (literal.text.startsWith('.')
      ? ts.resolveModuleName(literal.text, containingFile, opts, host, undefined, redirected, ts.getModeForUsageLocation(sourceFile, literal, opts))
      : { resolvedModule: undefined }));

  const program = ts.createProgram(parsed.fileNames, options, host);
  const syntax = program.getSyntacticDiagnostics();
  if (syntax.length) fail(syntax);

  const files = new Map();
  program.emit(undefined, (file, text) => {
    files.set(relative(root, file).replace(/\\/g, '/'), text);
  });
  if (files.size === 0) throw new Error(`ts-lib: compiling ${pkg.src} produced no files`);
  return files;
}

/**
 * `dashclaw doctor` calls the MCP lib stale when a source file is newer than all
 * of it. A branch switch can renew source times without changing the output, so
 * mark it as checked. Only a declaration file is touched: no dev server watches it.
 */
function markFresh(root, sources, outputs) {
  const newest = (files) => Math.max(...files.map((file) => statSync(join(root, file)).mtimeMs));
  if (newest(sources) <= newest(outputs)) return;
  const now = new Date();
  utimesSync(join(root, outputs.find((file) => file.endsWith('.d.ts')) || outputs[0]), now, now);
}

function build(ctx, pkg) {
  const { root } = ctx;
  const sources = walk(root, pkg.src).filter((file) => file.endsWith('.ts'));
  if (sources.length === 0) throw new Error(`ts-lib: no sources under ${pkg.src}`);
  const present = walk(root, pkg.out);

  const typescript = findTypescript(root);
  if (!typescript) {
    // A production-only install of a release tarball: the output came with it.
    const missing = sources
      .filter((file) => !file.endsWith('.d.ts'))
      .map((file) => file.replace(pkg.src, pkg.out).replace(/\.ts$/, '.js'))
      .filter((file) => !present.includes(file));
    if (missing.length) throw new Error(`ts-lib: typescript is not installed and ${missing[0]} is missing. Run npm ci with dev dependencies.`);
    ctx.log(`typescript is not installed, keeping the ${pkg.out} that is here`);
    return;
  }

  const key = inputKey(root, pkg, sources, require(join(typescript, 'package.json')).version);
  const cached = readCache(root, pkg);
  let outputs;
  if (cached?.key === key && JSON.stringify(cached.files) === JSON.stringify(hashFiles(root, present))) {
    outputs = present;
    for (const file of outputs) ctx.outputs.add(file);
  } else {
    const files = compile(require(typescript), root, pkg);
    outputs = [...files.keys()].sort();
    for (const file of outputs) ctx.write(file, files.get(file));
    for (const file of present) {
      if (files.has(file)) continue;
      rmSync(join(root, file), { force: true });
      ctx.written.push(`${file} (removed)`);
    }
    writeCache(root, pkg, { key, files: hashFiles(root, outputs) });
  }
  markFresh(root, sources, outputs);
}

export default {
  name: 'ts-lib',
  run(ctx) {
    for (const pkg of PACKAGES) build(ctx, pkg);
  },
};
