// Behaviour of openclaw 2026.9.x that broke `dashclaw install openclaw` on a
// fresh machine.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  installOpenclaw,
  installPlugin,
  manualPluginInstall,
  runOpenclaw,
  onlyConversationAccessNotes,
  readProfile,
  HOOK_TIMEOUT_MS,
} from '../../lib/openclaw/install.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dc-oc-'));
const silent = { info() {}, warn() {}, log() {} };
const ok = (stdout = '') => ({ ok: true, stdout, stderr: '' });
const fail = (stderr) => ({ ok: false, stdout: '', stderr });

const CANCELLED = 'Install cancelled; rerun with --force after reviewing the source.';

/** openclaw 2026.9.2 as observed on a profile that was never onboarded. */
function fakeOpenclaw(configPath, seen, { rejectHooks = false } = {}) {
  return async (argv, opts) => {
    seen.push({ argv, input: opts?.input, interactive: Boolean(opts?.interactive) });
    const cmd = argv.join(' ');
    if (cmd === 'config file') return ok(`${configPath}\n`);
    if (cmd === 'config get agents.defaults.workspace') {
      return fail('Config path is valid but unset: agents.defaults.workspace.');
    }
    if (cmd === 'plugins list --json') return ok('{"plugins":[]}');
    if (cmd.startsWith('plugins install')) {
      // openclaw asks for approval only when it has a terminal.
      if (!opts?.interactive) return fail(CANCELLED);
      return argv[2].endsWith('.tgz') ? ok() : fail('Plugin artifact has no valid plugin manifest: /x');
    }
    if (cmd === 'config patch --stdin' && rejectHooks && opts.input.includes('"hooks"')) {
      return fail('plugins.entries.dashclaw-governance: Unrecognized key: "hooks"');
    }
    return ok('true');
  };
}

describe('installPlugin', () => {
  it('lets the person answer on a terminal, then installs the tarball when the npm spec fails', async () => {
    const calls = [];
    const run = fakeOpenclaw('/x', calls);
    const res = await installPlugin({ run, spec: 'pkg@1', interactive: true, pack: async () => '/tmp/pkg-1.tgz', logger: silent });
    assert.equal(res.ok, true);
    assert.deepEqual(calls.at(-1), { argv: ['plugins', 'install', '/tmp/pkg-1.tgz'], input: undefined, interactive: true });
  });

  it('never passes an approval flag', async () => {
    const calls = [];
    await installPlugin({ run: fakeOpenclaw('/x', calls), spec: 'pkg@1', interactive: true, pack: async () => '/t.tgz', logger: silent });
    assert.ok(calls.every((c) => !c.argv.includes('--force') && !c.argv.includes('--accept-capabilities')));
  });

  it('without a terminal reports that a person is needed', async () => {
    const res = await installPlugin({ run: fakeOpenclaw('/x', []), spec: 'pkg@1', logger: silent });
    assert.equal(res.needsConsent, true);
  });

  it('returns an unrelated failure untouched', async () => {
    let count = 0;
    const res = await installPlugin({ run: async () => { count++; return fail('ENETUNREACH'); }, spec: 'pkg@1', interactive: true, logger: silent });
    assert.equal(res.ok, false);
    assert.equal(count, 1);
  });

  it('asks for npm by name, because newer versions look a plain name up in ClawHub only', async () => {
    const targets = [];
    const newer = async (argv) => {
      targets.push(argv[2]);
      return argv[2].startsWith('npm:') ? ok() : fail('fetch failed\nResolving clawhub:pkg@1');
    };
    assert.equal((await installPlugin({ run: newer, spec: 'pkg@1', logger: silent })).ok, true);
    assert.deepEqual(targets, ['npm:pkg@1']);
  });

  it('a version that does not know npm: gets the file from npm, never the plain name', async () => {
    const targets = [];
    const older = async (argv) => {
      targets.push(argv[2]);
      return argv[2].startsWith('npm:') ? fail('unsupported npm spec: protocol specs are not allowed') : ok();
    };
    const pack = async (spec) => `/tmp/${spec}.tgz`;
    assert.equal((await installPlugin({ run: older, spec: 'pkg@1', pack, logger: silent })).ok, true);
    assert.deepEqual(targets, ['npm:pkg@1', '/tmp/pkg@1.tgz']);
  });

  it('prints one command that names the npm package', () => {
    const text = manualPluginInstall('@dashclaw/openclaw-plugin@1.6.5');
    assert.match(text, /npm pack @dashclaw\/openclaw-plugin@1\.6\.5/);
    assert.match(text, /^ {2}openclaw plugins install npm:@dashclaw\/openclaw-plugin@1\.6\.5 --force --accept-capabilities$/m);
  });
});

