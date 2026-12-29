/**
 * MCP server library: mcp-server/src/*.ts compiled to mcp-server/lib, the code
 * that the npm package, app/api/mcp/route.ts and the unit tests load.
 *
 * The compile takes its options and file list from mcp-server/tsconfig.json, as
 * `npm run build --prefix mcp-server` does, with two differences:
 *
 *   1. Only relative imports are resolved. Packages (zod, the MCP SDK, the Node
 *      types) are never looked up, so the output cannot depend on whether
 *      mcp-server/node_modules is installed or on what it holds. This loses
 *      nothing: the tsconfig sets isolatedModules and isolatedDeclarations, which
 *      make `npm run typecheck` reject any source whose output needs types from
 *      another module.
 *   2. Types are not checked here. The mcp-server typecheck does that.
 *
 * TypeScript comes from the root node_modules. When the inputs and the files in
 * lib match the record in node_modules/.cache, nothing is loaded or written.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE = 'mcp-server';
const SRC = `${PACKAGE}/src`;
const LIB = `${PACKAGE}/lib`;
const CACHE = 'node_modules/.cache/dashclaw-derive/mcp-lib.json';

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

function readCache(root) {
  try {
    return JSON.parse(readFileSync(join(root, CACHE), 'utf8'));
  } catch {
    return null;
  }
}

function writeCache(root, record) {
  try {
    mkdirSync(dirname(join(root, CACHE)), { recursive: true });
    writeFileSync(join(root, CACHE), `${JSON.stringify(record, null, 2)}\n`);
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
function inputKey(root, sources, tsVersion) {
  const hash = createHash('sha256');
  const add = (name, text) => hash.update(`${name}\0${text.length}\0${text}\0`);
  add('typescript', tsVersion);
  add('step', readLf(fileURLToPath(import.meta.url)));
  add('tsconfig', readLf(join(root, PACKAGE, 'tsconfig.json')));
  add('type', String(JSON.parse(readFileSync(join(root, PACKAGE, 'package.json'), 'utf8')).type));
  for (const file of sources) add(file, readLf(join(root, file)));
  return hash.digest('hex');
}

/** Compile in memory; returns a Map of repo-relative path to text. */
function compile(ts, root) {
  const pkgDir = join(root, PACKAGE);
  const configPath = join(pkgDir, 'tsconfig.json');
  const fail = (diagnostics) => {
    throw new Error(`mcp-lib: cannot compile ${SRC}\n${ts.formatDiagnostics(diagnostics, {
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
  if (files.size === 0) throw new Error(`mcp-lib: compiling ${SRC} produced no files`);
  return files;
}

/**
 * `dashclaw doctor` calls lib stale when a source file is newer than all of it.
 * A branch switch can renew source times without changing the output, so mark
 * lib as checked. Only a declaration file is touched: no dev server watches it.
 */
function markFresh(root, sources, outputs) {
  const newest = (files) => Math.max(...files.map((file) => statSync(join(root, file)).mtimeMs));
  if (newest(sources) <= newest(outputs)) return;
  const now = new Date();
  utimesSync(join(root, outputs.find((file) => file.endsWith('.d.ts')) || outputs[0]), now, now);
}

export default {
  name: 'mcp-lib',
  run(ctx) {
    const { root } = ctx;
    const sources = walk(root, SRC).filter((file) => file.endsWith('.ts'));
    if (sources.length === 0) throw new Error(`mcp-lib: no sources under ${SRC}`);
    const present = walk(root, LIB);

    const typescript = findTypescript(root);
    if (!typescript) {
      // A production-only install of a release tarball: lib came with it.
      const missing = sources.map((file) => file.replace(SRC, LIB).replace(/\.ts$/, '.js')).filter((file) => !present.includes(file));
      if (missing.length) throw new Error(`mcp-lib: typescript is not installed and ${missing[0]} is missing. Run npm ci with dev dependencies.`);
      ctx.log(`typescript is not installed, keeping the ${LIB} that is here`);
      return;
    }

    const key = inputKey(root, sources, require(join(typescript, 'package.json')).version);
    const cached = readCache(root);
    let outputs;
    if (cached?.key === key && JSON.stringify(cached.files) === JSON.stringify(hashFiles(root, present))) {
      outputs = present;
      for (const file of outputs) ctx.outputs.add(file);
    } else {
      const files = compile(require(typescript), root);
      outputs = [...files.keys()].sort();
      for (const file of outputs) ctx.write(file, files.get(file));
      for (const file of present) {
        if (files.has(file)) continue;
        rmSync(join(root, file), { force: true });
        ctx.written.push(`${file} (removed)`);
      }
      writeCache(root, { key, files: hashFiles(root, outputs) });
    }
    markFresh(root, sources, outputs);
  },
};
