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

  it('prints commands that name the tarball npm pack writes', () => {
    const text = manualPluginInstall('@dashclaw/openclaw-plugin@1.6.5');
    assert.match(text, /npm pack @dashclaw\/openclaw-plugin@1\.6\.5/);
    assert.match(text, /openclaw plugins install \.\/dashclaw-openclaw-plugin-1\.6\.5\.tgz --force --accept-capabilities/);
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