describe('runOpenclaw', () => {
  const stdioFor = async (opts) => {
    let stdio;
    await runOpenclaw(['x'], {
      ...opts,
      spawnImpl: (cmd, args, options) => {
        stdio = options.stdio;
        throw new Error('stop');
      },
    });
    return stdio;
  };

  it('hands openclaw the terminal only when interactive', async () => {
    assert.deepEqual(await stdioFor({}), ['pipe', 'pipe', 'pipe']);
    assert.deepEqual(await stdioFor({ interactive: true }), ['inherit', 'inherit', 'pipe']);
  });
});

describe('installOpenclaw on a fresh profile', () => {
  const patches = (seen) => seen.filter((c) => c.argv[1] === 'patch').map((c) => JSON.parse(c.input));

  it('writes AGENTS.md to the default workspace beside openclaw.json', async () => {
    // packPlugin would call npm, so this run starts from an installed plugin.
    const dir = temp();
    const seen = [];
    const base = fakeOpenclaw(path.join(dir, 'openclaw.json'), seen);
    const result = await installOpenclaw({
      baseUrl: 'http://dc.local', apiKey: 'oc_live_test_key', env: {}, logger: silent, verify: false,
      preflightImpl: async () => true, pluginVersion: '1.0.0',
      run: async (argv, opts) => (argv.join(' ') === 'plugins list --json'
        ? ok('{"plugins":[{"id":"dashclaw-governance","version":"1.0.0"}]}')
        : base(argv, opts)),
    });
    assert.equal(result.agentsMd.path, path.join(dir, 'workspace', 'AGENTS.md'));
    const entry = patches(seen)[0].plugins.entries['dashclaw-governance'];
    assert.equal(entry.hooks.timeoutMs, HOOK_TIMEOUT_MS);
  });

  it('retries without hooks on an openclaw that rejects the key', async () => {
    const dir = temp();
    const seen = [];
    const base = fakeOpenclaw(path.join(dir, 'openclaw.json'), seen, { rejectHooks: true });
    await installOpenclaw({
      baseUrl: 'http://dc.local', apiKey: 'oc_live_test_key', env: {}, logger: silent, verify: false,
      preflightImpl: async () => true, pluginVersion: '1.0.0',
      run: async (argv, opts) => (argv.join(' ') === 'plugins list --json'
        ? ok('{"plugins":[{"id":"dashclaw-governance","version":"1.0.0"}]}')
        : base(argv, opts)),
    });
    assert.equal(patches(seen).length, 2);
    assert.equal(patches(seen)[1].plugins.entries['dashclaw-governance'].hooks, undefined);
  });

  it('without a terminal stops before writing and prints the commands', async () => {
    const dir = temp();
    const result = await installOpenclaw({
      baseUrl: 'http://dc.local', apiKey: 'oc_live_test_key', env: {}, logger: silent, interactive: false,
      preflightImpl: async () => true, pluginVersion: '1.0.0',
      run: fakeOpenclaw(path.join(dir, 'openclaw.json'), []),
    }).catch((err) => err);
    assert.match(result.message, /there is no terminal/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('reports what openclaw said when the install cannot be completed', async () => {
    const result = await installOpenclaw({
      baseUrl: 'http://dc.local', apiKey: 'oc_live_test_key', env: {}, logger: silent,
      preflightImpl: async () => true,
      run: async (argv) => (argv[1] === 'install' ? fail('boom') : ok(path.join(temp(), 'openclaw.json'))),
    }).catch((err) => err);
    assert.match(result.message, /plugins install .* failed: boom/);
  });
});

describe('onlyConversationAccessNotes', () => {
  const note = '- dashclaw-governance: typed hook "llm_output" blocked because non-bundled plugins must set plugins.entries.dashclaw-governance.hooks.allowConversationAccess=true';

  it('is true when that is the only diagnostic', () => {
    assert.equal(onlyConversationAccessNotes(`Diagnostics:\n${note}\n\nCompatibility:\n- x`), true);
  });

  it('is false with any other diagnostic, or none', () => {
    assert.equal(onlyConversationAccessNotes(`Diagnostics:\n${note}\n- dashclaw-governance: failed to load\n`), false);
    assert.equal(onlyConversationAccessNotes('something broke'), false);
  });
});

// Each openclaw command takes seconds to start, so an ordinary profile is read
// from disk. Anything unusual must still be asked of openclaw.
describe('readProfile', () => {
  const profileOn = (config, { plugin } = {}) => {
    const home = temp();
    const dir = path.join(home, '.openclaw');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'openclaw.json'), typeof config === 'string' ? config : JSON.stringify(config));
    if (plugin) {
      const folder = path.join(dir, 'extensions', 'dashclaw-governance');
      fs.mkdirSync(folder, { recursive: true });
      if (plugin !== true) fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ version: plugin }));
    }
    return { home, read: (env = {}, bin) => readProfile({ home, env, bin }) };
  };

  it('answers for a plain config in the default place', () => {
    const { home, read } = profileOn({ agents: { defaults: { workspace: '/w' } } });
    assert.deepEqual(read(), { configPath: path.join(home, '.openclaw', 'openclaw.json'), workspace: '/w', version: null });
    assert.equal(profileOn({}, { plugin: '1.6.5' }).read().version, '1.6.5');
  });

  it('leaves the plugin version to openclaw when the files do not settle it', () => {
    assert.equal(profileOn({ plugins: { load: { paths: ['/x'] } } }).read().version, undefined);
    assert.equal(profileOn({ plugins: { entries: { 'dashclaw-governance': {} } } }).read().version, undefined);
    assert.equal(profileOn({}, { plugin: true }).read().version, undefined);
  });

  it('answers nothing when the profile could be elsewhere or is not plain JSON', () => {
    const { read } = profileOn({});
    for (const name of ['OPENCLAW_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_PROFILE', 'OPENCLAW_NIX_MODE']) {
      assert.equal(read({ [name]: 'x' }), null, name);
    }
    assert.equal(read({}, '/opt/openclaw'), null);
    assert.equal(readProfile({ home: temp(), env: {} }), null);
    assert.equal(profileOn("{ // a comment\n agents: {} }").read(), null);
    assert.equal(profileOn({ $include: './base.json' }).read(), null);
    assert.equal(profileOn({ agents: { defaults: { workspace: '${WORK}' } } }).read(), null);
  });
});

