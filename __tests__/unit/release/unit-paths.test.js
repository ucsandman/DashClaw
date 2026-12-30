import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isShippedCode } from '../../../scripts/lib/product-files.mjs';
import { PACKAGES as COMPILED } from '../../../scripts/release/steps/ts-lib.mjs';
import { PLUGIN, authored, counted, json, manifest, packAll, pythonFiles, read, sourcesOf, targets } from './shipped.mjs';
import { scanScript } from './source-scan.mjs';

/**
 * A change reaches users only when it gives a unit a new version, and that is
 * decided by `paths` and `exclude` in release.json. A file that ships and is
 * not matched there changes in silence: nothing fails, and nothing is released.
 */
const packs = await packAll();
const known = new Set(authored);
const isScript = (file) => /\.(?:[cm]?js|jsx|tsx?)$/.test(file);

/** The file that a relative import or an `@/` import means. */
function resolveImport(file, name) {
  const base = name.startsWith('@/') ? `app/${name.slice(2)}` : posix.join(posix.dirname(file), name);
  const stem = base.replace(/\.jsx?$/, '');
  return [base, ...['.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.js'].flatMap((end) => [stem + end, base + end])].find((f) => known.has(f));
}

/** Every file in the repository that a script imports, finds by its path, or names under scripts/. */
function usedBy(file) {
  const { imports, paths, strings } = scanScript(file, read(file), { cwd: '.' });
  const folders = paths.filter((p) => !known.has(p) && p !== '.' && !`${file}/`.startsWith(`${p}/`));
  return [
    ...imports.filter((name) => /^(?:\.|@\/)/.test(name)).map((name) => resolveImport(file, name)).filter(Boolean),
    ...paths.filter((p) => known.has(p)),
    ...folders.flatMap((folder) => authored.filter((f) => f.startsWith(`${folder}/`) && !isAside(f))),
    ...strings.filter((s) => s.startsWith('scripts/') && known.has(s)),
  ];
}

/** `files`, and all that they use, however far away. */
function closure(files, next) {
  const found = new Set(files);
  for (const file of found) for (const used of next(file)) found.add(used); // a Set visits what is added to it
  return [...found];
}

// --- What the platform is made of ---------------------------------------------------

/** Tests, notes and git's own files. They count only when running code reads them by name. */
const isAside = (file) => /\.mdx?$|(?:^|\/)(?:tests?|__tests__)\/|\.test\.|^\.git/.test(file);
const SERVER_FILE = /^(?:(?:app|schema|drizzle|public)\/.*|middleware[\w.]*\.js|(?:next|postcss|tailwind|drizzle)\.config\.\w+|package(?:-lock)?\.json|tsconfig\.json|vercel\.json|Dockerfile|docker-compose\.yml|\.dockerignore|\.env\.example|install-\w+\.(?:sh|bat))$/;
/** The npm scripts that an operator of an instance runs. The others are for contributors. */
const OPERATOR = ['predev', 'dev', 'prebuild', 'build', 'start', 'setup', 'init:self-host-env', 'db:migrate', 'doctor', 'hooks:install', 'telegram:setup'];

function platformFiles() {
  const server = authored.filter((f) => !isAside(f) && (SERVER_FILE.test(f) || isShippedCode(f)));
  const { scripts } = json('package.json');
  const commands = [...server.filter((f) => !f.includes('/') && !isScript(f) && f !== 'package.json').map(read), ...OPERATOR.map((name) => scripts[name] ?? '')];
  const started = commands.flatMap((text) => text.match(/\bscripts\/[\w./-]+\.\w+/g) ?? []).filter((f) => known.has(f));
  return closure([...server, ...started], (f) => (isScript(f) ? usedBy(f) : []));
}

// --- What the other units are made of -----------------------------------------------

