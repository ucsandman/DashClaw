import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { load as parseYaml } from 'js-yaml';
import { PLUGIN, authored, counted, holds, json, manifest, npmTargets, present, read } from './shipped.mjs';

/**
 * The config of the plugin names scripts, folders and npm packages in plain
 * strings. A wrong one is no error until a user's agent starts, and then the
 * hook or the tools are missing without a sound.
 */
const CONFIG = /^(?:plugins|packages\/openclaw-plugin|\.claude-plugin|\.agents\/plugins|hooks)\/(?!.*(?:tests?\/|package-lock\.json$|tsconfig\.json$)).*\.(?:json|ya?ml)$/;
const configs = authored.filter((f) => CONFIG.test(f));

/** What a variable at the start of a path stands for in this repository. */
const ROOTS = {
  '${CLAUDE_PLUGIN_ROOT}': PLUGIN,
  // The hooks bundle is unpacked into this folder of the user's project.
  '$CLAUDE_PROJECT_DIR/.claude/hooks': 'hooks',
  // The Hermes installer writes the path of the checkout here.
  '${DASHCLAW_REPO}': '.',
};
/** The folder that a `./` path in a config file starts from. */
function baseOf(file) {
  if (file.startsWith('.claude-plugin/') || file.startsWith('.agents/')) return '.';
  if (file.includes('/.hermes-plugin/')) return posix.dirname(file);
  return [PLUGIN, 'packages/openclaw-plugin'].find((dir) => file.startsWith(`${dir}/`)) ?? posix.dirname(file);
}

const SCRIPT = /^(?:[\w.-]+\/)*[\w.-]+\.(?:py|[cm]?js|sh|ps1)$/;
const PROSE = /description|prompt|placeholder|label|statusMessage/i;
const PATH_KEY = /^(?:path|entry|main|types|source|pluginRoot|hooks|skills|commands|agents|mcpServers|extensions|logo|composerIcon|screenshots)$/;