describe('installOpenclaw on an ordinary profile', () => {
  const PLUGIN = 'dashclaw-governance';

  async function install(config, { patchLands = true } = {}) {
    const home = temp();
    const configPath = path.join(home, '.openclaw', 'openclaw.json');
    fs.mkdirSync(path.dirname(configPath));
    fs.writeFileSync(configPath, JSON.stringify(config));
    const seen = [];
    const base = fakeOpenclaw(configPath, seen);
    const run = async (argv, opts) => {
      const res = await base(argv, opts);
      if (argv[1] === 'install') return ok(); // never reach for npm in a test
      if (argv[0] === 'config' && argv[1] === 'patch' && patchLands) {
        const patch = JSON.parse(opts.input);
        fs.writeFileSync(configPath, JSON.stringify({ ...config, plugins: { ...config.plugins, ...patch.plugins } }));
      }
      return res;
    };
    const workspace = temp();
    const result = await installOpenclaw({
      baseUrl: 'http://localhost:3000', apiKey: 'k', writeConfig: true, interactive: true, workspace,
      env: {}, logger: silent, run, profile: readProfile({ home, env: {} }),
      preflightImpl: async () => ({ ok: true, version: '2026.9.2' }),
    });
    return { result, commands: seen.map((c) => c.argv.join(' ')) };
  }

  it('asks openclaw only for what the files cannot show', async () => {
    const { commands } = await install({});
    for (const skipped of ['config file', 'plugins list --json', `plugins enable ${PLUGIN}`, `config get plugins.entries.${PLUGIN}.enabled`]) {
      assert.ok(!commands.includes(skipped), skipped);
    }
    assert.ok(commands.some((c) => c.startsWith('plugins install')));
    assert.ok(commands.includes('config patch --stdin'));
  });

  it('still enables the plugin when a list restricts plugins or the patch did not land', async () => {
    const enable = `plugins enable ${PLUGIN}`;
    assert.ok((await install({ plugins: { allow: ['other'] } })).commands.includes(enable));
    assert.ok((await install({ plugins: { deny: [PLUGIN] } })).commands.includes(enable));
    assert.ok((await install({ plugins: { enabled: false } })).commands.includes(enable));
    assert.ok((await install({}, { patchLands: false })).commands.includes(enable));
  });
});