/** The authored files behind the folder that a target publishes. */
const SHIPPED = {
  npm({ dir }) {
    const compiled = COMPILED.find((c) => c.dir === dir);
    return [
      ...packs.get(dir).flatMap((f) => sourcesOf(`${dir}/${f}`)),
      // The options and the version of the compiler decide what the sources become.
      ...(compiled ? [...authored.filter((f) => f.startsWith(`${compiled.src}/`)), `${dir}/tsconfig.json`, `${dir}/package-lock.json`] : []),
    ];
  },
  pypi: ({ dir }) => pythonFiles(dir).flatMap((f) => sourcesOf(`${dir}/${f}`)),
  'mcp-registry': ({ unit }) => manifest.units[unit].stamp.map((s) => s.file).filter((f) => f.endsWith('/server.json')),
  'stable-branch': () => [
    ...authored.filter((f) => f.startsWith(`${PLUGIN}/`)),
    ...manifest.derived.filter((d) => d.path.startsWith(`${PLUGIN}/`)).flatMap((d) => sourcesOf(d.path)),
    // Hermes runs these from the checkout that the plugin was installed from.
    ...authored.filter((f) => f.startsWith('.hermes/hooks/')),
  ],
  'github-release': platformFiles,
};

describe.each(targets.map((t) => [`${t.unit} on ${t.to}`, t]))('%s', (_name, target) => {
  it('gets a new version when a file that it ships changes', () => {
    const files = [...new Set(SHIPPED[target.to](target))];
    expect(files.length).toBeGreaterThan(0);
    const counts = counted(manifest.units[target.unit]);
    const silent = files.filter((f) => !counts.has(f));
    expect(silent, `users get these files, but a change to one releases nothing. In release.json, add them to units.${target.unit}.paths or take them out of units.${target.unit}.exclude`).toEqual([]);
  }, 60_000);
});

// --- What the build steps are made of -----------------------------------------------

/** Used by every step, and left out: it decides the number that a package gets, never what is in the package. */
const NOT_AN_INPUT = ['scripts/release/lib/versions.cjs'];
/**
 * Each step is handed the context instead of importing it. It decides something
 * only for a step that lets it choose or stamp files. The others use it to
 * write bytes that they made themselves.
 */
const CONTEXT = 'scripts/release/lib/context.mjs';
const CONTEXT_DECIDES = /\b(?:listTree|mirrorDir|shippedBytes)\b/;

const inputsOf = (step) => closure([step], (file) => {
  if (!isScript(file)) return [];
  const used = CONTEXT_DECIDES.test(read(file)) ? [...usedBy(file), CONTEXT] : usedBy(file);
  return used.filter((f) => !NOT_AN_INPUT.includes(f));
});

describe('a change to how a unit is built gives it a new version', () => {
  const folders = [...targets.filter((t) => t.dir), { unit: 'plugin', dir: PLUGIN }];
  const stepsOf = (unit) => new Set([
    ...manifest.units[unit].paths.filter((p) => p.startsWith('scripts/release/steps/')),
    ...manifest.derived.filter((d) => folders.some((f) => f.unit === unit && d.path.startsWith(`${f.dir}/`))).map((d) => `scripts/release/steps/${d.step}.mjs`),
  ]);
  const built = Object.keys(manifest.units).filter((unit) => stepsOf(unit).size > 0);

  it('knows which units have a build step', () => {
    expect(built).toEqual(expect.arrayContaining(['mcp', 'plugin', 'openclaw']));
  });

  it.each(built)('%s', (unit) => {
    const counts = counted(manifest.units[unit]);
    const silent = [...stepsOf(unit)].flatMap((step) => inputsOf(step).filter((f) => !counts.has(f)).map((f) => (f === step ? f : `${f} (used by ${step})`)));
    expect(silent, `these scripts decide what ${unit} ships, but a change to one releases nothing. Add them to units.${unit}.paths in release.json. If one cannot change the output, name it in NOT_AN_INPUT in this test and say why`).toEqual([]);
  });
});