/** Every command line and every other string in a config, as { key, words }. */
function lines(value, key = '') {
  if (PROSE.test(key)) return [];
  if (typeof value === 'string') return [{ key, words: value.match(/[^\s"']+/g) ?? [] }];
  if (Array.isArray(value)) return value.flatMap((item) => lines(item, key));
  if (!value || typeof value !== 'object') return [];
  const { command, args, ...rest } = value;
  const line = [command, ...(Array.isArray(args) ? args : [])].filter((word) => typeof word === 'string').join(' ');
  return [...lines(line, 'command'), ...Object.entries(rest).flatMap(([name, item]) => lines(item, name))];
}

/** The local paths that a config names, as { word, path, root }. */
export function pathsIn(config, base) {
  return lines(config).flatMap(({ key, words }) => {
    let folder = base; // a bare script name is looked up next to the script before it
    return words.flatMap((word) => {
      const variable = Object.keys(ROOTS).find((name) => word.startsWith(`${name}/`));
      const unknown = /^\$\{?\w+\}?\/(.+)/.exec(word);
      let found;
      if (variable) found = { word, root: ROOTS[variable], path: posix.join(ROOTS[variable], word.slice(variable.length)) };
      // A misspelt variable: the rest of the path is a file of the plugin.
      else if (unknown && holds(present, posix.join(PLUGIN, unknown[1]))) found = { word, root: PLUGIN, path: word };
      else if (/^\.\.?\//.test(word)) found = { word, root: base, path: posix.join(base, word) };
      else if (key === 'command' && SCRIPT.test(word)) found = { word, root: base, path: posix.join(word.includes('/') ? base : folder, word) };
      else if (PATH_KEY.test(key) && !/^\w+:/.test(word) && /[/.]/.test(word)) found = { word, root: base, path: posix.join(base, word) };
      if (!found) return [];
      if (SCRIPT.test(posix.basename(found.path))) folder = posix.dirname(found.path);
      return [{ ...found, path: found.path.replace(/(.)\/$/, '$1') }];
    });
  });
}

/** The npm packages that a config downloads and runs, without a version. */
export function packagesIn(config) {
  return lines(config).flatMap(({ words }) => {
    const at = words.findIndex((word, i) => /^(?:npx|bunx|pnpx)(?:\.cmd)?$/.test(word) || /^(?:npm exec|npm x|pnpm dlx|yarn dlx)$/.test(`${words[i - 1]} ${word}`));
    if (at < 0) return [];
    const rest = words.slice(at + 1);
    const named = rest.flatMap((word, i) => (/^(?:-p|--package)$/.test(rest[i - 1]) ? [word] : word.startsWith('--package=') ? [word.slice(10)] : []));
    const run = named.length ? named : rest.filter((word) => !word.startsWith('-')).slice(0, 1);
    return run.map((name) => name.replace(/(.)@.*$/, '$1'));
  });
}

const parse = (file) => (file.endsWith('.json') ? json(file) : parseYaml(read(file)));
const paths = configs.flatMap((file) => pathsIn(parse(file), baseOf(file)).map((p) => ({ file, ...p })));

describe('the config of the plugin for Claude Code, Codex and Hermes', () => {
  it('is found, with the paths in it', () => {
    const files = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.hermes-plugin/hermes_config_snippet.yaml', 'hooks/hooks.json'].map((f) => `${PLUGIN}/${f}`);
    const withPaths = [...files, '.claude-plugin/marketplace.json', 'hooks/settings.json', 'packages/openclaw-plugin/openclaw.plugin.json'];
    expect([...new Set(paths.map((p) => p.file))]).toEqual(expect.arrayContaining(withPaths));
  });

  it('names only files and folders that it ships', () => {
    const missing = paths
      .filter(({ path, root }) => !holds(present, path) || (root !== '.' && !path.startsWith(`${root}/`)))
      .map(({ file, word, path }) => `${file}: ${word} (looked for ${path})`);
    expect(missing, 'correct the path, or add the file. For a hook script, add it to hooks/ and to HOOK_SCRIPTS in scripts/release/steps/mirrors.mjs').toEqual([]);
  });

  it('gets a new version when a file that it runs from the checkout changes', () => {
    const counts = [...counted(manifest.units.plugin)];
    const silent = paths.filter((p) => p.file.startsWith(`${PLUGIN}/`) && p.root === '.' && holds(present, p.path) && !holds(counts, p.path)).map((p) => p.path);
    expect(silent, 'add these to units.plugin.paths in release.json').toEqual([]);
  });

  it('runs only npm packages that this repository publishes or depends on', () => {
    const declared = authored.filter((f) => posix.basename(f) === 'package.json' && !f.startsWith('examples/')).map(json)
      .flatMap((p) => Object.keys({ ...p.dependencies, ...p.devDependencies, ...p.peerDependencies, ...p.optionalDependencies }));
    const allowed = new Set([...npmTargets.map((t) => t.name), ...declared]);
    const named = configs.flatMap((file) => packagesIn(parse(file)).map((name) => ({ file, name })));
    expect(named.map((n) => n.name)).toContain('@dashclaw/mcp-server');
    expect(named.filter((n) => !allowed.has(n.name)).map((n) => `${n.file}: ${n.name}`), 'users would download a package that is not ours. Correct the name, or declare the package as a dependency').toEqual([]);
  });
});

/** The local files that a markdown text names: relative links, and paths in code that start with a folder of ours. */
const pointers = (markdown) => [...markdown.matchAll(/\]\((?!\w+:|#)([^)\s#]+)|`((?:\.\.?|references|scripts|assets|hooks|skills|commands|docs|plugins|mcp-server|\.\w+-plugin)\/[^`\s]*)`/g)]
  .map((m) => m[1] ?? m[2]);

describe('the skills and the docs of the plugin', () => {
  const named = authored.filter((f) => f.startsWith(`${PLUGIN}/`) && f.endsWith('.md')).flatMap((file) => pointers(read(file)).map((word) => {
    const skill = /^.*\/skills\/[^/]+/.exec(file)?.[0];
    // A skill is installed without the rest of the repository. Name another file there by its web address.
    const bases = skill ? [posix.dirname(file), skill] : word.startsWith('.') ? [posix.dirname(file)] : [posix.dirname(file), PLUGIN, '.'];
    const at = bases.map((base) => posix.join(base, word).replace(/\/$/, ''));
    return { file, word, exists: at.some((path) => holds(present, path) && (!skill || path.startsWith(`${skill}/`))) };
  }));

  it('name only files that are there', () => {
    expect(named.filter((n) => n.file.includes('/skills/')).map((n) => n.word)).toContain('references/governance-patterns.md');
    expect(named.filter((n) => !n.exists).map((n) => `${n.file}: ${n.word}`)).toEqual([]);
  });
});

describe('reading a config', () => {
  it('finds a script next to its launcher, in one string or in a list of arguments', () => {
    const launcher = '${CLAUDE_PLUGIN_ROOT}/hooks/run_hook.cjs';
    const wanted = [`${PLUGIN}/hooks/run_hook.cjs`, `${PLUGIN}/hooks/gone.py`];
    expect(pathsIn({ hooks: [{ command: `node "${launcher}" gone.py --source x` }] }, PLUGIN).map((p) => p.path)).toEqual(wanted);
    expect(pathsIn({ command: 'node', args: [launcher, 'gone.py'] }, PLUGIN).map((p) => p.path)).toEqual(wanted);
  });

  it('reports a misspelt variable, and leaves the paths of a user alone', () => {
    expect(pathsIn({ command: 'node ${CLAUDE_PLUGN_ROOT}/hooks/run_hook.cjs' }, PLUGIN)).toHaveLength(1);
    expect(pathsIn({ command: 'log ${HOME}/.dashclaw/log ~/x.log', env: { KEY: '${DASHCLAW_API_KEY}' }, description: 'see ./gone.py', keywords: ['node.js'] }, PLUGIN)).toEqual([]);
  });

  it('finds the package behind each way to run one', () => {
    const run = (command) => packagesIn({ command });
    expect(run('npx -y @scope/a@latest --agent-id codex')).toEqual(['@scope/a']);
    expect(run('cmd /c npx.cmd --package=a@2 --package b tool')).toEqual(['a', 'b']);
    expect(run('pnpm dlx a')).toEqual(['a']);
    expect(run('node npx-notes.js')).toEqual([]);
    expect(packagesIn({ command: 'npx', args: ['-y', 'a'] })).toEqual(['a']);
  });
});
